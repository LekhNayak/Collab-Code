import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import prisma from '../src/db';
import { signToken } from '../src/config/jwt';
import { stopJudge } from '../src/services/contest/judge';
import { auth, createLiveContest, createSubmission, createUser, joinContest } from './helpers';

type User = Awaited<ReturnType<typeof createUser>>;
let owner: User, player: User, other: User, outsider: User, removed: User;
let live: Awaited<ReturnType<typeof createLiveContest>>;

const HIDDEN = ['hidden-input-7f3a', 'hidden-output-9c1b', 'hidden-sql-data-2e8d', 'hidden-sql-result-4b6f', 'SELECT reference_query_5a0e'];
const table = (value: string) => JSON.stringify({ columns: ['a'], rows: [[value]] });

const enter = (token: string, code: string) => request(app).post('/contests/enter').set(auth(token)).send({ code });
const submit = (token: string, contestId: string, problemId: string) => request(app)
    .post(`/contests/${contestId}/submit`).set(auth(token)).send({ problemId, language: 'python', code: 'print(input())' });

beforeAll(async () => {
    await stopJudge(); // submissions stay queued: nothing here needs a verdict
    [owner, player, other, outsider, removed] = await Promise.all([1, 2, 3, 4, 5].map(() => createUser()));
    live = await createLiveContest(owner.user.id, {
        tests: [
            { input: 'sample-in', expectedOutput: 'sample-out', isSample: true },
            { input: HIDDEN[0], expectedOutput: HIDDEN[1] },
        ],
    });
    await prisma.problem.create({
        data: {
            contestId: live.contest.id, index: 'B', title: 'Query', kind: 'SQL',
            sqlSchema: 'CREATE TABLE t (a TEXT);', sqlSolution: HIDDEN[4],
            tests: {
                create: [
                    { input: "INSERT INTO t VALUES ('shown');", expectedOutput: table('shown'), isSample: true, order: 0 },
                    { input: HIDDEN[2], expectedOutput: table(HIDDEN[3]), order: 1 },
                ],
            },
        },
    });
    for (const u of [player, other, removed]) await joinContest(live.contest.id, u.user.id);
    await prisma.contestParticipant.updateMany({ where: { userId: removed.user.id }, data: { status: 'REMOVED' } });
});

afterAll(async () => {
    await prisma.submission.deleteMany({ where: { contestId: live.contest.id } });
    await prisma.$disconnect();
});

describe('POST /contests/enter', () => {
    it('gives a participant the problems with samples only, and their own submissions', async () => {
        const mine = await createSubmission(live.contest.id, live.problem.id, player.user.id);
        await createSubmission(live.contest.id, live.problem.id, other.user.id);

        const res = await enter(player.token, ` ${live.contest.code.toLowerCase()} `).expect(200);
        expect(res.body.problems.map((p: any) => [p.index, p.testCount])).toEqual([['A', 2], ['B', 2]]);
        expect(res.body.problems[0].samples).toEqual([{ input: 'sample-in', expectedOutput: 'sample-out' }]);
        expect(res.body.problems[1].samples).toHaveLength(1);
        expect(res.body.problems[1].samples[0].expected).toBeTruthy();
        expect(res.body.judge.backend).toBeTruthy();
        expect(res.body.submissions.map((s: any) => s.id)).toEqual([mine.id]);
        for (const secret of [...HIDDEN, 'sqlSolution']) expect(res.text).not.toContain(secret);

        const problems = await request(app).get(`/contests/${live.contest.id}/problems`).set(auth(player.token)).expect(200);
        expect(res.body.problems).toEqual(problems.body.problems);
        const list = await request(app).get(`/contests/${live.contest.id}/submissions`).set(auth(player.token)).expect(200);
        expect(res.body.submissions).toEqual(list.body.submissions);
    });

    it('answers the same lobby fields as resolve', async () => {
        for (const u of [owner, player, outsider, removed]) {
            const resolved = await request(app).get(`/contests/resolve/${live.contest.code}`).set(auth(u.token)).expect(200);
            const entered = await enter(u.token, live.contest.code).expect(200);
            for (const key of ['contest', 'isOwner', 'isGuest', 'participant']) expect(entered.body[key]).toEqual(resolved.body[key]);
            expect(entered.body.contest.organizer).toBe(owner.user.username);
        }
    });

    it('holds back problems and submissions from whoever may not see them', async () => {
        const later = await createLiveContest(owner.user.id);
        await prisma.contest.update({
            where: { id: later.contest.id },
            data: { startsAt: new Date(Date.now() + 60_000), endsAt: new Date(Date.now() + 120_000) },
        });
        await joinContest(later.contest.id, player.user.id);
        const guest = signToken({ id: 'guest-1', username: 'Guest', role: 'STUDENT' }, { expiresIn: '1h' });

        for (const [token, code] of [
            [player.token, later.contest.code], // not started
            [outsider.token, live.contest.code],
            [removed.token, live.contest.code],
            [guest, live.contest.code],
        ]) {
            const res = await enter(token, code).expect(200);
            expect(res.body).not.toHaveProperty('problems');
            expect(res.body).not.toHaveProperty('submissions');
            for (const secret of HIDDEN) expect(res.text).not.toContain(secret);
        }
    });

    it('gives the organizer of a draft its problems', async () => {
        const draft = await createLiveContest(owner.user.id);
        await prisma.contest.update({ where: { id: draft.contest.id }, data: { startsAt: null, endsAt: null } });
        const res = await enter(owner.token, draft.contest.code).expect(200);
        expect(res.body.problems).toHaveLength(1);
        expect(res.body.submissions).toEqual([]);
    });

    it('is 404 for an unknown code', async () => {
        await enter(player.token, 'CT-NOPE').expect(404);
    });
});

describe('POST /contests/:id/submit', () => {
    it('answers with the summary, allows one in flight, and does not take another contest\'s problem', async () => {
        const mine = await createLiveContest(owner.user.id);
        const elsewhere = await createLiveContest(owner.user.id);
        await joinContest(mine.contest.id, player.user.id);

        const wrong = await submit(player.token, mine.contest.id, elsewhere.problem.id).expect(404);
        expect(wrong.body.error).toBe('Problem not found');

        const res = await submit(player.token, mine.contest.id, mine.problem.id).expect(201);
        const list = await request(app).get(`/contests/${mine.contest.id}/submissions`).set(auth(player.token)).expect(200);
        expect(res.body).toEqual(list.body.submissions[0]);
        expect(res.body).toMatchObject({ status: 'QUEUED', verdict: null, passed: 0, total: 1, score: 0, finishedAt: null });

        await submit(player.token, mine.contest.id, mine.problem.id).expect(429);
        await prisma.submission.deleteMany({ where: { contestId: mine.contest.id } });
    });
});
