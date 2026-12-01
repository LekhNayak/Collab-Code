import fs from 'fs';
import http from 'http';
import crypto from 'crypto';
import type { AddressInfo } from 'net';
import request from 'supertest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Database writes of files can be held back by a test, to look at what happens while one is in flight
const gate = vi.hoisted(() => ({ hold: false, waiting: [] as Array<() => void> }));
vi.mock('../src/services/WorkspaceStore', async importOriginal => {
    const original: any = await importOriginal();
    return {
        ...original,
        upsertFile: async (...args: any[]) => {
            if (gate.hold) await new Promise<void>(resolve => gate.waiting.push(resolve));
            return original.upsertFile(...args);
        },
    };
});
const release = () => {
    gate.hold = false;
    gate.waiting.splice(0).forEach(resolve => resolve());
};

import { app } from '../src/app';
import prisma from '../src/db';
import { setupWebSocket } from '../src/socket/index';
import { flushAll } from '../src/collab/persistence';
import { gitService } from '../src/services/GitService';
import { approveRequest, createRoom, joinRoom } from '../src/collab/rooms';
import { cyrb53 } from '../src/collab/text';
import { auth, createUser, sleep, waitFor } from './helpers';

let server: http.Server;
let base: string;
let token: string;

beforeAll(async () => {
    server = http.createServer(app);
    setupWebSocket(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    token = (await createUser()).token;
});

afterAll(async () => {
    release();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await prisma.$disconnect();
});

const roomId = () => `CR-${crypto.randomBytes(4).toString('hex')}`;

// A minimal y-websocket client: syncs a Y.Doc and counts the document updates the server sends it
async function yClient(room: string, userToken = token) {
    const doc = new Y.Doc();
    const ws = new WebSocket(`${base}/${room}?token=${userToken}`);
    ws.binaryType = 'arraybuffer';
    let synced = false;
    let updatesReceived = 0;
    ws.on('message', (data: ArrayBuffer) => {
        const decoder = decoding.createDecoder(new Uint8Array(data));
        if (decoding.readVarUint(decoder) !== 0) return; // awareness
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, 0);
        const type = syncProtocol.readSyncMessage(decoder, encoder, doc, 'remote');
        if (encoding.length(encoder) > 1) ws.send(encoding.toUint8Array(encoder));
        if (type === syncProtocol.messageYjsSyncStep2) synced = true;
        if (type === syncProtocol.messageYjsUpdate) updatesReceived++;
    });
    doc.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin === 'remote' || ws.readyState !== WebSocket.OPEN) return;
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, 0);
        syncProtocol.writeUpdate(encoder, update);
        ws.send(encoding.toUint8Array(encoder));
    });
    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => {
            const encoder = encoding.createEncoder();
            encoding.writeVarUint(encoder, 0);
            syncProtocol.writeSyncStep1(encoder, doc);
            ws.send(encoding.toUint8Array(encoder));
            resolve();
        });
        ws.once('error', reject);
    });
    await waitFor(() => synced);
    return {
        doc,
        ws,
        files: doc.getMap<Y.Text>('files'),
        saved: doc.getMap<{ h: string }>('saved'),
        updates: () => updatesReceived,
        close: () => new Promise<void>(resolve => {
            ws.once('close', () => resolve());
            ws.close();
        }),
    };
}

// Puts a file on disk and into the live document, like the editor opening it
async function openFile(room: string, client: Awaited<ReturnType<typeof yClient>>, path: string, content: string) {
    gitService.writeFileRaw(room, path.slice(1), Buffer.from(content));
    await request(app).post(`/git/open/${room}${path}`).set(auth(token)).expect(200);
    return waitFor(() => client.files.get(path));
}

const dbContent = async (room: string, path: string) => {
    const row = await prisma.file.findUnique({ where: { workspaceId_path: { workspaceId: room, path } } });
    return row?.data ? Buffer.from(row.data).toString('utf8') : null;
};

describe('the Yjs server', () => {
    it("doesn't send a client's own edits back to it, but sends them to everyone else", async () => {
        const room = roomId();
        const a = await yClient(room);
        const b = await yClient(room);
        const aBefore = a.updates();
        const bBefore = b.updates();

        a.doc.getText('scratch').insert(0, 'hello');
        await waitFor(() => b.doc.getText('scratch').toString() === 'hello');
        await sleep(200);
        expect(b.updates()).toBeGreaterThan(bBefore);
        expect(a.updates()).toBe(aBefore);
        await a.close();
        await b.close();
    });

    it('drops edits from people with read access', async () => {
        const room = roomId();
        const owner = await createUser();
        const reader = await createUser();
        await createRoom(room, { id: owner.user.id, name: 'Owner' }, 'READ');
        await joinRoom(room, { id: reader.user.id, name: 'Reader' });
        await approveRequest(room, owner.user.id, reader.user.id);

        const o = await yClient(room, owner.token);
        const r = await yClient(room, reader.token);
        r.doc.getText('scratch').insert(0, 'not allowed');
        o.doc.getText('scratch').insert(0, 'ok');
        await waitFor(() => r.doc.getText('scratch').toString().includes('ok'));
        await sleep(300);
        expect(o.doc.getText('scratch').toString()).toBe('ok');
        await o.close();
        await r.close();
    });
});

describe('autosave', () => {
    it('saves edits to disk and the database, and marks them saved', async () => {
        const room = roomId();
        const c = await yClient(room);
        const text = await openFile(room, c, '/main.py', 'print(1)\n');
        text.insert(text.length, 'print(2)\n');

        await waitFor(async () => (await dbContent(room, '/main.py')) === 'print(1)\nprint(2)\n', 8000);
        expect(fs.readFileSync(gitService.resolveFilePath(room, 'main.py'), 'utf8')).toBe('print(1)\nprint(2)\n');
        // the unsaved dot clears: the saved hash (sent to every client) matches the text
        await waitFor(() => c.saved.get('/main.py')?.h === cyrb53(text.toString()), 5000);
        await c.close();
    });

    it('still lets a change made on disk win over stale editor content', async () => {
        const room = roomId();
        const c = await yClient(room);
        const text = await openFile(room, c, '/a.txt', 'one\n');
        // someone else (a git pull, another process) rewrites the file without telling the document
        await sleep(20);
        fs.writeFileSync(gitService.resolveFilePath(room, 'a.txt'), 'from disk\n');
        text.insert(0, 'stale edit ');
        await waitFor(() => text.toString() === 'from disk\n', 8000);
        await c.close();
    });

    it("doesn't hold the workspace while a database write is slow, and doesn't revert newer edits", async () => {
        const room = roomId();
        const c = await yClient(room);
        const text = await openFile(room, c, '/b.txt', 'v0');

        gate.hold = true;
        text.delete(0, text.length);
        text.insert(0, 'v1');
        await waitFor(() => gate.waiting.length > 0, 8000); // v1 is on disk, its database write is held

        // Other requests on the workspace don't wait for the database
        const started = Date.now();
        await request(app).get(`/git/tree/${room}`).set(auth(token)).expect(200);
        expect(Date.now() - started).toBeLessThan(2000);

        // Typing on while v1's write is pending: v2 reaches the disk, nothing is reverted
        text.delete(0, text.length);
        text.insert(0, 'v2');
        await waitFor(() => fs.readFileSync(gitService.resolveFilePath(room, 'b.txt'), 'utf8') === 'v2', 8000);
        release();

        await waitFor(async () => (await dbContent(room, '/b.txt')) === 'v2', 8000);
        expect(text.toString()).toBe('v2');
        await c.close();
    });

    it("doesn't bring back a file deleted while its save was in flight", async () => {
        const room = roomId();
        const c = await yClient(room);
        const text = await openFile(room, c, '/gone.txt', 'x');

        gate.hold = true;
        text.insert(1, 'y');
        await waitFor(() => gate.waiting.length > 0, 8000);
        const deleting = request(app).delete(`/git/file/${room}/gone.txt`).set(auth(token));
        await sleep(200);
        release();
        await deleting.expect(200);

        await sleep(300);
        expect(await dbContent(room, '/gone.txt')).toBeNull();
        expect(fs.existsSync(gitService.resolveFilePath(room, 'gone.txt'))).toBe(false);
        await c.close();
    });

    it('saves edits made just before the last person left, before shutting down', async () => {
        const room = roomId();
        const c = await yClient(room);
        const text = await openFile(room, c, '/last.txt', 'a');
        text.insert(1, 'b');
        await sleep(100); // well before the autosave would run
        await c.close();
        await flushAll();
        expect(await dbContent(room, '/last.txt')).toBe('ab');
    });
});
