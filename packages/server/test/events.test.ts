import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import prisma from '../src/db';
import { setupWebSocket } from '../src/socket/index';
import { auth, createLiveContest, createUser, joinContest } from './helpers';

let server: http.Server;
let base: string;
const open: WebSocket[] = [];

beforeAll(async () => {
    server = http.createServer(app);
    setupWebSocket(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    open.forEach(ws => ws.close());
    await new Promise<void>(resolve => server.close(() => resolve()));
    await prisma.$disconnect();
});

// A small client: subscribe to topics and wait for messages
async function eventsClient(token: string) {
    const ws = new WebSocket(`${base}/_/events?mode=events&token=${token}`);
    open.push(ws);
    const frames: any[] = [];
    const waiters: Array<{ match: (f: any) => boolean; resolve: (f: any) => void }> = [];
    ws.on('message', raw => {
        const frame = JSON.parse(String(raw));
        frames.push(frame);
        for (const w of [...waiters]) {
            if (w.match(frame)) {
                waiters.splice(waiters.indexOf(w), 1);
                w.resolve(frame);
            }
        }
    });
    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
    });
    let ref = 0;
    const next = (match: (f: any) => boolean, timeoutMs = 5000) => {
        const seen = frames.find(match);
        if (seen) {
            frames.splice(frames.indexOf(seen), 1);
            return Promise.resolve(seen);
        }
        return new Promise<any>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('no matching message')), timeoutMs);
            waiters.push({ match, resolve: f => { clearTimeout(timer); frames.splice(frames.indexOf(f), 1); resolve(f); } });
        });
    };
    return {
        ws,
        next,
        async sub(topic: string) {
            const r = ++ref;
            ws.send(JSON.stringify({ op: 'sub', topic, ref: r }));
            return next(f => f.ref === r);
        },
        msg: (topic: string, type: string, timeoutMs?: number) => next(f => f.op === 'msg' && f.topic === topic && f.data?.type === type, timeoutMs),
    };
}

describe('topic access', () => {
    it('lets only the organizer and participants follow a contest, and only the organizer monitor it', async () => {
        const owner = await createUser();
        const participant = await createUser();
        const stranger = await createUser();
        const { contest } = await createLiveContest(owner.user.id);
        await joinContest(contest.id, participant.user.id);

        const s = await eventsClient(stranger.token);
        expect(await s.sub(`contest:${contest.id}`)).toMatchObject({ op: 'err', code: 403 });

        const p = await eventsClient(participant.token);
        expect(await p.sub(`contest:${contest.id}`)).toMatchObject({ op: 'ok' });
        expect(await p.sub(`contest-admin:${contest.id}`)).toMatchObject({ op: 'err', code: 403 });

        const o = await eventsClient(owner.token);
        expect(await o.sub(`contest-admin:${contest.id}`)).toMatchObject({ op: 'ok' });
        expect(await o.sub('nonsense')).toMatchObject({ op: 'err', code: 400 });
    });

    it('lets only admins watch an exam', async () => {
        const student = await createUser('STUDENT');
        const admin = await createUser('ADMIN');
        const st = await eventsClient(student.token);
        expect(await st.sub('exam:anything')).toMatchObject({ op: 'err', code: 403 });
        const ad = await eventsClient(admin.token);
        expect(await ad.sub('exam:anything')).toMatchObject({ op: 'ok' });
    });

    it('answers pings', async () => {
        const { token } = await createUser();
        const c = await eventsClient(token);
        c.ws.send(JSON.stringify({ op: 'ping' }));
        expect(await c.next(f => f.op === 'pong')).toEqual({ op: 'pong' });
    });

    it('refuses an invalid token at the door', async () => {
        const status = await new Promise<number>(resolve => {
            const ws = new WebSocket(`${base}/_/events?mode=events&token=bad`);
            ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
            ws.on('error', () => {});
        });
        expect(status).toBe(401);
    });
});

describe('contest notifications', () => {
    it('tells a participant they were blocked, the organizer that participants changed, everyone when it ends', async () => {
        const owner = await createUser();
        const participant = await createUser();
        const { contest } = await createLiveContest(owner.user.id);
        await joinContest(contest.id, participant.user.id);

        const p = await eventsClient(participant.token);
        await p.sub('user');
        await p.sub(`contest:${contest.id}`);
        const o = await eventsClient(owner.token);
        await o.sub(`contest-admin:${contest.id}`);

        await request(app).post(`/contests/${contest.id}/participants/${participant.user.id}/block`).set(auth(owner.token)).expect(200);
        expect((await p.msg('user', 'contest-status')).data).toMatchObject({ contestId: contest.id, status: 'BLOCKED' });
        const changed = await o.msg(`contest-admin:${contest.id}`, 'changed');
        expect(changed.data.what).toContain('participants');

        await request(app).post(`/contests/${contest.id}/end`).set(auth(owner.token)).expect(200);
        await p.msg(`contest:${contest.id}`, 'contest');
        // ending refreshes the standings too (debounced a few seconds)
        await p.msg(`contest:${contest.id}`, 'leaderboard', 6000);
    });
});

describe('exam notifications', () => {
    it('tells the monitor about new activity and the student about a block', async () => {
        const admin = await createUser('ADMIN');
        const student = await createUser('STUDENT');
        const created = await request(app).post('/exam/create').set(auth(admin.token)).send({ title: 'Events exam' }).expect(201);
        const examId = created.body.id;

        const monitor = await eventsClient(admin.token);
        await monitor.sub(`exam:${examId}`);
        const st = await eventsClient(student.token);
        await st.sub('user');

        await request(app).post(`/exam/${examId}/join`).set(auth(student.token)).expect(201);
        await monitor.msg(`exam:${examId}`, 'changed');

        await request(app).post(`/exam/${examId}/block`).set(auth(admin.token)).send({ userId: student.user.id, reason: 'test' }).expect(200);
        expect((await st.msg('user', 'exam-status')).data).toMatchObject({ examId, blocked: true, removed: false, reason: 'test' });

        await request(app).post(`/exam/${examId}/unblock`).set(auth(admin.token)).send({ userId: student.user.id }).expect(200);
        expect((await st.msg('user', 'exam-status')).data).toMatchObject({ blocked: false });
    });
});
