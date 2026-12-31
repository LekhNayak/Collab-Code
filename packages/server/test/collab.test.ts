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
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Database writes of files can be held back by a test, to look at what happens while one is in flight
const gate = vi.hoisted(() => {
    process.env.RECONNECT_GRACE_MS = '3000'; // how long a restarted server waits for people to come back (20 s live)
    return { hold: false, waiting: [] as Array<() => void>, failChecks: 0 };
});
vi.mock('../src/services/WorkspaceStore', async importOriginal => {
    const original: any = await importOriginal();
    return {
        ...original,
        upsertFile: async (...args: any[]) => {
            if (gate.hold) await new Promise<void>(resolve => gate.waiting.push(resolve));
            return original.upsertFile(...args);
        },
        autosaveAuthors: async (...args: any[]) => {
            if (gate.failChecks-- > 0) throw new Error('the database is asleep');
            return original.autosaveAuthors(...args);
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
import { docNameFor, flushAll, whenLive } from '../src/collab/persistence';
import { docs, freezeAllDocuments, pendingFinalSaves } from '../src/collab/yws';
import * as awarenessProtocol from 'y-protocols/awareness';
import { WebsocketProvider } from 'y-websocket';
import { stopPresenceEcho } from '../../client/src/collab/presenceEcho';
import { gitService } from '../src/services/GitService';
import { approveRequest, createRoom, joinRoom, refresh } from '../src/collab/rooms';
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

// A minimal y-websocket client: syncs a Y.Doc and counts the document updates the server sends it.
// `opening`: as a page opening the workspace connects
async function yClient(room: string, userToken = token, doc = new Y.Doc(), opening = false) {
    const ws = new WebSocket(`${base}/${room}?token=${userToken}${opening ? '&open=1' : ''}`);
    ws.binaryType = 'arraybuffer';
    let synced = false;
    let updatesReceived = 0;
    let bytesReceived = 0;
    ws.on('message', (data: ArrayBuffer) => {
        bytesReceived += data.byteLength;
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
        bytes: () => bytesReceived,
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

    it('writes each message at once in a small room, and bursts together in a busy one', async () => {
        const room = roomId();
        const a = await yClient(room);
        const b = await yClient(room);
        const [, bOnServer] = [...docs.get(docNameFor(room))!.conns.keys()];
        const socket = (bOnServer as any)._socket;
        let writes = 0;
        for (const method of ['_write', '_writev']) {
            const original = socket[method].bind(socket);
            socket[method] = (...args: unknown[]) => {
                writes++;
                return original(...args);
            };
        }
        const text = a.doc.getText('scratch');
        const burst = async () => {
            await sleep(150);
            writes = 0;
            const length = b.doc.getText('scratch').length + 20;
            for (let i = 0; i < 20; i++) text.insert(0, 'x');
            await waitFor(() => b.doc.getText('scratch').length === length);
            return writes;
        };

        expect(await burst()).toBeGreaterThanOrEqual(20); // two people: nothing is held back

        const others = [];
        for (let i = 0; i < 9; i++) others.push(await yClient(room)); // eleven people now
        expect(await burst()).toBeLessThanOrEqual(4);
        for (const client of [a, b, ...others]) await client.close();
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

// What a restart looks like to a client: its connection is cut, the server's document is gone, and the same
// client document connects again to a server that knows only what is on disk and in the database
async function serverForgets(room: string) {
    await waitFor(() => !docs.has(docNameFor(room)), 8000);
    await pendingFinalSaves();
}

describe('after a restart', () => {
    it('keeps what was typed when a save landed that the client never heard about', async () => {
        const room = roomId();
        const a = await yClient(room);
        const text = await openFile(room, a, '/crash.txt', 'start\n');

        gate.hold = true;
        text.insert(text.length, 'typed before\n');
        await waitFor(() => gate.waiting.length > 0, 8000);
        a.ws.terminate(); // cut off before the save is confirmed
        release();
        await waitFor(async () => (await dbContent(room, '/crash.txt')) === 'start\ntyped before\n', 8000);
        await serverForgets(room);

        text.insert(text.length, 'typed while offline\n');
        const again = await yClient(room, token, a.doc);
        await waitFor(async () => (await dbContent(room, '/crash.txt')) === 'start\ntyped before\ntyped while offline\n', 12_000);
        expect(text.toString()).toBe('start\ntyped before\ntyped while offline\n');
        await again.close();
    });

    it("doesn't let someone returning with an old copy overwrite what others saved meanwhile", async () => {
        const room = roomId();
        const alice = await yClient(room);
        const aliceText = await openFile(room, alice, '/stale.txt', 'start\n');
        const bob = await yClient(room);
        const bobText = await waitFor(() => bob.files.get('/stale.txt'));
        alice.ws.terminate(); // her laptop goes to sleep

        bobText.insert(bobText.length, 'from bob\n');
        await waitFor(async () => (await dbContent(room, '/stale.txt')) === 'start\nfrom bob\n', 8000);
        await bob.close();
        await serverForgets(room);

        aliceText.insert(aliceText.length, 'from alice\n');
        const back = await yClient(room, token, alice.doc);
        await waitFor(() => aliceText.toString() === 'start\nfrom bob\n', 15_000);
        expect(await dbContent(room, '/stale.txt')).toBe('start\nfrom bob\n');
        await back.close();
    });

    it('brings someone returning with an old, unedited copy up to the newer saved version', async () => {
        const room = roomId();
        const alice = await yClient(room);
        const aliceText = await openFile(room, alice, '/asleep.txt', 'start\n');
        const bob = await yClient(room);
        const bobText = await waitFor(() => bob.files.get('/asleep.txt'));
        alice.ws.terminate();

        bobText.insert(bobText.length, 'from bob\n');
        await waitFor(async () => (await dbContent(room, '/asleep.txt')) === 'start\nfrom bob\n', 8000);
        await bob.close();
        await serverForgets(room);

        const back = await yClient(room, token, alice.doc); // she typed nothing while away
        await waitFor(() => aliceText.toString() === 'start\nfrom bob\n', 15_000);
        expect(await dbContent(room, '/asleep.txt')).toBe('start\nfrom bob\n');
        await back.close();
    });

    // Which of two copies Yjs keeps depends on the random id of the server document that created each, so both orders
    for (const [order, oldId, newId] of [['lower', 5, 4_000_000_000], ['higher', 4_000_000_000, 5]] as const) {
        it(`keeps the room's work when someone returns with a copy from before the file was reloaded (${order} id)`, async () => {
            const room = roomId();
            const alice = await yClient(room);
            docs.get(docNameFor(room))!.clientID = oldId;
            await openFile(room, alice, '/fork.txt', 'start\n');
            alice.ws.terminate(); // asleep, and the room empties
            await serverForgets(room);

            const bob = await yClient(room);
            docs.get(docNameFor(room))!.clientID = newId;
            await request(app).post(`/git/open/${room}/fork.txt`).set(auth(token)).expect(200); // loaded afresh
            const bobText = await waitFor(() => bob.files.get('/fork.txt'));
            bobText.insert(bobText.length, 'from bob\n');
            await waitFor(async () => (await dbContent(room, '/fork.txt')) === 'start\nfrom bob\n', 8000);

            const back = await yClient(room, token, alice.doc);
            await sleep(2500);
            expect(bob.files.get('/fork.txt')!.toString()).toBe('start\nfrom bob\n');
            expect(alice.doc.getMap<Y.Text>('files').get('/fork.txt')!.toString()).toBe('start\nfrom bob\n');
            expect(await dbContent(room, '/fork.txt')).toBe('start\nfrom bob\n');
            await back.close();
            await bob.close();
        });
    }

    // Someone opens a file (made by a server document with a chosen id), goes offline, and the room empties
    async function leaves(room: string, name: string, id: number) {
        const client = await yClient(room);
        docs.get(docNameFor(room))!.clientID = id;
        const text = await openFile(room, client, name, 'start\n');
        client.ws.terminate();
        await serverForgets(room);
        return { client, text };
    }
    // Someone new then opens the same file, which loads it afresh
    async function arrives(room: string, name: string, id: number) {
        const client = await yClient(room);
        docs.get(docNameFor(room))!.clientID = id;
        await request(app).post(`/git/open/${room}${name}`).set(auth(token)).expect(200);
        return { client, text: await waitFor(() => client.files.get(name)) };
    }
    const textOf = (client: { doc: Y.Doc }, name: string) => client.doc.getMap<Y.Text>('files').get(name)?.toString();

    it('leaves a deleted file deleted when an untouched old copy returns', async () => {
        const room = roomId();
        const alice = await leaves(room, '/gone.txt', 5);
        await request(app).delete(`/git/file/${room}/gone.txt`).set(auth(token)).expect(200);
        const back = await yClient(room, token, alice.client.doc);
        await sleep(2000);
        expect(fs.existsSync(gitService.resolveFilePath(room, 'gone.txt'))).toBe(false);
        expect(await dbContent(room, '/gone.txt')).toBeNull();
        await back.close();
    });

    it("leaves alone a newer file the editor can't open when an untouched old copy returns", async () => {
        const room = roomId();
        const alice = await leaves(room, '/big.txt', 5);
        const big = 'x'.repeat(2_100_000);
        await request(app).put(`/git/file/${room}/big.txt`).set(auth(token)).send({ content: big }).expect(200);
        const back = await yClient(room, token, alice.client.doc);
        await sleep(2000);
        expect(fs.statSync(gitService.resolveFilePath(room, 'big.txt')).size).toBe(big.length);
        await back.close();
    });

    for (const [order, oldId, newId] of [['lower', 5, 4_000_000_000], ['higher', 4_000_000_000, 5]] as const) {
        it(`keeps what was typed while the server was down, though someone opened the file first (${order} id)`, async () => {
            const room = roomId();
            const alice = await leaves(room, '/down.txt', oldId);
            alice.text.insert(alice.text.length, 'typed while down\n');
            const carol = await arrives(room, '/down.txt', newId);
            const back = await yClient(room, token, alice.client.doc);
            await waitFor(async () => (await dbContent(room, '/down.txt')) === 'start\ntyped while down\n', 8000);
            expect(textOf(carol.client, '/down.txt')).toBe('start\ntyped while down\n');
            expect(textOf(back, '/down.txt')).toBe('start\ntyped while down\n');
            await back.close();
            await carol.client.close();
        });

        it(`keeps the room's not-yet-saved typing when an old copy returns (${order} id)`, async () => {
            const room = roomId();
            const alice = await leaves(room, '/unsaved.txt', oldId);
            const bob = await arrives(room, '/unsaved.txt', newId);
            bob.text.insert(bob.text.length, 'just typed\n');
            await sleep(100); // before the autosave
            const back = await yClient(room, token, alice.client.doc);
            await waitFor(async () => (await dbContent(room, '/unsaved.txt')) === 'start\njust typed\n', 8000);
            expect(textOf(bob.client, '/unsaved.txt')).toBe('start\njust typed\n');
            expect(textOf(back, '/unsaved.txt')).toBe('start\njust typed\n');
            await back.close();
            await bob.client.close();
        });

        it(`doesn't let edits to an earlier version replace a newer one nobody has typed in yet (${order} id)`, async () => {
            const room = roomId();
            const alice = await leaves(room, '/older.txt', oldId);
            alice.text.insert(alice.text.length, 'from alice\n');
            await request(app).put(`/git/file/${room}/older.txt`).set(auth(token)).send({ content: 'newer\n' }).expect(200);
            const carol = await arrives(room, '/older.txt', newId);
            const back = await yClient(room, token, alice.client.doc);
            await sleep(2000);
            expect(textOf(carol.client, '/older.txt')).toBe('newer\n');
            expect(textOf(back, '/older.txt')).toBe('newer\n');
            expect(await dbContent(room, '/older.txt')).toBe('newer\n');
            await back.close();
            await carol.client.close();
        });
    }

    // A deploy: this server is up and has read the files, while the one it replaces goes on saving for its people
    describe('while the previous server was still saving', () => {
        // What is on this server's disk is then older than the database, whose row it didn't write
        const staleDisk = async (room: string, content: string) => {
            fs.writeFileSync(gitService.resolveFilePath(room, 'd.txt'), content);
            await prisma.file.update({ where: { workspaceId_path: { workspaceId: room, path: '/d.txt' } }, data: { updatedAt: new Date() } });
        };
        // Alice types and it is saved; then she has to reconnect, here
        const savedElsewhere = async (room: string) => {
            const alice = await yClient(room);
            const text = await openFile(room, alice, '/d.txt', 'start\n');
            text.insert(text.length, 'typed during the deploy\n');
            const full = 'start\ntyped during the deploy\n';
            await waitFor(() => alice.saved.get('/d.txt')?.h === cyrb53(full), 8000);
            alice.ws.terminate();
            await serverForgets(room);
            await staleDisk(room, 'start\n');
            return { alice, text, full };
        };
        let uptime: ReturnType<typeof vi.spyOn>;
        beforeEach(() => { uptime = vi.spyOn(process, 'uptime').mockReturnValue(0); });
        afterEach(() => { uptime.mockRestore(); });

        it('keeps what it saved, and what is typed next', async () => {
            const room = roomId();
            const { alice, text, full } = await savedElsewhere(room);
            const back = await yClient(room, token, alice.doc);
            text.insert(text.length, 'and after\n');
            await waitFor(async () => (await dbContent(room, '/d.txt')) === full + 'and after\n', 12_000);
            await sleep(1500);
            expect(text.toString()).toBe(full + 'and after\n');
            await back.close();
        });

        it('shows it to someone who opened the older file here', async () => {
            const room = roomId();
            const { alice, full } = await savedElsewhere(room);
            const early = await yClient(room, token, undefined, true);
            await request(app).post(`/git/open/${room}/d.txt`).set(auth(token)).expect(200);
            await waitFor(() => early.files.has('/d.txt'));
            const back = await yClient(room, token, alice.doc); // she typed nothing since
            await waitFor(() => early.files.get('/d.txt')!.toString() === full, 12_000);
            await sleep(1500);
            back.files.get('/d.txt')!.insert(0, 'next ');
            await waitFor(async () => (await dbContent(room, '/d.txt')) === 'next ' + full, 8000);
            await back.close();
            await early.close();
        });

        it("doesn't take its own earlier save, landing late, for the other server's", async () => {
            const room = roomId();
            const c = await yClient(room);
            const text = await openFile(room, c, '/d.txt', 'v0');
            const onDisk = () => fs.readFileSync(gitService.resolveFilePath(room, 'd.txt'), 'utf8');
            gate.hold = true;
            text.insert(2, ' v1');
            await waitFor(() => gate.waiting.length === 1, 8000); // on disk; its database write is slow
            text.insert(5, ' v2');
            await waitFor(() => onDisk() === 'v0 v1 v2', 8000);
            gate.waiting.shift()!(); // v1 reaches the database now, after v2 reached the disk
            await waitFor(() => gate.waiting.length === 1, 8000); // and v2's write is next
            expect(await dbContent(room, '/d.txt')).toBe('v0 v1');
            await request(app).get(`/git/tree/${room}`).set(auth(token)).expect(200);
            expect(onDisk()).toBe('v0 v1 v2');
            release();
            await waitFor(async () => (await dbContent(room, '/d.txt')) === 'v0 v1 v2', 8000);
            await c.close();
        });

        it("doesn't bring back a file that was just deleted here", async () => {
            const room = roomId();
            const c = await yClient(room);
            const text = await openFile(room, c, '/d.txt', 'v0');
            text.insert(2, ' v1');
            await waitFor(async () => (await dbContent(room, '/d.txt')) === 'v0 v1', 8000);
            await c.close();
            await serverForgets(room);
            fs.unlinkSync(gitService.resolveFilePath(room, 'd.txt')); // a checkout; the database follows in a moment
            const tree = await request(app).get(`/git/tree/${room}`).set(auth(token)).expect(200);
            expect(tree.body).toEqual([]);
        });

        it("doesn't let a clean older copy undo what someone deleted", async () => {
            const room = roomId();
            const alice = await yClient(room);
            await openFile(room, alice, '/d.txt', 'keep\nremove\n');
            const bob = await yClient(room);
            const bobText = await waitFor(() => bob.files.get('/d.txt'));
            alice.ws.terminate();
            bobText.delete(5, 7);
            await waitFor(() => bob.saved.get('/d.txt')?.h === cyrb53('keep\n'), 8000);
            await bob.close();
            await serverForgets(room);
            const carol = await yClient(room, token, undefined, true);
            await request(app).post(`/git/open/${room}/d.txt`).set(auth(token)).expect(200);
            await waitFor(() => carol.files.has('/d.txt'));
            const back = await yClient(room, token, alice.doc);
            await sleep(2500);
            for (const c of [carol, back]) expect(c.files.get('/d.txt')!.toString()).toBe('keep\n');
            expect(await dbContent(room, '/d.txt')).toBe('keep\n');
            await back.close();
            await carol.close();
        });

        it('gives a new page the newer file', async () => {
            const room = roomId();
            const { full } = await savedElsewhere(room);
            const page = await yClient(room, token, undefined, true);
            await request(app).post(`/git/open/${room}/d.txt`).set(auth(token)).expect(200);
            expect((await waitFor(() => page.files.get('/d.txt'))).toString()).toBe(full);
            await page.close();
        });
    });

    it('waits for the others to reconnect before treating a copy as old', async () => {
        const room = roomId();
        const a = await yClient(room);
        const aText = await openFile(room, a, '/both.txt', 'start\n');
        const b = await yClient(room);
        const bText = await waitFor(() => b.files.get('/both.txt'));
        a.ws.terminate();

        gate.hold = true;
        bText.insert(bText.length, 'from b\n'); // a never receives this line
        await waitFor(() => gate.waiting.length > 0, 8000);
        b.ws.terminate();
        release();
        await waitFor(async () => (await dbContent(room, '/both.txt')) === 'start\nfrom b\n', 8000);
        await serverForgets(room);

        aText.insert(0, 'from a\n');
        const a2 = await yClient(room, token, a.doc);
        await sleep(1300); // an autosave runs while only a is back
        const b2 = await yClient(room, token, b.doc);
        await waitFor(async () => (await dbContent(room, '/both.txt')) === 'from a\nstart\nfrom b\n', 12_000);
        expect(aText.toString()).toBe('from a\nstart\nfrom b\n');
        await a2.close();
        await b2.close();
    });
});

describe('opening a workspace', () => {
    const write = (room: string, files: Record<string, string | Buffer>) =>
        Object.entries(files).forEach(([p, content]) => gitService.writeFileRaw(room, p, Buffer.from(content as string)));

    it('sends the small files and the open tabs with the connection, before the page asks for anything', async () => {
        const room = roomId();
        const big = 'b'.repeat(300 * 1024);
        write(room, {
            'main.py': 'main\n', 'src/deep/util.py': 'util\r\n', 'big.txt': big, 'other-big.txt': big,
            'logo.png': Buffer.from([1, 0, 2]), 'node_modules/x/index.js': 'x', '.git/config': 'c',
        });
        const openTabs = ['/big.txt', '/missing.py', '../../secret', 7, '/main.py'];
        await prisma.ideSession.create({ data: { id: room, owner: 'x', data: { id: room, openTabs } as any } });
        const ws = new WebSocket(`${base}/${room}?token=${token}&open=1`); // it never sends a message
        ws.binaryType = 'arraybuffer';
        const doc = new Y.Doc();
        let tabsWhenTold: string[] | null = null;
        ws.on('message', (data: ArrayBuffer) => {
            const decoder = decoding.createDecoder(new Uint8Array(data));
            if (decoding.readVarUint(decoder) !== 0) return;
            const type = syncProtocol.readSyncMessage(decoder, encoding.createEncoder(), doc, 'remote');
            if (type === syncProtocol.messageYjsSyncStep2) tabsWhenTold ??= [...doc.getMap('files').keys()];
        });
        const files = doc.getMap<Y.Text>('files');
        await waitFor(() => tabsWhenTold);
        // told it is up to date once everything it is likely to show is in, and not before
        expect([...tabsWhenTold!].sort()).toEqual(['/big.txt', '/main.py', '/src/deep/util.py']);
        expect(files.get('/big.txt')!.toString()).toBe(big); // a tab is loaded whatever its size
        await sleep(200);
        expect(files.size).toBe(3);
        expect(doc.getMap<any>('saved').get('/src/deep/util.py')).toMatchObject({ h: cyrb53('util\n'), crlf: true });
        ws.terminate();
    });

    it("gives the next person everything too, typing that isn't saved yet included, and only once", async () => {
        const room = roomId();
        const content = 'line of text\n'.repeat(2000);
        write(room, { 'main.py': content });
        const a = await yClient(room, token, undefined, true);
        const text = await waitFor(() => a.files.get('/main.py'));
        text.insert(0, 'just typed\n');
        await waitFor(() => docs.get(docNameFor(room))!.getMap<Y.Text>('files').get('/main.py')!.length === content.length + 11);

        const b = await yClient(room, token, undefined, true); // like any client, it also asks what it is missing
        expect(b.files.get('/main.py')?.toString()).toBe('just typed\n' + content);
        await sleep(300);
        expect(b.bytes()).toBeLessThan(content.length * 1.5);

        // and from then on it is an ordinary connection, both ways
        b.files.get('/main.py')!.insert(0, 'from b\n');
        await waitFor(() => text.toString().startsWith('from b\njust typed\n'));
        await waitFor(async () => (await dbContent(room, '/main.py'))?.startsWith('from b\njust typed\n'), 8000);
        await a.close();
        await b.close();
    });

    it('keeps to a small budget in a large workspace', async () => {
        const room = roomId();
        write(room, Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`dir${i % 4}/f${i}.txt`, 'x'.repeat(8 * 1024)])));
        const c = await yClient(room, token, undefined, true);
        await waitFor(() => c.files.size > 0);
        await sleep(200);
        expect(c.files.size).toBe(16); // 128 KB
        await c.close();
    });

    it("loads nothing by itself just after a restart, while people are still coming back with what they typed", async () => {
        const room = roomId();
        write(room, { 'main.py': 'main\n' });
        const uptime = vi.spyOn(process, 'uptime').mockReturnValue(0);
        try {
            const c = await yClient(room, token, undefined, true);
            await sleep(300);
            expect(c.files.size).toBe(0);
            await request(app).post(`/git/open/${room}/main.py`).set(auth(token)).expect(200); // it asks, as before
            await waitFor(() => c.files.has('/main.py'));
            await c.close();
        } finally {
            uptime.mockRestore();
        }
    });

    // Files that came along with the connection must be no more dangerous than files someone opened
    for (const [order, oldId, newId] of [['lower', 5, 4_000_000_000], ['higher', 4_000_000_000, 5]] as const) {
        const freshPage = async (room: string, name: string) => {
            // the server document's id decides which copy Yjs keeps: set it as soon as the document exists
            const live = whenLive(room).then(() => { docs.get(docNameFor(room))!.clientID = newId; });
            const page = await yClient(room, token, undefined, true);
            await live;
            return { page, text: await waitFor(() => page.files.get(name)) };
        };
        const leaves = async (room: string, name: string) => {
            const client = await yClient(room);
            docs.get(docNameFor(room))!.clientID = oldId;
            const text = await openFile(room, client, name, 'start\n');
            client.ws.terminate();
            await serverForgets(room);
            return { client, text };
        };

        it(`keeps what someone typed offline when a page that opened meanwhile got the saved file (${order} id)`, async () => {
            const room = roomId();
            const alice = await leaves(room, '/f.txt');
            alice.text.insert(alice.text.length, 'typed offline\n');
            const { page } = await freshPage(room, '/f.txt');
            const back = await yClient(room, token, alice.client.doc);
            await waitFor(async () => (await dbContent(room, '/f.txt')) === 'start\ntyped offline\n', 8000);
            expect(page.files.get('/f.txt')!.toString()).toBe('start\ntyped offline\n');
            expect(back.files.get('/f.txt')!.toString()).toBe('start\ntyped offline\n');
            await back.close();
            await page.close();
        });

        it(`keeps the newer file when an old copy returns to a page that got it with the connection (${order} id)`, async () => {
            const room = roomId();
            const alice = await leaves(room, '/f.txt');
            await request(app).put(`/git/file/${room}/f.txt`).set(auth(token)).send({ content: 'newer\n' }).expect(200);
            const { page } = await freshPage(room, '/f.txt');
            const back = await yClient(room, token, alice.client.doc);
            await sleep(1800);
            expect(page.files.get('/f.txt')!.toString()).toBe('newer\n');
            expect(back.files.get('/f.txt')!.toString()).toBe('newer\n');
            expect(await dbContent(room, '/f.txt')).toBe('newer\n');
            await back.close();
            await page.close();
        });
    }

    // Alice drops out after a save she never heard about, and types on. A page opened meanwhile already has the saved file.
    for (const [order, oldId, newId] of [['lower', 5, 4_000_000_000], ['higher', 4_000_000_000, 5]] as const) {
        const unheardSave = async (room: string) => {
            const alice = await yClient(room);
            docs.get(docNameFor(room))!.clientID = oldId;
            const text = await openFile(room, alice, '/f.txt', 'start\n');
            gate.hold = true;
            text.insert(text.length, 'saved\n');
            await waitFor(() => gate.waiting.length > 0, 8000);
            alice.ws.terminate();
            release();
            await waitFor(async () => (await dbContent(room, '/f.txt')) === 'start\nsaved\n', 8000);
            await serverForgets(room);
            text.insert(text.length, 'typed offline\n');
            const live = whenLive(room).then(() => { docs.get(docNameFor(room))!.clientID = newId; });
            const page = await yClient(room, token, undefined, true);
            await live;
            const pageText = await waitFor(() => page.files.get('/f.txt'));
            expect(pageText.toString()).toBe('start\nsaved\n');
            return { alice, page, pageText };
        };

        it(`keeps what she typed (${order} id)`, async () => {
            const room = roomId();
            const { alice, page } = await unheardSave(room);
            const back = await yClient(room, token, alice.doc);
            await waitFor(async () => (await dbContent(room, '/f.txt')) === 'start\nsaved\ntyped offline\n', 12_000);
            expect(page.files.get('/f.txt')!.toString()).toBe('start\nsaved\ntyped offline\n');
            expect(back.files.get('/f.txt')!.toString()).toBe('start\nsaved\ntyped offline\n');
            await back.close();
            await page.close();
        });

        it(`keeps what she typed though the database doesn't answer at first (${order} id)`, async () => {
            const room = roomId();
            const { alice, page } = await unheardSave(room);
            gate.failChecks = 1;
            const back = await yClient(room, token, alice.doc);
            await waitFor(async () => (await dbContent(room, '/f.txt')) === 'start\nsaved\ntyped offline\n', 12_000);
            expect(gate.failChecks).toBeLessThan(0); // it did fail, and was asked again
            await back.close();
            await page.close();
        });

        it(`keeps what the other page's person typed, if they did (${order} id)`, async () => {
            const room = roomId();
            const { alice, page, pageText } = await unheardSave(room);
            pageText.insert(0, 'from the page\n');
            await waitFor(async () => (await dbContent(room, '/f.txt')) === 'from the page\nstart\nsaved\n', 8000);
            const back = await yClient(room, token, alice.doc);
            await sleep(2500);
            expect(page.files.get('/f.txt')!.toString()).toBe('from the page\nstart\nsaved\n');
            expect(await dbContent(room, '/f.txt')).toBe('from the page\nstart\nsaved\n');
            await back.close();
            await page.close();
        });

        it(`never shows an older version, or loses typing to one, while finding out (${order} id)`, async () => {
            const room = roomId();
            const alice = await yClient(room);
            docs.get(docNameFor(room))!.clientID = oldId;
            const aliceText = await openFile(room, alice, '/f.txt', 'start\n');
            const bob = await yClient(room);
            const bobText = await waitFor(() => bob.files.get('/f.txt'));
            alice.ws.terminate();
            bobText.insert(bobText.length, 'from bob\n');
            await waitFor(() => bob.saved.get('/f.txt')?.h === cyrb53('start\nfrom bob\n'), 8000);
            bob.ws.terminate();
            await serverForgets(room);
            aliceText.insert(aliceText.length, 'from alice\n');
            const live = whenLive(room).then(() => { docs.get(docNameFor(room))!.clientID = newId; });
            const carol = await yClient(room, token, undefined, true);
            await live;
            await waitFor(() => carol.files.get('/f.txt')?.toString() === 'start\nfrom bob\n');

            const seenByCarol = new Set<string>();
            carol.doc.on('update', () => seenByCarol.add(carol.files.get('/f.txt')!.toString()));
            const aliceBack = await yClient(room, token, alice.doc);
            const bobBack = await yClient(room, token, bob.doc); // whose edits alice's copy lacks
            await sleep(300);
            carol.files.get('/f.txt')!.insert(0, 'from carol\n');
            await waitFor(async () => (await dbContent(room, '/f.txt')) === 'from carol\nstart\nfrom bob\n', 8000);
            await sleep(3500); // past the time the server gives others to come back
            expect([...seenByCarol].every(t => t.includes('from bob\n'))).toBe(true);
            for (const c of [carol, aliceBack, bobBack]) expect(c.files.get('/f.txt')!.toString()).toBe('from carol\nstart\nfrom bob\n');
            expect(await dbContent(room, '/f.txt')).toBe('from carol\nstart\nfrom bob\n');
            for (const c of [carol, aliceBack, bobBack]) await c.close();
        });

        it(`doesn't let her typing on an older version replace what someone else saved since (${order} id)`, async () => {
            const room = roomId();
            const alice = await yClient(room);
            docs.get(docNameFor(room))!.clientID = oldId;
            const aliceText = await openFile(room, alice, '/f.txt', 'start\n');
            const bob = await yClient(room);
            const bobText = await waitFor(() => bob.files.get('/f.txt'));
            alice.ws.terminate();
            bobText.insert(bobText.length, 'from bob\n');
            await waitFor(async () => (await dbContent(room, '/f.txt')) === 'start\nfrom bob\n', 8000);
            await bob.close();
            await serverForgets(room);
            aliceText.insert(aliceText.length, 'from alice\n');
            const live = whenLive(room).then(() => { docs.get(docNameFor(room))!.clientID = newId; });
            const page = await yClient(room, token, undefined, true);
            await live;
            await waitFor(() => page.files.get('/f.txt')?.toString() === 'start\nfrom bob\n');
            const back = await yClient(room, token, alice.doc);
            await sleep(4500); // past the time the server gives others to come back
            await waitFor(() => back.files.get('/f.txt')!.toString() === 'start\nfrom bob\n', 8000);
            expect(page.files.get('/f.txt')!.toString()).toBe('start\nfrom bob\n');
            expect(await dbContent(room, '/f.txt')).toBe('start\nfrom bob\n');
            await back.close();
            await page.close();
        });
    }

    it('applies the roles of a room set up while someone was already connected to it', async () => {
        const room = roomId();
        const [owner, stranger] = [await createUser(), await createUser()];
        const early = await yClient(room, owner.token, undefined, true); // connects while its join is on the way
        const other = await yClient(room, stranger.token, undefined, true);
        const closed = new Promise<number>(resolve => other.ws.once('close', resolve));
        await joinRoom(room, { id: owner.user.id, name: 'Owner' }); // the first to join a new room owns it
        await refresh(room);
        expect(await closed).toBe(4003);
        expect(early.ws.readyState).toBe(WebSocket.OPEN);
        await early.close();
    });

    it('lets a request wait for the document of someone who is still connecting', async () => {
        const room = roomId();
        const waiting = whenLive(room);
        const c = await yClient(room, token, undefined, true);
        await waiting;
        expect(docs.has(docNameFor(room))).toBe(true);
        await c.close();

        const started = Date.now();
        await whenLive(roomId(), 200); // nobody comes
        expect(Date.now() - started).toBeLessThan(2000);
    });
});

const cursorMessage = (doc: Y.Doc) => {
    const awareness = new awarenessProtocol.Awareness(doc);
    awareness.setLocalState({ user: { name: 'x' } });
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, 1);
    encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(awareness, [doc.clientID]));
    awareness.destroy();
    return encoding.toUint8Array(encoder);
};

describe("the app's presence (cursors)", () => {
    it("doesn't send other people's cursors back to the server", async () => {
        const room = roomId();
        const sent = { a: 0, b: 0 }; // awareness messages each browser sends
        const connect = (who: 'a' | 'b') => {
            class Counting extends WebSocket {
                send(data: any, ...rest: any[]) {
                    if (data[0] === 1) sent[who]++;
                    return (super.send as any)(data, ...rest);
                }
            }
            const provider = new WebsocketProvider(base, room, new Y.Doc(), { params: { token }, WebSocketPolyfill: Counting as any, disableBc: true });
            stopPresenceEcho(provider);
            return provider;
        };
        const a = connect('a');
        const b = connect('b');
        a.awareness.setLocalStateField('user', { name: 'a' });
        await waitFor(() => a.synced && b.synced && b.awareness.getStates().size === 2);
        await sleep(300);
        const before = sent.b;

        for (let i = 0; i < 5; i++) {
            a.awareness.setLocalStateField('selection', { at: i });
            await sleep(30);
        }
        await waitFor(() => (b.awareness.getStates().get(a.doc.clientID) as any)?.selection?.at === 4);
        await sleep(200);
        expect(sent.b - before).toBe(0);

        a.destroy();
        b.destroy();
    });
});

// Keep last: it leaves the document server shutting down
describe('shutting down', () => {
    it('stops handling messages, so a backlog cannot hold up the final saves, and turns new connections away', async () => {
        const room = roomId();
        const a = await yClient(room);
        const b = await yClient(room);
        const serverDoc = docs.get(docNameFor(room))!;
        freezeAllDocuments();

        let cursorsAtB = 0;
        b.ws.on('message', (data: ArrayBuffer) => {
            if (new Uint8Array(data)[0] === 1) cursorsAtB++;
        });
        a.ws.send(cursorMessage(a.doc));
        await sleep(400);
        expect(cursorsAtB).toBe(0);

        const late = new WebSocket(`${base}/${room}?token=${token}`);
        const code = await new Promise<number>(resolve => {
            late.on('close', resolve);
            setTimeout(() => resolve(0), 3000);
        });
        expect(code).toBe(1012);

        a.ws.terminate();
        b.ws.terminate();
        serverDoc.conns.forEach((_, conn) => conn.terminate());
        late.terminate();
    });
});

