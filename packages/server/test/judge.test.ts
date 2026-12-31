import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The judge talks to Wandbox/Piston through runForJudge; replace it with a fake runner per test.
// (vi.hoisted runs before the imports, so the judge module reads the short heartbeat.)
const fakeRun = vi.hoisted(() => {
    process.env.JUDGE_HEARTBEAT_MS = '200';
    return {
        impl: null as null | ((req: any) => Promise<any>),
        // batches: unsupported unless a test says otherwise, so tests judge one by one
        batch: null as null | ((req: any) => Promise<any>),
        batchCalls: [] as any[],
    };
});
vi.mock('../src/services/executionService', async importOriginal => {
    const original: any = await importOriginal();
    return {
        ...original,
        runForJudge: (req: any) => (fakeRun.impl ? fakeRun.impl(req) : original.runForJudge(req)),
        runBatchForJudge: (req: any) => {
            fakeRun.batchCalls.push(req);
            return fakeRun.batch ? fakeRun.batch(req) : Promise.resolve({ kind: 'unsupported' });
        },
    };
});

import request from 'supertest';
import { app } from '../src/app';
import prisma from '../src/db';
import { metricsSnapshot } from '../src/metrics';
import {
    claimNextSubmission, judgeActivity, pumpJudge, recoverStaleSubmissions, startJudge, stopJudge,
} from '../src/services/contest/judge';
import { auth, createLiveContest, createSubmission, createUser, sleep, waitFor } from './helpers';
import { subscribe as hubSubscribe, unsubscribe as hubUnsubscribe } from '../src/events/hub';

const ok = (stdout: string) => ({ kind: 'ok', stdout, stderr: '', timeMs: 5, timeExact: true });

let ownerId: string;
let userId: string;

beforeAll(async () => {
    ownerId = (await createUser('STUDENT')).user.id;
    userId = (await createUser('STUDENT')).user.id;
});

beforeEach(async () => {
    await prisma.submission.deleteMany();
    fakeRun.impl = null;
    fakeRun.batch = null;
    fakeRun.batchCalls = [];
    startJudge();
});

afterEach(async () => {
    await stopJudge();
    await waitFor(() => judgeActivity().judging === 0 && !judgeActivity().pumping);
});

afterAll(async () => {
    await prisma.$disconnect();
});

describe('claiming', () => {
    it('claims the oldest queued submission, and the claim token works with Prisma queries', async () => {
        await stopJudge(); // claim by hand in this test
        const { contest, problem } = await createLiveContest(ownerId);
        const older = await createSubmission(contest.id, problem.id, userId, new Date(Date.now() - 10_000));
        await createSubmission(contest.id, problem.id, userId);

        const claim = await claimNextSubmission();
        expect(claim?.id).toBe(older.id);

        const row = await prisma.submission.findUniqueOrThrow({ where: { id: older.id } });
        expect(row.status).toBe('RUNNING');
        expect(row.startedAt?.getTime()).toBe(claim!.claimedAt.getTime());

        // save() in the judge matches on the token: it must find exactly this row
        const { count } = await prisma.submission.updateMany({
            where: { id: older.id, status: 'RUNNING', startedAt: claim!.claimedAt },
            data: { passed: 1 },
        });
        expect(count).toBe(1);
    });

    it('never gives the same submission to two concurrent claims', async () => {
        await stopJudge();
        const { contest, problem } = await createLiveContest(ownerId);
        for (let i = 0; i < 6; i++) await createSubmission(contest.id, problem.id, userId);

        const claims = await Promise.all(Array.from({ length: 8 }, () => claimNextSubmission()));
        const ids = claims.filter(Boolean).map(c => c!.id);
        expect(ids).toHaveLength(6);
        expect(new Set(ids).size).toBe(6);
    });
});

describe('idle', () => {
    it('makes no database queries while there is nothing to judge', async () => {
        // let startJudge's boot recovery and first pump finish
        await sleep(500);
        await waitFor(() => !judgeActivity().pumping);
        pumpJudge();
        await waitFor(() => !judgeActivity().pumping);
        expect(judgeActivity().safetyArmed).toBe(false);

        const before = metricsSnapshot().db.queriesTotal;
        await sleep(1500);
        expect(metricsSnapshot().db.queriesTotal - before).toBe(0);
    });
});

describe('judging', () => {
    it('runs every test and scores the submission', async () => {
        const { contest, problem } = await createLiveContest(ownerId, {
            tests: [
                { input: '1\n', expectedOutput: '1\n', isSample: true },
                { input: '2\n', expectedOutput: '2\n' },
            ],
        });
        fakeRun.impl = async req => ok(req.stdin);
        // The submitter's page hears about every step instead of asking once a second
        const heard: string[] = [];
        const listener = { deliver: (_topic: string, data: any) => heard.push(data.status) };
        hubSubscribe(`user:${userId}`, listener, 'user');
        const sub = await createSubmission(contest.id, problem.id, userId);
        pumpJudge();

        const done = await waitFor(async () => {
            const row = await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } });
            return row.status === 'DONE' ? row : null;
        });
        expect(done.verdict).toBe('AC');
        expect(done.passed).toBe(2);
        expect(done.score).toBe(100);
        expect(heard[0]).toBe('RUNNING');
        expect(heard.at(-1)).toBe('DONE');
        hubUnsubscribe(`user:${userId}`, listener);
        // after finishing, the judge goes quiet again
        await waitFor(() => judgeActivity().judging === 0 && !judgeActivity().pumping);
    });

    it('sends the finished submission to its submitter, as the submission route would answer it', async () => {
        const submitter = await createUser();
        const { contest, problem } = await createLiveContest(ownerId, {
            tests: [{ input: '1\n', expectedOutput: '1\n', isSample: true }, { input: '2\n', expectedOutput: '2\n' }],
        });
        fakeRun.impl = async req => ok(req.stdin);
        const heard: any[] = [];
        const listener = { deliver: (_topic: string, data: any) => heard.push(data) };
        hubSubscribe(`user:${submitter.user.id}`, listener, 'user');
        const sub = await createSubmission(contest.id, problem.id, submitter.user.id);
        pumpJudge();
        await waitFor(() => heard.some(m => m.status === 'DONE'));
        hubUnsubscribe(`user:${submitter.user.id}`, listener);

        const res = await request(app).get(`/contests/${contest.id}/submissions/${sub.id}`).set(auth(submitter.token)).expect(200);
        const { serverNow: _serverNow, ...expected } = res.body;
        const withSubmission = heard.filter(m => m.submission);
        expect(withSubmission).toHaveLength(1);
        expect(JSON.parse(JSON.stringify(withSubmission[0].submission))).toEqual(expected);
    });

    it('judges tests in batches, samples apart from hidden tests, and runs unreported tests on their own', async () => {
        const { contest, problem } = await createLiveContest(ownerId, {
            tests: [
                { input: '1\n', expectedOutput: '1\n', isSample: true },
                { input: '2\n', expectedOutput: '2\n' },
                { input: '3\n', expectedOutput: '3\n' },
                { input: '4\n', expectedOutput: 'wrong\n' },
            ],
        });
        // The batch echoes each input, except it can't report the third hidden test (output too large)
        fakeRun.batch = async req => ({
            kind: 'runs',
            runs: req.inputs.map((input: string) => (input === '4\n' ? null : ok(input))),
        });
        const single: string[] = [];
        fakeRun.impl = async req => {
            single.push(req.stdin);
            return ok(req.stdin);
        };
        const sub = await createSubmission(contest.id, problem.id, userId);
        pumpJudge();
        const done = await waitFor(async () => {
            const row = await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } });
            return row.status === 'DONE' ? row : null;
        });

        expect(fakeRun.batchCalls.map(c => c.inputs)).toEqual([['1\n'], ['2\n', '3\n', '4\n']]);
        expect(single).toEqual(['4\n']); // only the unreported test ran alone
        expect(done.passed).toBe(3);
        expect(done.verdict).toBe('PARTIAL'); // 3 of 4: the last test's output is wrong
    });

    it('stops at a compile error found by a batch', async () => {
        const { contest, problem } = await createLiveContest(ownerId, {
            tests: [{ input: '1\n', expectedOutput: '1\n' }, { input: '2\n', expectedOutput: '2\n' }],
        });
        fakeRun.batch = async () => ({ kind: 'ce', compileOutput: 'error: expected ;' });
        const sub = await createSubmission(contest.id, problem.id, userId);
        pumpJudge();
        const done = await waitFor(async () => {
            const row = await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } });
            return row.status === 'DONE' ? row : null;
        });
        expect(done.verdict).toBe('CE');
        expect(done.compileOutput).toContain('expected ;');
        expect(fakeRun.batchCalls).toHaveLength(1);
    });

    it('stops, without writing, when its claim is taken away (rejudge or recovery)', async () => {
        const { contest, problem } = await createLiveContest(ownerId);
        let aborted = false;
        fakeRun.impl = req => new Promise(resolve => {
            req.signal?.addEventListener('abort', () => {
                aborted = true;
                resolve({ kind: 'ie', stdout: '', stderr: '', timeMs: 0, timeExact: false, message: 'cancelled' });
            });
        });
        const sub = await createSubmission(contest.id, problem.id, userId);
        pumpJudge();
        await waitFor(async () => (await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })).status === 'RUNNING');

        // Another judge now holds the row (a new claim token): this judge's next heartbeat (200 ms here)
        // matches nothing, and its work stops
        const otherToken = new Date(Date.now() + 5_000);
        await prisma.submission.update({ where: { id: sub.id }, data: { startedAt: otherToken } });
        await waitFor(() => aborted, 5_000);
        await waitFor(() => judgeActivity().judging === 0);

        const row = await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } });
        expect(row.status).toBe('RUNNING');
        expect(row.startedAt?.getTime()).toBe(otherToken.getTime());
        expect(row.verdict).toBeNull();
    });

    it('puts its own in-flight submissions back in the queue on shutdown', async () => {
        const { contest, problem } = await createLiveContest(ownerId);
        fakeRun.impl = req => new Promise(resolve => {
            req.signal?.addEventListener('abort', () => resolve({ kind: 'ie', stdout: '', stderr: '', timeMs: 0, timeExact: false }));
        });
        const sub = await createSubmission(contest.id, problem.id, userId);
        pumpJudge();
        await waitFor(async () => (await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })).status === 'RUNNING');

        await stopJudge();
        const row = await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } });
        expect(row.status).toBe('QUEUED');
        expect(row.startedAt).toBeNull();
    });

    it('requeues RUNNING rows whose heartbeat stopped', async () => {
        await stopJudge();
        const { contest, problem } = await createLiveContest(ownerId);
        const sub = await createSubmission(contest.id, problem.id, userId);
        await prisma.submission.update({ where: { id: sub.id }, data: { status: 'RUNNING', startedAt: new Date() } });
        // Prisma stores DateTime as UTC wall time in `timestamp` columns, whatever the session time zone
        await prisma.$executeRaw`UPDATE "Submission" SET "updatedAt" = (now() AT TIME ZONE 'UTC') - interval '10 minutes' WHERE "id" = ${sub.id}`;

        expect(await recoverStaleSubmissions()).toBe(1);
        expect((await prisma.submission.findUniqueOrThrow({ where: { id: sub.id } })).status).toBe('QUEUED');
    });
});
