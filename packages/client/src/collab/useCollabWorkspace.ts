// One Y.Doc + WebSocket per workspace for the whole IDE session.
//
// The doc (see packages/server/src/collab/persistence.ts) holds
//   files: path -> Y.Text   created by the server when a file is first opened
//   saved: path -> SavedMeta hash of the last version the server saved to disk and the database
// The server autosaves edits, so the client never writes file contents itself.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { stopPresenceEcho } from './presenceEcho';
import { WS_BASE } from '../config';
import { openFile as apiOpenFile } from '../api';
import { cyrb53, type SavedMeta } from './hash';

export interface CollabWorkspace {
    doc: Y.Doc;
    provider: WebsocketProvider;
    files: Y.Map<Y.Text>;
    saved: Y.Map<SavedMeta>;
}

const CURSOR_COLORS = [
    '#f44747', '#dcdcaa', '#4ec9b0', '#569cd6', '#c586c0',
    '#ce9178', '#9cdcfe', '#d7ba7d', '#608b4e', '#d16969',
];

// Render's free plan can take ~a minute to wake up
const CONNECT_TIMEOUT_MS = 60000;
const OPEN_TIMEOUT_MS = 15000;

// The server closes with a 4xxx code when this person may no longer use the document (removed from the room,
// the exam or the contest). y-websocket would otherwise reconnect forever, each attempt costing the server an
// access check. Stopping here leaves the rest of the UI to explain what happened.
export function stopOnRefusal(provider: WebsocketProvider) {
    provider.on('connection-close', (event: CloseEvent | null) => {
        if (event && event.code >= 4000 && event.code < 5000) provider.disconnect();
    });
}

type User = { name: string; id: string | null };

function connect(roomId: string, user: User): CollabWorkspace {
    const doc = new Y.Doc();
    const token = localStorage.getItem('token') || '';
    // `open`: we have nothing yet. The document and the files we're likely to show then come with the connection,
    // instead of one request after another.
    const params: Record<string, string> = { ...(token ? { token } : {}), open: '1' };
    const provider = new WebsocketProvider(WS_BASE, roomId, doc, {
        params,
        // Same-browser tabs would otherwise sync directly, mixing up e.g. two students' exam docs
        disableBc: true,
    });
    // From then on we have a copy: a reconnect compares it with the server's
    provider.once('sync', () => { delete params.open; });
    stopOnRefusal(provider);
    stopPresenceEcho(provider);
    provider.awareness.setLocalStateField('user', {
        name: user.name,
        id: user.id,
        color: CURSOR_COLORS[Math.floor(Math.random() * CURSOR_COLORS.length)],
    });
    console.log(`[Collab] Connecting to room: ${roomId} as ${user.name}`);
    return { doc, provider, files: doc.getMap('files'), saved: doc.getMap('saved') };
}

function close({ doc, provider }: CollabWorkspace) {
    provider.destroy();
    // destroy() also drops the provider's listeners (stopOnRefusal included) but connect() would still work:
    // a stale reference calling it would reconnect forever. Nothing may reconnect a destroyed provider.
    provider.connect = () => {};
    doc.destroy();
}

// A connection made before the page that will use it is ready for it (startPage.ts)
let early: { roomId: string; user: User; workspace: CollabWorkspace } | null = null;
let inUse: string | null = null; // the room the page is connected to

export function connectEarly(roomId: string, user: User) {
    if (inUse === roomId || early?.roomId === roomId) return;
    if (early) close(early.workspace); // for another room, never used
    const mine = { roomId, user, workspace: connect(roomId, user) };
    early = mine;
    setTimeout(() => {
        if (early !== mine) return;
        early = null; // the page didn't come for it: not let in, or gone elsewhere
        close(mine.workspace);
    }, 15_000);
}

function takeEarly(roomId: string, user: User): CollabWorkspace | null {
    if (!early || early.roomId !== roomId || early.user.id !== user.id || early.user.name !== user.name) return null;
    const { workspace } = early;
    early = null;
    // Refused back then (not let in yet), and stopped trying: now it may
    if (!workspace.provider.shouldConnect) workspace.provider.connect();
    return workspace;
}

export function useCollabWorkspace(roomId: string | undefined, user: User, enabled = true): CollabWorkspace | null {
    const [workspace, setWorkspace] = useState<CollabWorkspace | null>(null);

    useEffect(() => {
        if (!roomId || !enabled) return;
        const me = { name: user.name, id: user.id };
        const opened = takeEarly(roomId, me) ?? connect(roomId, me);
        inUse = roomId;
        // Publishing the connection we just opened is the point of this effect
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setWorkspace(opened);
        return () => {
            inUse = null;
            close(opened);
            setWorkspace(null);
        };
    }, [roomId, user.name, user.id, enabled]);

    return workspace;
}

function waitForSync(provider: WebsocketProvider): Promise<void> {
    if (provider.synced) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            provider.off('sync', onSync);
            reject(new Error('Could not connect to the collaboration server'));
        }, CONNECT_TIMEOUT_MS);
        const onSync = (isSynced: boolean) => {
            if (!isSynced) return;
            clearTimeout(timer);
            provider.off('sync', onSync);
            resolve();
        };
        provider.on('sync', onSync);
    });
}

function waitForKey<T>(map: Y.Map<T>, key: string, timeoutMs: number): { promise: Promise<void>; cancel: () => void } {
    let cancel = () => {};
    const promise = new Promise<void>((resolve, reject) => {
        if (map.has(key)) return resolve();
        const timer = setTimeout(() => {
            cancel();
            reject(new Error('Timed out loading the file'));
        }, timeoutMs);
        const onChange = () => {
            if (!map.has(key)) return;
            cancel();
            resolve();
        };
        cancel = () => {
            clearTimeout(timer);
            map.unobserve(onChange);
        };
        map.observe(onChange);
    });
    return { promise, cancel };
}

// Makes sure a file is in the shared doc. Instant if it came with the connection or anyone already opened it this
// session; otherwise the server loads it from disk and it arrives over the WebSocket.
// `load` asks the server to do that where the file may not exist yet (contests use their own route, which creates it), so
// it isn't worth waiting for the connection first: the server does the waiting.
export async function openCollabFile(
    ws: CollabWorkspace,
    workspaceId: string,
    path: string,
    load?: () => Promise<unknown>,
): Promise<void> {
    if (!load) await waitForSync(ws.provider);
    if (ws.files.has(path)) return;
    // Subscribe before asking: the update can arrive before the HTTP response
    const arrival = waitForKey(ws.files, path, load ? CONNECT_TIMEOUT_MS : OPEN_TIMEOUT_MS);
    const ask = load ?? (() => apiOpenFile(workspaceId, path));
    const connected = ws.provider.synced;
    try {
        await ask().catch(async err => {
            if (connected) throw err;
            // Our connection took longer than the server waits for one: ask again once it is there
            await waitForSync(ws.provider);
            if (!ws.files.has(path)) await ask();
        });
    } catch (err) {
        arrival.cancel();
        throw err;
    }
    await arrival.promise;
}

// A file's shared text, or null until the document has it. React looks again right after it starts listening, so a file
// that arrives between drawing the page and listening isn't missed.
export function useFileText(ws: CollabWorkspace | null, path: string): Y.Text | null {
    const listen = useCallback((changed: () => void) => {
        ws?.files.observe(changed);
        return () => ws?.files.unobserve(changed);
    }, [ws]);
    return useSyncExternalStore(listen, () => (path && ws?.files.get(path)) || null);
}

// How many people are in the workspace right now. A person with two tabs open counts once.
export function useOnlineCount(ws: CollabWorkspace | null): number {
    const [count, setCount] = useState(1);

    useEffect(() => {
        if (!ws) return;
        const { awareness } = ws.provider;
        const recount = () => {
            const people = new Set<string>();
            awareness.getStates().forEach((state, clientId) => {
                if (!state.user) return;
                people.add(state.user.id ? `u:${state.user.id}` : `c:${clientId}`);
            });
            setCount(Math.max(1, people.size));
        };
        awareness.on('change', recount);
        recount();
        return () => awareness.off('change', recount);
    }, [ws]);

    return count;
}

// Calls `onChange` whenever anyone (including this client) adds, removes, moves or uploads files, as announced by the
// server through `meta.treeRev`. The first value that arrives on connect is a change too: it covers anything that
// happened between loading the tree over HTTP and the live connection coming up.
// `announcedAt` is when the first announcement of the burst arrived: a tree fetched after that includes the change.
export function useTreeChanges(ws: CollabWorkspace | null, onChange: (announcedAt: number) => void): void {
    const latest = useRef(onChange);
    useEffect(() => {
        latest.current = onChange;
    });

    useEffect(() => {
        if (!ws) return;
        const meta = ws.doc.getMap<number>('meta');
        let timer: ReturnType<typeof setTimeout> | null = null;
        let firstAt = 0;
        const observer = () => {
            // Bursts (an upload, a pull) arrive as several bumps; refetch once
            if (!timer) firstAt = Date.now();
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => {
                timer = null;
                latest.current(firstAt);
            }, 200);
        };
        meta.observe(observer);
        return () => {
            meta.unobserve(observer);
            if (timer) clearTimeout(timer);
        };
    }, [ws]);
}

const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every(x => b.has(x));
const NONE: Set<string> = new Set();

// Paths (among `paths`) whose current text differs from what the server last saved.
//
// Only files that actually changed are looked at again, and each text's hash is kept until that text changes:
// someone typing in one file no longer makes every client re-hash every open tab several times a second.
export function useDirtyPaths(ws: CollabWorkspace | null, paths: string[]): Set<string> {
    const [dirty, setDirty] = useState<Set<string>>(() => new Set());
    const key = paths.join('\n');

    useEffect(() => {
        if (!ws) return;
        const open = new Set(key ? key.split('\n') : []);
        const hashes = new Map<string, string>(); // path -> hash of its current text
        const stale = new Set<string>(open);        // paths to look at in the next pass
        const isDirty = new Set<string>();
        let timer: ReturnType<typeof setTimeout> | null = null;

        const recompute = () => {
            timer = null;
            stale.forEach(p => {
                const text = ws.files.get(p);
                const meta = ws.saved.get(p);
                let h = hashes.get(p);
                if (text && h === undefined) {
                    h = cyrb53(text.toString());
                    hashes.set(p, h);
                }
                if (text && meta && h !== meta.h) isDirty.add(p);
                else isDirty.delete(p);
            });
            stale.clear();
            const next = new Set(isDirty);
            setDirty(prev => (sameSet(prev, next) ? prev : next));
        };
        const schedule = () => {
            if (!timer) timer = setTimeout(recompute, 150);
        };
        const touch = (p: unknown, textChanged: boolean) => {
            if (typeof p !== 'string' || !open.has(p)) return false;
            if (textChanged) hashes.delete(p);
            stale.add(p);
            return true;
        };
        const onFilesChange: Parameters<typeof ws.files.observeDeep>[0] = (events, tr) => {
            const edited: string[] = [];
            for (const e of events) {
                if (e.target === ws.files) {
                    // a file was added to or removed from the doc
                    e.changes.keys.forEach((_, p) => touch(p, true));
                } else if (touch(e.path[0], true)) {
                    edited.push(e.path[0] as string);
                }
            }
            // Show the dot right away on our own typing; the hash check confirms it shortly after
            if (tr.local && edited.length > 0) {
                setDirty(prev => (edited.every(p => prev.has(p)) ? prev : new Set([...prev, ...edited])));
            }
            schedule();
        };
        const onSavedChange = (e: Y.YMapEvent<SavedMeta>) => {
            let any = false;
            e.keysChanged.forEach(p => { any = touch(p, false) || any; });
            if (any) schedule();
        };

        ws.files.observeDeep(onFilesChange);
        ws.saved.observe(onSavedChange);
        recompute();
        return () => {
            ws.files.unobserveDeep(onFilesChange);
            ws.saved.unobserve(onSavedChange);
            if (timer) clearTimeout(timer);
        };
    }, [ws, key]);

    return ws ? dirty : NONE;
}
