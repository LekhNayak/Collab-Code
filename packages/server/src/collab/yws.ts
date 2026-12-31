// The Yjs WebSocket server: one shared Y.Doc per document name, kept in sync with every connected client.
//
// A trimmed TypeScript copy of y-websocket 1.5's bin/utils.js (same wire protocol, so the y-websocket client is
// unchanged), with these differences:
//  - a connection's own document updates aren't sent back to it (they were echoed to the sender on every
//    keystroke). Awareness still goes to everyone, the sender included: the client drops a connection after 30 s
//    without a message, and a person alone in a document only hears their own awareness renewals.
//  - read-only connections: document updates from a connection with `readOnly` set are dropped, checked on every
//    message so a role change applies to the open connection (it used to be a monkeypatch on ws.on)
//  - the final save when the last client leaves is tracked, so a shutdown waits for it instead of cutting it off
//  - writes to each connection are batched in busy rooms (WSSharedDoc.hold)
//  - a cap on live documents, so a burst of connections can't exhaust the memory of a small instance
//  - a page opening the workspace gets everything with the connection, not after asking for it (setupWSConnection)
//  - no LevelDB persistence and no HTTP callbacks (collab/persistence.ts does the saving)

import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import type WebSocket from 'ws';
import type { Socket } from 'net';

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const PING_MS = 30_000;
// In a busy room each connection's messages are collected and written together, at most once per window: one socket
// write per message was the largest share of the server's CPU. Rooms of up to BATCH_ABOVE send at once, since there
// the wait would cost more latency than it saves.
const BROADCAST_WINDOW_MS = Number(process.env.BROADCAST_WINDOW_MS ?? 25);
const BATCH_ABOVE = 10;
// Beyond this many documents in memory, new ones are refused with 1013 ("try again later"); clients retry
const MAX_LIVE_DOCS = Number(process.env.MAX_LIVE_DOCS) || 300;

// hasEverything: this connection was sent the whole document when it opened (and every update since)
export type DocConnection = WebSocket & { userId?: string; readOnly?: boolean; hasEverything?: boolean };

export interface Persistence {
    bindState(docName: string, doc: WSSharedDoc): void;
    writeState(docName: string, doc: WSSharedDoc): Promise<void>;
    applyClientState(doc: WSSharedDoc, update: Uint8Array, origin: unknown): void;
    /** Someone opens the workspace: loads its small files and the tabs they had open */
    preload(docName: string): Promise<void>;
}

let persistence: Persistence | null = null;
export const setPersistence = (p: Persistence | null) => {
    persistence = p;
};

export const docs = new Map<string, WSSharedDoc>();

// Final saves of documents whose last client left: shutdown waits for these
const finalSaves = new Set<Promise<void>>();
export const pendingFinalSaves = () => Promise.all([...finalSaves]).then(() => undefined);

export class WSSharedDoc extends Y.Doc {
    readonly name: string;
    // Each connection and the awareness client ids it controls (removed when it closes)
    readonly conns = new Map<DocConnection, Set<number>>();
    readonly awareness: awarenessProtocol.Awareness;
    private readonly held = new Set<Socket>();
    private releaseTimer: NodeJS.Timeout | null = null;
    private releasedAt = 0;

    /** Holds back this connection's writes until the next release */
    hold(conn: DocConnection) {
        const socket: Socket | undefined = (conn as any)._socket;
        // (nor while shutting down: the process exits right after the last saves are announced)
        if (closing || BROADCAST_WINDOW_MS <= 0 || this.conns.size <= BATCH_ABOVE || !socket || this.held.has(socket)) return;
        socket.cork();
        this.held.add(socket);
        this.releaseTimer ??= setTimeout(() => this.release(), Math.max(0, this.releasedAt + BROADCAST_WINDOW_MS - Date.now()));
    }

    private release() {
        this.releaseTimer = null;
        this.releasedAt = Date.now();
        this.held.forEach(socket => socket.uncork());
        this.held.clear();
    }

    constructor(name: string) {
        super({ gc: true });
        this.name = name;
        this.awareness = new awarenessProtocol.Awareness(this);
        this.awareness.setLocalState(null);

        this.awareness.on('update', ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, conn: DocConnection | null) => {
            const changed = added.concat(updated, removed);
            if (conn !== null) {
                const controlled = this.conns.get(conn);
                if (controlled) {
                    added.forEach(id => controlled.add(id));
                    removed.forEach(id => controlled.delete(id));
                }
            }
            const encoder = encoding.createEncoder();
            encoding.writeVarUint(encoder, MESSAGE_AWARENESS);
            encoding.writeVarUint8Array(encoder, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed));
            const message = encoding.toUint8Array(encoder);
            this.conns.forEach((_, c) => send(this, c, message));
        });

        this.on('update', (update: Uint8Array, origin: unknown) => {
            const encoder = encoding.createEncoder();
            encoding.writeVarUint(encoder, MESSAGE_SYNC);
            syncProtocol.writeUpdate(encoder, update);
            const message = encoding.toUint8Array(encoder);
            // The connection that sent this update already has it
            this.conns.forEach((_, c) => {
                if (c !== origin) send(this, c, message);
            });
        });
    }
}

function getYDoc(name: string): WSSharedDoc {
    let doc = docs.get(name);
    if (!doc) {
        doc = new WSSharedDoc(name);
        persistence?.bindState(name, doc);
        docs.set(name, doc);
    }
    return doc;
}

const NOTHING_NEW = Y.encodeStateAsUpdate(new Y.Doc());

// A sync message carrying an update; as step 2 it also tells the client that it is up to date
function syncMessage(type: typeof syncProtocol.messageYjsSyncStep2 | typeof syncProtocol.messageYjsUpdate, update: Uint8Array) {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    encoding.writeVarUint(encoder, type);
    encoding.writeVarUint8Array(encoder, update);
    return encoding.toUint8Array(encoder);
}

// Sync step 2 (a client's whole state) and updates: the messages that change the document
const changesDocument = (message: Uint8Array) => message[0] === MESSAGE_SYNC && message[1] !== syncProtocol.messageYjsSyncStep1;

function onMessage(conn: DocConnection, doc: WSSharedDoc, message: Uint8Array) {
    // Read-only people still receive the document and share their cursor; their edits are dropped
    if (conn.readOnly && changesDocument(message)) return;
    try {
        const encoder = encoding.createEncoder();
        const decoder = decoding.createDecoder(message);
        switch (decoding.readVarUint(decoder)) {
            case MESSAGE_SYNC:
                // A client's state, sent as it connects, goes through persistence: it can carry an old copy of a file
                if (message[1] === syncProtocol.messageYjsSyncStep2 && persistence) {
                    decoding.readVarUint(decoder); // the sync message's type
                    persistence.applyClientState(doc, decoding.readVarUint8Array(decoder), conn);
                    break;
                }
                // "What am I missing?", asked before what it was sent on connecting arrived: nothing
                if (message[1] === syncProtocol.messageYjsSyncStep1 && conn.hasEverything) {
                    send(doc, conn, syncMessage(syncProtocol.messageYjsSyncStep2, NOTHING_NEW));
                    break;
                }
                encoding.writeVarUint(encoder, MESSAGE_SYNC);
                syncProtocol.readSyncMessage(decoder, encoder, doc, conn);
                // Only reply when there is something after the message type
                if (encoding.length(encoder) > 1) send(doc, conn, encoding.toUint8Array(encoder));
                break;
            case MESSAGE_AWARENESS:
                awarenessProtocol.applyAwarenessUpdate(doc.awareness, decoding.readVarUint8Array(decoder), conn);
                break;
        }
    } catch (err) {
        console.error(`[Collab] Bad message on ${doc.name}:`, err);
    }
}

function closeConn(doc: WSSharedDoc, conn: DocConnection) {
    const controlled = doc.conns.get(conn);
    if (controlled) {
        doc.conns.delete(conn);
        awarenessProtocol.removeAwarenessStates(doc.awareness, [...controlled], null);
        if (doc.conns.size === 0) {
            docs.delete(doc.name);
            const save = (persistence ? persistence.writeState(doc.name, doc) : Promise.resolve())
                .catch(err => console.error(`[Collab] Final save of ${doc.name} failed:`, err))
                .finally(() => {
                    finalSaves.delete(save);
                    doc.destroy();
                });
            finalSaves.add(save);
        }
    }
    conn.close();
}

function send(doc: WSSharedDoc, conn: DocConnection, message: Uint8Array) {
    if (conn.readyState !== conn.CONNECTING && conn.readyState !== conn.OPEN) {
        closeConn(doc, conn);
        return;
    }
    try {
        doc.hold(conn);
        conn.send(message, err => {
            if (err) closeConn(doc, conn);
        });
    } catch {
        closeConn(doc, conn);
    }
}

/**
 * Connects a WebSocket to the shared document `docName`.
 *
 * `opening`: a page is opening the workspace, so its own document is still empty. Normally a client first asks for the
 * document, then for each file, and waits for every answer; this one is sent the document at once, then the files it is
 * likely to show, and is told it is up to date when they are in.
 */
export function setupWSConnection(conn: DocConnection, docName: string, opening = false) {
    if (closing) {
        conn.close(1012, 'Server restarting'); // the client tries again, and reaches the next instance
        return;
    }
    if (!docs.has(docName) && docs.size >= MAX_LIVE_DOCS) {
        conn.close(1013, 'Server busy, try again shortly');
        return;
    }
    conn.binaryType = 'arraybuffer';
    const doc = getYDoc(docName);
    doc.conns.set(conn, new Set());
    conn.on('message', (data: ArrayBuffer) => onMessage(conn, doc, new Uint8Array(data)));

    // A connection whose other end vanished is closed after a missed pong
    let pongReceived = true;
    const pinger = setInterval(() => {
        if (!pongReceived) {
            if (doc.conns.has(conn)) closeConn(doc, conn);
            clearInterval(pinger);
        } else if (doc.conns.has(conn)) {
            pongReceived = false;
            try {
                conn.ping();
            } catch {
                closeConn(doc, conn);
                clearInterval(pinger);
            }
        }
    }, PING_MS);
    conn.on('close', () => {
        closeConn(doc, conn);
        clearInterval(pinger);
    });
    conn.on('pong', () => {
        pongReceived = true;
    });

    // Start syncing: our state vector, and who is here
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(encoder, doc);
    send(doc, conn, encoding.toUint8Array(encoder));
    const states = doc.awareness.getStates();
    if (states.size > 0) {
        const awarenessEncoder = encoding.createEncoder();
        encoding.writeVarUint(awarenessEncoder, MESSAGE_AWARENESS);
        encoding.writeVarUint8Array(awarenessEncoder, awarenessProtocol.encodeAwarenessUpdate(doc.awareness, [...states.keys()]));
        send(doc, conn, encoding.toUint8Array(awarenessEncoder));
    }

    if (opening && persistence) {
        conn.hasEverything = true; // what is there now, and from here on every update as it happens
        send(doc, conn, syncMessage(syncProtocol.messageYjsUpdate, Y.encodeStateAsUpdate(doc)));
        persistence.preload(docName)
            .catch(err => console.error(`[Collab] Could not load files for ${docName}:`, err)) // the page asks for them itself
            .finally(() => {
                if (doc.conns.has(conn)) send(doc, conn, syncMessage(syncProtocol.messageYjsSyncStep2, NOTHING_NEW));
            });
    }
}

let closing = false;

/** Shutdown: read nothing more from any document connection and take no new ones, so a backlog of typing and
 *  cursors can't hold up the last saves. Clients keep their edits and send them to the next instance. */
export function freezeAllDocuments() {
    closing = true;
    docs.forEach(doc => doc.conns.forEach((_, conn) => {
        conn.readOnly = true; // for messages already read
        conn.pause();
    }));
}
