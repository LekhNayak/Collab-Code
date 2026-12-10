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
const gate = vi.hoisted(() => {
    process.env.RECONNECT_GRACE_MS = '3000'; // how long a restarted server waits for people to come back (20 s live)
    return { hold: false, waiting: [] as Array<() => void> };
});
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
import { docNameFor, flushAll } from '../src/collab/persistence';
import { docs, freezeAllDocuments, pendingFinalSaves } from '../src/collab/yws';
import * as awarenessProtocol from 'y-protocols/awareness';
import { WebsocketProvider } from 'y-websocket';
import { stopPresenceEcho } from '../../client/src/collab/presenceEcho';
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
async function yClient(room: string, userToken = token, doc = new Y.Doc()) {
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

