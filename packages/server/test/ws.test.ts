import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import prisma from '../src/db';
import { setupWebSocket } from '../src/socket/index';
import { contestKey, examKey, socketsFor } from '../src/socket/registry';
import { docNameFor } from '../src/collab/persistence';
import { docs } from '../src/collab/yws';
import { gitService } from '../src/services/GitService';
import { auth, createLiveContest, createUser, joinContest, sleep, waitFor } from './helpers';

let server: http.Server;
let base: string;

beforeAll(async () => {
    server = http.createServer(app);
    setupWebSocket(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await prisma.$disconnect();
});

// Opens a socket, or reports the status it was refused with. The server accepts and then closes refused
// connections with 4000 + the HTTP status, so `status` is that close code minus 4000.
function connect(path: string): Promise<{ ws?: WebSocket; status?: number }> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(`${base}${path}`);
        // An accepted connection always gets a first message (the document's sync, or the room state)
        ws.once('message', () => resolve({ ws }));
        ws.once('close', code => resolve({ status: code >= 4000 ? code - 4000 : code }));
        ws.once('unexpected-response', (_req, res) => resolve({ status: res.statusCode }));
        ws.once('error', err => {
            if (!/Unexpected server response/.test(err.message)) reject(err);
        });
    });
}

const closeCode = (ws: WebSocket) => new Promise<number>(resolve => ws.once('close', code => resolve(code)));

describe('upgrade authorization', () => {
    it('refuses missing and invalid tokens', async () => {
        expect((await connect('/CR-abc12345')).status).toBe(401);
        expect((await connect('/CR-abc12345?token=nope')).status).toBe(401);
    });

    it('refuses reserved or malformed collab room ids', async () => {
        const { token } = await createUser();
        expect((await connect(`/ex-abc?token=${token}`)).status).toBe(400);
    });

    it('opens a collab room that has no rules yet', async () => {
        const { token } = await createUser();
        const { ws } = await connect(`/CR-open1234?token=${token}`);
        expect(ws?.readyState).toBe(WebSocket.OPEN);
        ws!.close();
    });
});

describe('exam sockets', () => {
    let admin: Awaited<ReturnType<typeof createUser>>;
    let examId: string;
    let roomCode: string;

    beforeAll(async () => {
        admin = await createUser('ADMIN');
        const created = await request(app).post('/exam/create').set(auth(admin.token)).send({ title: 'WS exam' }).expect(201);
        examId = created.body.id;
        roomCode = created.body.roomCode;
    });

    it('refuses an unknown exam room', async () => {
        expect((await connect(`/EX-NOPE0000?token=${admin.token}`)).status).toBe(404);
    });

    it('applies an admin block, unblock and removal to the open editor', async () => {
        const student = await createUser();
        await request(app).post(`/exam/${examId}/join`).set(auth(student.token)).expect(201);
        const { ws } = await connect(`/${roomCode}?token=${student.token}`);
        expect(ws).toBeDefined();
        const key = examKey(examId, student.user.id);
        await waitFor(() => socketsFor(key).length === 1);
        expect(socketsFor(key)[0].readOnly).toBe(false);

        await request(app).post(`/exam/${examId}/block`).set(auth(admin.token)).send({ userId: student.user.id }).expect(200);
        expect(socketsFor(key)[0].readOnly).toBe(true);

        await request(app).post(`/exam/${examId}/unblock`).set(auth(admin.token)).send({ userId: student.user.id }).expect(200);
        expect(socketsFor(key)[0].readOnly).toBe(false);

        const closed = closeCode(ws!);
        await request(app).post(`/exam/${examId}/remove-student`).set(auth(admin.token)).send({ userId: student.user.id }).expect(200);
        expect(await closed).toBe(4003);

        // and a removed student can't come back
        expect((await connect(`/${roomCode}?token=${student.token}`)).status).toBe(403);
    });

    it('connects a blocked student read-only', async () => {
        const student = await createUser();
        await request(app).post(`/exam/${examId}/join`).set(auth(student.token)).expect(201);
        await request(app).post(`/exam/${examId}/block`).set(auth(admin.token)).send({ userId: student.user.id }).expect(200);
        const { ws } = await connect(`/${roomCode}?token=${student.token}`);
        await waitFor(() => socketsFor(examKey(examId, student.user.id)).length === 1);
        expect(socketsFor(examKey(examId, student.user.id))[0].readOnly).toBe(true);
        ws!.close();
    });
});

describe('contest sockets', () => {
    it("doesn't let a monitor load files the participant hasn't opened", async () => {
        const organizer = await createUser();
        const p = await createUser();
        const { contest } = await createLiveContest(organizer.user.id);
        await joinContest(contest.id, p.user.id);
        gitService.writeFileRaw(`${contest.code}__${p.user.id}`, 'A.py', Buffer.from('mine\n'));

        const monitor = await connect(`/?mode=contest-monitor&contestId=${contest.id}&participantId=${p.user.id}&open=1&token=${organizer.token}`);
        const doc = docs.get(docNameFor(`${contest.code}__${p.user.id}`))!;
        await sleep(400);
        expect(doc.getMap('files').size).toBe(0);

        const own = await connect(`/${contest.code}?open=1&token=${p.token}`); // their own editor does
        await waitFor(() => doc.getMap('files').has('/A.py'));
        monitor.ws!.close();
        own.ws!.close();
    });

    it('enforces participant status, organizer actions and the end of the contest on open editors', async () => {
        const owner = await createUser();
        const a = await createUser();
        const b = await createUser();
        const stranger = await createUser();
        const { contest } = await createLiveContest(owner.user.id);
        await joinContest(contest.id, a.user.id);
        await joinContest(contest.id, b.user.id);

        // only participants (and the organizer) may open a contest workspace
        expect((await connect(`/${contest.code}?token=${stranger.token}`)).status).toBe(403);
        // only the organizer may watch someone
        expect((await connect(`/x?mode=contest-monitor&contestId=${contest.id}&participantId=${a.user.id}&token=${stranger.token}`)).status).toBe(403);

        const wa = (await connect(`/${contest.code}?token=${a.token}`)).ws!;
        const wb = (await connect(`/${contest.code}?token=${b.token}`)).ws!;
        const keyA = contestKey(contest.id, a.user.id);
        const keyB = contestKey(contest.id, b.user.id);
        await waitFor(() => socketsFor(keyA).length === 1 && socketsFor(keyB).length === 1);

        // organizer blocks A: A's open editor becomes read-only, and A can't reconnect while live
        await request(app).post(`/contests/${contest.id}/participants/${a.user.id}/block`).set(auth(owner.token)).expect(200);
        expect(socketsFor(keyA)[0].readOnly).toBe(true);
        expect(socketsFor(keyB)[0].readOnly).toBe(false);
        expect((await connect(`/${contest.code}?token=${a.token}`)).status).toBe(403);

        // ending the contest makes every open editor read-only at once
        await request(app).post(`/contests/${contest.id}/end`).set(auth(owner.token)).expect(200);
        expect(socketsFor(keyB)[0].readOnly).toBe(true);

        // removal closes the socket
        const closed = closeCode(wb);
        await request(app).post(`/contests/${contest.id}/participants/${b.user.id}/remove`).set(auth(owner.token)).expect(200);
        expect(await closed).toBe(4003);
        wa.close();
    });
});
