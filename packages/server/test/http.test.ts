import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import prisma from '../src/db';
import { metricsSnapshot } from '../src/metrics';
import { auth, createLiveContest, createUser, joinContest } from './helpers';

afterAll(async () => {
    await prisma.$disconnect();
});

describe('platform endpoints', () => {
    it('answers /healthz without touching the database (keep-warm pings must not wake Neon)', async () => {
        const before = metricsSnapshot().db.queriesTotal;
        for (let i = 0; i < 5; i++) await request(app).get('/healthz').expect(200, { status: 'ok' });
        expect(metricsSnapshot().db.queriesTotal).toBe(before);
    });

    it('serves metrics locally, and hides them in production unless a token is set', async () => {
        const res = await request(app).get('/internal/metrics').expect(200);
        expect(res.body.memoryMb.rss).toBeGreaterThan(0);
        expect(res.body.db).toHaveProperty('queriesLastMinute');

        process.env.NODE_ENV = 'production';
        try {
            await request(app).get('/internal/metrics').expect(404);
            process.env.METRICS_TOKEN = 'm-token';
            await request(app).get('/internal/metrics').expect(404);
            await request(app).get('/internal/metrics').set('Authorization', 'Bearer m-token').expect(200);
        } finally {
            process.env.NODE_ENV = 'test';
            delete process.env.METRICS_TOKEN;
        }
    });
});

describe('auth and request limits', () => {
    it('rejects missing and invalid tokens with the same messages as before', async () => {
        const missing = await request(app).get('/exam/x/my-session').expect(401);
        expect(missing.body.error).toBe('Authentication required. No token provided.');
        const invalid = await request(app).get('/exam/x/my-session').set(auth('not-a-token')).expect(401);
        expect(invalid.body.error).toBe('Invalid or expired token.');
    });

    it('accepts a valid token from the header or the query string', async () => {
        const { token } = await createUser();
        await request(app).get('/exam/none/my-session').set(auth(token)).expect(200, { isBlocked: false });
        await request(app).get(`/exam/none/my-session?token=${token}`).expect(200, { isBlocked: false });
    });

    it('answers oversized bodies with a JSON 413 instead of parsing them', async () => {
        const res = await request(app).post('/auth/login').send({ email: 'a', password: 'x'.repeat(200 * 1024) }).expect(413);
        expect(res.body.error).toMatch(/too large/);
    });
});

describe('sessions', () => {
    it('lists one room\'s sessions without sending the whole table', async () => {
        const { token } = await createUser();
        await request(app).post('/sessions').set(auth(token)).send({ name: 'a', roomId: 'CR-room0001', workspaceId: 'CR-room0001', owner: 'x' }).expect(201);
        await request(app).post('/sessions').set(auth(token)).send({ name: 'b', roomId: 'CR-room0002', workspaceId: 'CR-room0002', owner: 'x' }).expect(201);

        const one = await request(app).get('/sessions?roomId=CR-room0001').set(auth(token)).expect(200);
        expect(one.body.map((s: any) => s.roomId)).toEqual(['CR-room0001']);
        // without the filter, as before: everything
        const all = await request(app).get('/sessions').set(auth(token)).expect(200);
        expect(all.body.length).toBeGreaterThanOrEqual(2);
    });
});

describe('exam proctoring', () => {
    let examId: string;
    let student: Awaited<ReturnType<typeof createUser>>;
    let admin: Awaited<ReturnType<typeof createUser>>;

    beforeAll(async () => {
        admin = await createUser('ADMIN');
        student = await createUser('STUDENT');
        const created = await request(app).post('/exam/create').set(auth(admin.token)).send({ title: 'Exam' }).expect(201);
        examId = created.body.id;
        expect(created.body.roomCode).toMatch(/^EX-/);
        await request(app).post(`/exam/${examId}/join`).set(auth(student.token)).expect(201);
    });

    it('counts concurrent tab switches exactly and blocks at three', async () => {
        const results = await Promise.all(
            Array.from({ length: 4 }, () => request(app).post(`/exam/${examId}/tab-switch`).set(auth(student.token)).expect(201)),
        );
        const counts = results.map(r => r.body.session.tabSwitchCount).sort();
        expect(counts).toEqual([1, 2, 3, 4]); // no two requests read the same old count
        const session = await prisma.examSession.findFirstOrThrow({ where: { examId, userId: student.user.id } });
        expect(session.tabSwitchCount).toBe(4);
        expect(session.isBlocked).toBe(true);
        expect(session.blockedReason).toBe('Exceeded maximum tab switches');
        expect(session.blockedAt).not.toBeNull();
        // the response keeps its old shape
        const blocked = results.find(r => r.body.session.tabSwitchCount === 3)!;
        expect(blocked.body.session.isBlocked).toBe(true);
        expect(blocked.body.log.eventType).toBe('TAB_SWITCH');
    });

    it('lists logs with a snapshot preview and compact execution details', async () => {
        await prisma.examLog.create({
            data: {
                examId, userId: student.user.id, eventType: 'COPY_PASTE_ALERT',
                codeSnapshot: 'p'.repeat(5000), details: JSON.stringify({ pastedLength: 5000 }),
            },
        });
        await prisma.examLog.create({
            data: {
                examId, userId: student.user.id, eventType: 'EXECUTE', codeSnapshot: 'print(1)',
                details: JSON.stringify({ status: 'completed', exitCode: 0, executionTime: 42, stdout: 'o'.repeat(100_000) }),
            },
        });

        const res = await request(app).get(`/exam/${examId}/logs`).set(auth(admin.token)).expect(200);
        const paste = res.body.find((l: any) => l.eventType === 'COPY_PASTE_ALERT');
        expect(paste.codeSnapshot).toHaveLength(200);
        expect(JSON.parse(paste.details).pastedLength).toBe(5000);
        expect(paste.user.username).toBe(student.user.username);

        const run = res.body.find((l: any) => l.eventType === 'EXECUTE');
        const details = JSON.parse(run.details);
        expect(details).toMatchObject({ exitCode: 0, executionTime: 42 });
        expect(details.stdout.length).toBeLessThanOrEqual(2000);

        // newest first, as before
        const times = res.body.map((l: any) => new Date(l.createdAt).getTime());
        expect([...times].sort((a, b) => b - a)).toEqual(times);
    });

    it('still lets only admins read the logs', async () => {
        await request(app).get(`/exam/${examId}/logs`).set(auth(student.token)).expect(403);
    });
});

describe('contest proctoring', () => {
    it('counts concurrent tab switches exactly and logs a single automatic block', async () => {
        const owner = await createUser();
        const participant = await createUser();
        const { contest } = await createLiveContest(owner.user.id, { proctoring: true, maxTabSwitches: 3 });
        await joinContest(contest.id, participant.user.id);

        const results = await Promise.all(
            Array.from({ length: 5 }, () => request(app).post(`/contests/${contest.id}/proctor`).set(auth(participant.token)).send({ type: 'TAB_SWITCH' })),
        );
        for (const r of results) expect(r.status).toBe(200);
        expect(results.map(r => r.body.tabSwitchCount).sort()).toEqual([1, 2, 3, 4, 5]);
        expect(results.find(r => r.body.tabSwitchCount === 3)!.body.blocked).toBe(true);

        const row = await prisma.contestParticipant.findFirstOrThrow({ where: { contestId: contest.id, userId: participant.user.id } });
        expect(row.status).toBe('BLOCKED');
        expect(row.tabSwitchCount).toBe(5);
        const blocks = await prisma.contestEvent.count({ where: { contestId: contest.id, type: 'BLOCK' } });
        expect(blocks).toBe(1);
    });
});
