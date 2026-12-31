import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import prisma from '../src/db';
import { setupWebSocket } from '../src/socket/index';
import { gitService } from '../src/services/GitService';
import { auth, createUser, sleep, waitFor } from './helpers';

let server: http.Server;
let base: string;

beforeAll(async () => {
    server = http.createServer(app);
    setupWebSocket(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await prisma.$disconnect();
});

const wsId = () => `CR-${crypto.randomBytes(4).toString('hex')}`;
type User = Awaited<ReturnType<typeof createUser>>;

const post = (user: User, url: string, body: object = {}) => request(app).post(url).set(auth(user.token)).send(body);
const join = (user: User, roomId: string, body: object = {}) => post(user, `/collab/rooms/${roomId}/join`, { name: 'N', ...body }).expect(200);
const names = (tree: any[]) => tree.map(n => n.name);

describe('entering a room', () => {
    it('answers the join with the workspace, and keeps one session', async () => {
        const owner = await createUser();
        const room = wsId();
        const first = (await join(owner, room, { sessionName: '  Pairing  ' })).body;
        expect(names(first.workspace.tree)).toEqual(['main.py']);
        expect(first.workspace.session).toMatchObject({ id: room, name: 'Pairing', openTabs: [] });

        await request(app).put(`/sessions/${room}`).set(auth(owner.token)).send({ openTabs: ['/main.py'] }).expect(200);
        const again = (await join(owner, room, { sessionName: 'Other' })).body.workspace.session;
        expect(again).toMatchObject({ name: 'Pairing', openTabs: ['/main.py'], createdAt: first.workspace.session.createdAt });
    });

    it('creates the session with the room', async () => {
        const owner = await createUser();
        const room = wsId();
        const res = await post(owner, '/collab/rooms', { roomId: room, defaultRole: 'READ', name: 'O', sessionName: 'Mine' }).expect(201);
        expect(res.body.session).toMatchObject({ id: room, name: 'Mine' });
    });

    it('gives nothing to people who are not in', async () => {
        const owner = await createUser();
        const guest = await createUser();
        const room = wsId();
        await post(owner, '/collab/rooms', { roomId: room, defaultRole: 'READ', name: 'O' }).expect(201);

        await post(guest, `/git/enter/${room}`).expect(403);
        const waiting = (await join(guest, room)).body;
        expect(waiting.me.status).toBe('PENDING');
        expect(waiting).not.toHaveProperty('workspace');
        await post(guest, `/git/enter/${room}`).expect(403);

        await post(owner, `/collab/rooms/${room}/requests/${guest.user.id}/approve`).expect(200);
        // a reader may enter an empty workspace, but creates nothing in it
        const entered = (await post(guest, `/git/enter/${room}`).expect(200)).body;
        expect(entered.tree).toEqual([]);
        expect((await join(guest, room)).body.workspace.tree).toEqual([]);
        expect(await prisma.file.count({ where: { workspaceId: room } })).toBe(0);

        await post(owner, `/collab/rooms/${room}/members/${guest.user.id}/kick`).expect(200);
        const kicked = (await join(guest, room)).body;
        expect(kicked.me.status).toBe('PENDING'); // joining again only asks again
        expect(kicked).not.toHaveProperty('workspace');

        await post(owner, `/collab/rooms/${room}/requests/${guest.user.id}/reject`).expect(200);
        await post(guest, `/git/enter/${room}`).expect(403);
    });

    it('keeps exam and contest workspaces to their owner', async () => {
        const user = await createUser();
        const other = await createUser();
        await post(user, `/git/enter/EX-ABC123__${other.user.id}`).expect(403);
        await post(user, `/git/enter/CT-ABC123__${user.user.id}`).expect(403);
        await post(user, `/git/enter/EX-ABC123__${user.user.id}`).expect(200);
    });

    it('lets two joins of a new room both succeed', async () => {
        const owner = await createUser();
        const room = wsId();
        const [a, b] = await Promise.all([join(owner, room), join(owner, room)]);
        expect(a.body.workspace.session.createdAt).toBe(b.body.workspace.session.createdAt);
        expect(names(b.body.workspace.tree)).toEqual(['main.py']);
    });
});

describe('the file a workspace opens with', () => {
    const roomWith = async (files: Record<string, string | Buffer>, session: object) => {
        const owner = await createUser();
        const room = wsId();
        await join(owner, room);
        for (const [name, content] of Object.entries(files)) gitService.writeFileRaw(room, name, Buffer.from(content as string));
        await request(app).put(`/sessions/${room}`).set(auth(owner.token)).send(session).expect(200);
        return { owner, room, preview: async () => (await join(owner, room)).body.workspace.preview };
    };

    it('is the active tab, or else the first one, and comes with the answer', async () => {
        const files = { 'a.py': 'text of a\n', 'b.py': 'text of b\n' };
        const active = await roomWith(files, { openTabs: ['/a.py', '/b.py'], activeTab: '/b.py' });
        expect(await active.preview()).toEqual({ path: '/b.py', text: 'text of b\n' });
        const entered = await post(active.owner, `/git/enter/${active.room}`).expect(200);
        expect(entered.body.preview).toEqual({ path: '/b.py', text: 'text of b\n' });

        const closed = await roomWith(files, { openTabs: ['/a.py', '/b.py'], activeTab: '/closed.py' });
        expect((await closed.preview()).path).toBe('/a.py');
    });

    it('has what someone is typing in it, saved or not', async () => {
        const { owner, room, preview } = await roomWith({ 'a.py': 'saved\n' }, { openTabs: ['/a.py'], activeTab: '/a.py' });
        const doc = new Y.Doc();
        const provider = new WebsocketProvider(base, room, doc, { WebSocketPolyfill: WebSocket as any, params: { token: owner.token, open: '1' }, disableBc: true });
        const text = await waitFor(() => doc.getMap<Y.Text>('files').get('/a.py'));
        text.insert(0, 'just typed\n');
        await waitFor(async () => (await preview()).text === 'just typed\nsaved\n', 900); // autosave waits a second
        provider.destroy();
    });

    it('is only its beginning', async () => {
        const lines = await roomWith({ 'a.py': 'x\n'.repeat(5000) }, { openTabs: ['/a.py'], activeTab: '/a.py' });
        expect((await lines.preview()).text.split('\n')).toHaveLength(100);
        const wide = await roomWith({ 'a.py': 'x'.repeat(50_000) }, { openTabs: ['/a.py'], activeTab: '/a.py' });
        expect((await wide.preview()).text).toHaveLength(20_000);
    });

    it('is left out when there is nothing to show, and the workspace opens all the same', async () => {
        const files = { 'image.png': Buffer.from([1, 0, 2]) };
        for (const session of [{}, { openTabs: [], activeTab: '/image.png' }, { openTabs: ['/image.png'] }, { openTabs: ['/gone.py'] }, { openTabs: ['../../../secret'] }, { openTabs: [7] }]) {
            const { owner, room } = await roomWith(files, session);
            const { workspace } = (await join(owner, room)).body;
            expect(workspace.session.id).toBe(room);
            expect(workspace).not.toHaveProperty('preview');
        }
    });
});

describe('file changes', () => {
    it('answer with the new tree, and can open a new file in the live document', async () => {
        const owner = await createUser();
        const room = wsId();
        await join(owner, room);
        const doc = new Y.Doc();
        const provider = new WebsocketProvider(base, room, doc, { WebSocketPolyfill: WebSocket as any, params: { token: owner.token }, disableBc: true });
        await waitFor(() => provider.synced);

        const created = await post(owner, `/git/file/${room}/a.txt`, { content: 'hi', open: true }).expect(201);
        expect(names(created.body.tree)).toEqual(['a.txt', 'main.py']);
        await waitFor(() => doc.getMap<Y.Text>('files').get('/a.txt')?.toString() === 'hi');

        const renamed = await request(app).patch(`/git/file/${room}`).set(auth(owner.token)).send({ oldPath: 'a.txt', newPath: 'b.txt' }).expect(200);
        expect(names(renamed.body.tree)).toEqual(['b.txt', 'main.py']);
        const deleted = await request(app).delete(`/git/file/${room}/b.txt`).set(auth(owner.token)).expect(200);
        expect(names(deleted.body.tree)).toEqual(['main.py']);

        const uploaded = await request(app).post(`/git/upload/${room}`).set(auth(owner.token))
            .field('mode', 'folder').field('paths', 'proj/c.txt').attach('files', Buffer.from('c'), 'c.txt').expect(200);
        expect(names(uploaded.body.tree)).toEqual(['c.txt', 'main.py']);
        expect(fs.existsSync(gitService.resolveFilePath(room, 'c.txt'))).toBe(true);

        provider.destroy();
    });
});

describe('comments on the control socket', () => {
    const listen = (user: User, room: string) => {
        const messages: any[] = [];
        const ws = new WebSocket(`${base}/${room}?mode=collab-control&token=${user.token}`);
        ws.on('message', data => messages.push(JSON.parse(String(data))));
        return { ws, messages, threads: () => messages.filter(m => m.type === 'comments') };
    };

    it('arrive once, and only when the person is in', async () => {
        const owner = await createUser();
        const guest = await createUser();
        const room = wsId();
        await post(owner, '/collab/rooms', { roomId: room, defaultRole: 'READ', name: 'O' }).expect(201);
        await post(owner, `/collab/rooms/${room}/comments`, { text: 'first' }).expect(201);
        await join(guest, room);

        const host = listen(owner, room);
        const visitor = listen(guest, room);
        await waitFor(() => host.threads().length === 1 && visitor.messages.length > 0);
        expect(host.threads()[0].comments.map((c: any) => c.text)).toEqual(['first']);
        await sleep(200);
        expect(visitor.threads()).toEqual([]);

        await post(owner, `/collab/rooms/${room}/requests/${guest.user.id}/approve`).expect(200);
        await waitFor(() => visitor.threads().length === 1);
        expect(visitor.threads()[0].comments.map((c: any) => c.text)).toEqual(['first']);
        await sleep(200);
        expect(host.threads()).toHaveLength(1);

        host.ws.close();
        visitor.ws.close();
    });
});
