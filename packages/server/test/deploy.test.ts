// A release: for up to a minute, two servers run side by side. Requests and new connections go to the new one, while the
// connections people already have stay with the previous one until it stops. Here both run in this process, each with its
// own memory and disk, behind one address, and the page's own code talks to them.
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import prisma from '../src/db';
import { createUser, dbContent, sleep, waitFor } from './helpers';

// `overlapMs`: how long this server takes for granted that the one before it may still be running
async function startServer(overlapMs: number) {
    vi.resetModules();
    process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-test-'));
    process.env.DEPLOY_OVERLAP_MS = String(overlapMs);
    const { app } = await import('../src/app');
    const { setupWebSocket } = await import('../src/socket/index');
    const server = http.createServer(app);
    let connections = 0;
    server.on('upgrade', () => { connections++; });
    setupWebSocket(server);
    return {
        server,
        connections: () => connections,
        ...await import('../src/collab/yws'),
        ...await import('../src/collab/persistence'),
        ...await import('../src/collab/rooms'),
        db: (await import('../src/db')).default,
    };
}
type Server = Awaited<ReturnType<typeof startServer>>;

let previous: Server;
let next: Server;
let answering: Server; // gets the requests and the new connections
const front = http.createServer((req, res) => answering.server.emit('request', req, res));
front.on('upgrade', (...args) => answering.server.emit('upgrade', ...args));

let address: string;
let me: string; // the token of whoever uses the page's code
let api: typeof import('../../client/src/api');
let collab: typeof import('../../client/src/collab/openCollabFile');
let tree: typeof import('../../client/src/collab/treeNews');

beforeAll(async () => {
    previous = await startServer(0);
    next = await startServer(60 * 60_000);
    await new Promise<void>(resolve => front.listen(0, '127.0.0.1', resolve));
    address = `127.0.0.1:${(front.address() as AddressInfo).port}`;
    vi.stubEnv('VITE_API_URL', `http://${address}`);
    vi.stubGlobal('window', { fetch });
    vi.stubGlobal('localStorage', { getItem: () => me });
    api = await import('../../client/src/api');
    collab = await import('../../client/src/collab/openCollabFile');
    tree = await import('../../client/src/collab/treeNews');
});

const open: Array<{ provider: WebsocketProvider }> = [];
beforeEach(async () => {
    answering = previous;
    me = (await createUser()).token;
});
afterEach(async () => {
    open.splice(0).forEach(({ provider }) => provider.destroy());
    await waitFor(() => previous.docs.size + next.docs.size === 0);
    await Promise.all([previous.pendingFinalSaves(), next.pendingFinalSaves()]);
});
afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    front.close();
    front.closeAllConnections();
    await Promise.all([prisma, previous.db, next.db].map(db => db.$disconnect()));
});

const roomId = () => `CR-${crypto.randomBytes(4).toString('hex')}`;

// Someone's page, connected to the room's document
async function page(room: string, token = me) {
    const doc = new Y.Doc();
    const provider = new WebsocketProvider(`ws://${address}`, room, doc, { params: { token }, disableBc: true });
    const workspace = { doc, provider, files: doc.getMap<Y.Text>('files'), saved: doc.getMap<any>('saved') };
    collab.followMoves(workspace);
    open.push(workspace);
    await waitFor(() => provider.synced);
    return workspace;
}

describe('while a new server takes over', () => {
    it('opens a file made there, and keeps what is being typed', async () => {
        const room = roomId();
        const alice = await page(room);
        await api.createFile(room, '/main.py', false, 'start\n', true);
        const main = await waitFor(() => alice.files.get('/main.py'));
        const type = (text: string) => main.insert(main.length, text);

        answering = next;
        const before = next.connections();
        type('just before\n');
        await api.createFile(room, '/new.py', false, 'new\n', true);
        await api.createFile(room, '/other.py', false, 'other\n', true);
        const opening = Promise.all(['/new.py', '/other.py'].map(p => collab.openCollabFile(alice, room, p)));
        await sleep(20);
        type('meanwhile\n');
        await opening;
        type('after\n');
        const created = alice.files.get('/new.py')!;
        expect(created.toString()).toBe('new\n');
        expect(alice.files.get('/other.py')!.toString()).toBe('other\n');
        expect(next.connections() - before).toBe(1); // moved once, not once for every file
        created.insert(0, 'my ');

        const all = 'start\njust before\nmeanwhile\nafter\n';
        await waitFor(async () => (await dbContent(room, '/main.py')) === all, 8000);
        await waitFor(async () => (await dbContent(room, '/new.py')) === 'my new\n', 8000);
        expect(main.toString()).toBe(all);
    });

    it('takes everyone in the room along', async () => {
        const room = roomId();
        const [alice, bob] = [await page(room), await page(room)];
        await api.createFile(room, '/main.py', false, 'start\n', true);
        const hers = await waitFor(() => alice.files.get('/main.py'));
        const his = await waitFor(() => bob.files.get('/main.py'));
        let news = 0;
        tree.watchTree(bob, () => { news++; });

        answering = next;
        await api.createFile(room, '/new.py', false, 'new\n', true);
        his.insert(his.length, 'bob\n');
        await collab.openCollabFile(alice, room, '/new.py');
        hers.insert(hers.length, 'alice\n');
        await waitFor(() => bob.files.has('/new.py') && his.toString() === hers.toString());
        his.insert(his.length, 'bob again\n');

        await waitFor(async () => (await dbContent(room, '/main.py')) === his.toString(), 8000);
        for (const line of ['start', 'bob', 'alice', 'bob again']) expect(hers.toString().split('\n').filter(l => l === line)).toHaveLength(1);
        expect(previous.docs.size).toBe(0); // nobody is left there
        expect(news).toBeGreaterThan(0); // so his page also loads its list of files again, with the new one

        const before = next.connections();
        await page(room);
        await sleep(200);
        expect(next.connections() - before).toBe(1); // whoever comes later has nowhere to move to
    });

    it('opens it too when someone else is on the new server already', async () => {
        const room = roomId();
        const alice = await page(room);
        await api.createFile(room, '/main.py', false, 'start\n', true);
        const [hers, herToken] = [await waitFor(() => alice.files.get('/main.py')), me];

        answering = next;
        me = (await createUser()).token;
        const bob = await page(room); // he reloaded his page, for instance
        await collab.openCollabFile(bob, room, '/main.py');
        me = herToken;
        hers.insert(hers.length, 'alice\n');
        await api.createFile(room, '/new.py', false, 'new\n', true);
        const opening = collab.openCollabFile(alice, room, '/new.py');
        await waitFor(() => alice.files.has('/new.py'), 5000);
        await opening;
        const text = (who: typeof bob) => who.files.get('/main.py')!.toString();
        await waitFor(() => text(alice) === 'start\nalice\n' && text(bob) === text(alice));
        await waitFor(async () => (await dbContent(room, '/main.py')) === 'start\nalice\n', 8000);
    });

    it('works for someone who may only read', async () => {
        const room = roomId();
        const [owner, reader] = [await createUser(), await createUser()];
        await previous.createRoom(room, { id: owner.user.id, name: 'Owner' }, 'READ');
        await previous.joinRoom(room, { id: reader.user.id, name: 'Reader' });
        await previous.approveRequest(room, owner.user.id, reader.user.id);
        me = owner.token;
        await api.createFile(room, '/main.py', false, 'start\n');

        me = reader.token;
        const bob = await page(room);
        answering = next;
        await collab.openCollabFile(bob, room, '/main.py');
        expect(bob.files.get('/main.py')!.toString()).toBe('start\n');
    });

    it('loads the list of files again on reaching the new server, which could not announce earlier changes', async () => {
        const room = roomId();
        const bob = await page(room);
        await api.createFile(room, '/main.py', false, 'start\n', true);
        await waitFor(() => bob.files.has('/main.py'));
        await sleep(100);
        let news = 0;
        tree.watchTree(bob, () => { news++; });

        answering = next;
        await api.createFile(room, '/folder', true); // by someone else, say
        await sleep(300);
        expect(news).toBe(0);
        previous.docs.forEach(doc => doc.conns.forEach((_, conn) => conn.terminate())); // the previous server is gone
        await waitFor(() => news > 0, 5000);
    });

    it('stays where it is when there is another reason not to open a file', async () => {
        const room = roomId();
        const alice = await page(room);
        const connection = alice.provider.ws;
        await expect(collab.openCollabFile(alice, room, '/nope.py')).rejects.toThrow('File not found');
        expect(alice.provider.ws).toBe(connection);
    });
});
