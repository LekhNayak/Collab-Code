// Server-side ownership of the live collaborative documents.
//
// One Y.Doc per workspace, named `ws-<workspaceId>`:
//   files: Y.Map<Y.Text>     path -> file text. Only the server adds entries (openFile), so two
//                            clients can never race to seed the same file.
//   saved: Y.Map<SavedMeta>  path -> hash + format of the last durably saved version. Clients
//                            compare it with their own text to show the "unsaved" dot.
//
// Edits are flushed to disk and then to Postgres shortly after they happen, and immediately when
// the last client disconnects or the process shuts down. Disk work for a workspace runs under its
// lock (./lock.ts); the database writes that follow go through the workspace's database queue after
// the lock is released, so a slow database doesn't hold up file operations. Functions documented as
// "lock held" expect the caller to hold the lock.
//
// `saved` is what the database has: a file's hash moves there only after its database write commits,
// so a failed write leaves the unsaved dot on and is retried.

import fs from 'fs';
import path from 'path';
import * as Y from 'yjs';
import { setPersistence, docs, pendingFinalSaves } from './yws';
import { gitService } from '../services/GitService';
import * as store from '../services/WorkspaceStore';
import { dbWritesDrained, inDbOrder, withLock } from './lock';
import { cyrb53, decodeText, fromY, toY, type SavedMeta } from './text';
import { metrics } from '../metrics';

// Transaction origin for server-side changes that mirror the disk; they never mark files dirty
export const DISK_ORIGIN = 'disk';

const DOC_PREFIX = 'ws-';
const FLUSH_WAIT_MS = 1000;
const FLUSH_MAX_WAIT_MS = 5000;
const RETRY_MAX_MS = 30000;
// After a document is created (a restart, or the first person back), how long to wait for the others to reconnect
// before concluding that the copy it holds is older than the saved one
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS) || 20_000;
// Larger files can't be opened in the editor. The same limit as what the database keeps: a file you can edit
// must survive a restart (before, 2-5 MB files could be edited but their changes were lost on restart).
export const EDIT_MAX_BYTES = store.MAX_FILE_BYTES;
// Total text a workspace's live document may hold. A reconnecting client sends the whole document in one
// message, so this stays well under the WebSocket message limit (socket/index.ts).
export const DOC_MAX_CHARS = Number(process.env.DOC_MAX_CHARS) || 12 * 1024 * 1024;

export const docNameFor = (ws: string) => DOC_PREFIX + ws;
const workspaceOf = (docName: string) => (docName.startsWith(DOC_PREFIX) ? docName.slice(DOC_PREFIX.length) : null);

const filesOf = (doc: Y.Doc) => doc.getMap<Y.Text>('files');
const savedOf = (doc: Y.Doc) => doc.getMap<SavedMeta>('saved');

// What this process last wrote to a file: if the file's size and modification time still match, the disk holds
// exactly that, and there's no need to read it back before the next save. `committed`: the database has it too.
interface Written {
    h: string;
    mtimeMs: number;
    size: number;
    committed: boolean;
}

interface DocState {
    ws: string;
    dirty: Set<string>;
    timer: NodeJS.Timeout | null;
    firstDirtyAt: number;
    retryMs: number;
    closed: boolean;
    written: Map<string, Written>;
    createdAt: number;
}
const states = new WeakMap<Y.Doc, DocState>();

// A file written to disk and waiting for its database write
interface PendingSave {
    p: string;
    ytext: Y.Text;
    buf: Buffer;
    h: string;
    format: { crlf: boolean; bom: boolean };
    authors: Uint8Array;
}

// Whose edits a version of the document contains: its state vector, without the server's own entries (metadata a
// client may never have received)
function authorsOf(doc: Y.Doc): Uint8Array {
    const vector = Y.decodeStateVector(Y.encodeStateVector(doc));
    vector.delete(doc.clientID);
    return Y.encodeStateVector(vector);
}

// Does this document have every edit a saved version was made from? (Deletions aren't counted: at worst a line
// someone deleted comes back, nothing is lost.)
function hasSeen(doc: Y.Doc, authors: Uint8Array): boolean {
    const have = Y.decodeStateVector(Y.encodeStateVector(doc));
    return [...Y.decodeStateVector(authors)].every(([client, clock]) => (have.get(client) ?? 0) >= clock);
}

// The disk holds something this document doesn't know it saved. Either the file was changed behind its back (a git
// pull, an upload), which wins; or it is an earlier autosave whose confirmation never reached anyone, because the
// server stopped first. Then the editor wins, as long as it has everything that went into that save.
async function whichWins(doc: Y.Doc, state: DocState, p: string, abs: string): Promise<'editor' | 'disk' | 'wait'> {
    let authors: Uint8Array | null;
    try {
        authors = await store.autosaveAuthors(state.ws, p, fs.readFileSync(abs));
    } catch (err) {
        console.error(`[Collab] Could not check ${state.ws}${p} against the database:`, err);
        return 'wait';
    }
    if (!authors) return 'disk';
    if (hasSeen(doc, authors)) return 'editor';
    return !state.closed && Date.now() - state.createdAt < RECONNECT_GRACE_MS ? 'wait' : 'disk';
}

const statOf = (abs: string) => {
    try {
        const stat = fs.statSync(abs);
        return stat.isFile() ? stat : null;
    } catch {
        return null;
    }
};

function remember(state: DocState, p: string, abs: string, h: string, committed: boolean) {
    const stat = statOf(abs);
    if (stat) state.written.set(p, { h, mtimeMs: stat.mtimeMs, size: stat.size, committed });
    else state.written.delete(p);
}

const liveDoc = (ws: string): Y.Doc | undefined => docs.get(docNameFor(ws));
export const isLive = (ws: string) => docs.has(docNameFor(ws));

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function readDisk(abs: string): { text: string; meta: SavedMeta } | null {
    if (!fs.existsSync(abs)) return null;
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > EDIT_MAX_BYTES) return null;
    const str = decodeText(fs.readFileSync(abs));
    return str === null ? null : toY(str);
}

const isHighSurrogate = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff;

// Replaces a file's text in place (keeping editor bindings alive) with a minimal prefix/suffix edit
function replaceText(doc: Y.Doc, p: string, text: string, meta: SavedMeta): void {
    const files = filesOf(doc);
    doc.transact(() => {
        const ytext = files.get(p);
        if (ytext) {
            const cur = ytext.toString();
            if (cur !== text) {
                let start = 0;
                const max = Math.min(cur.length, text.length);
                while (start < max && cur.charCodeAt(start) === text.charCodeAt(start)) start++;
                let endCur = cur.length;
                let endNew = text.length;
                while (endCur > start && endNew > start && cur.charCodeAt(endCur - 1) === text.charCodeAt(endNew - 1)) {
                    endCur--;
                    endNew--;
                }
                // Never split a surrogate pair — Yjs would replace both halves with U+FFFD
                if (start > 0 && isHighSurrogate(cur.charCodeAt(start - 1))) start--;
                if (endCur < cur.length && isLowSurrogate(cur.charCodeAt(endCur))) {
                    endCur++;
                    endNew++;
                }
                ytext.delete(start, endCur - start);
                ytext.insert(start, text.slice(start, endNew));
            }
        }
        savedOf(doc).set(p, meta);
    }, DISK_ORIGIN);
}

const typeId = (text: Y.Text) => Y.createRelativePositionFromTypeIndex(text, 0).type!;

// A client's state, sent as it connects, can bring its own copy of a file this document already has: it was away
// while everyone left, and the file was loaded afresh since. Yjs would keep one of the two by random id. Theirs
// stands only if it is the current text plus their own unsaved typing; otherwise the current one does.
function applyClientState(doc: Y.Doc, update: Uint8Array, origin: unknown): void {
    const state = states.get(doc);
    const files = filesOf(doc);
    const rivals: Array<{ p: string; text: string; meta?: SavedMeta }> = [];
    if (state && files.size > 0) {
        const theirs = new Y.Doc();
        Y.applyUpdate(theirs, update);
        const complete = !theirs.store.pendingStructs;
        filesOf(theirs).forEach((other, p) => {
            const mine = files.get(p);
            if (!mine || Y.compareIDs(typeId(mine), typeId(other))) return;
            const current = mine.toString();
            const builtOnCurrent = complete && savedOf(theirs).get(p)?.h === cyrb53(current);
            rivals.push({ p, text: builtOnCurrent ? other.toString() : current, meta: savedOf(doc).get(p) });
        });
        theirs.destroy();
    }

    Y.applyUpdate(doc, update, origin);
    if (!state || rivals.length === 0) return;

    for (const { p, text, meta } of rivals) {
        doc.transact(() => {
            files.set(p, new Y.Text(text)); // made after both, so it is the one everyone keeps
            if (meta) savedOf(doc).set(p, meta);
        }, DISK_ORIGIN);
        if (meta?.h === cyrb53(text)) state.dirty.delete(p);
        else state.dirty.add(p);
    }
    scheduleFlush(doc, state);
}

function scheduleFlush(doc: Y.Doc, state: DocState): void {
    if (state.closed) return;
    const now = Date.now();
    if (!state.firstDirtyAt) state.firstDirtyAt = now;
    if (state.timer) clearTimeout(state.timer);
    const wait = Math.max(0, Math.min(FLUSH_WAIT_MS, state.firstDirtyAt + FLUSH_MAX_WAIT_MS - now));
    state.timer = setTimeout(() => runFlush(doc, state), wait);
}

// Autosave: disk under the lock, then the database in the workspace's write order with the lock released
function runFlush(doc: Y.Doc, state: DocState): void {
    state.timer = null;
    const started = Date.now();
    withLock(state.ws, () => writeDirtyToDisk(doc))
        .then(pending => commitToDb(doc, pending))
        .then(ok => metrics.flushed(Date.now() - started, ok))
        .catch(err => {
            metrics.flushed(Date.now() - started, false);
            console.error(`[Collab] Flush failed for ${state.ws}:`, err);
        });
}

interface DiskResult {
    pending: PendingSave[]; // written to disk, the database still needs them
    failed: string[];       // couldn't be written to disk
}

// Writes every dirty file of a doc to disk (lock held) and returns what the database still needs.
async function writeDirtyToDisk(doc: Y.Doc): Promise<DiskResult> {
    const state = states.get(doc);
    if (!state || state.dirty.size === 0) return { pending: [], failed: [] };
    const { ws } = state;
    const paths = [...state.dirty];
    state.dirty.clear();
    state.firstDirtyAt = 0;

    try {
        await store.ensureOnDisk(ws);
    } catch (err) {
        // Disk writes below still go ahead; DB writes will fail and be retried
        console.error(`[Collab] Could not check ${ws} against the database:`, err);
    }

    const files = filesOf(doc);
    const saved = savedOf(doc);
    const pending: PendingSave[] = [];
    const failed: string[] = [];

    for (const p of paths) {
        const ytext = files.get(p);
        if (!ytext) continue; // deleted or renamed since it was edited
        let abs: string;
        try {
            abs = gitService.resolveFilePath(ws, p);
        } catch {
            continue;
        }

        const text = ytext.toString();
        const h = cyrb53(text);
        const meta = saved.get(p);
        const last = state.written.get(p);
        // Already on disk and in the database: edited back to what was saved
        if (last && last.h === h && last.committed) continue;

        // Read the disk only if it may hold something this process didn't write
        const stat = statOf(abs);
        const unchanged = !!last && !!stat && stat.mtimeMs === last.mtimeMs && stat.size === last.size;
        const onDisk = unchanged ? null : readDisk(abs);
        const diskHash = unchanged ? last!.h : onDisk?.meta.h;

        // An untouched copy has nothing to save when the disk has the same, or when there's no file to compare it with
        // (deleted since, or replaced by one the editor can't open)
        if (!last && meta?.h === h && (!onDisk || diskHash === h)) continue;

        if (meta && onDisk && diskHash !== meta.h && diskHash !== h && diskHash !== last?.h) {
            const winner = await whichWins(doc, state, p, abs);
            if (winner === 'wait') {
                failed.push(p); // stays unsaved and is looked at again
                continue;
            }
            if (winner === 'disk') {
                console.warn(`[Collab] ${ws}${p} changed on disk; replacing stale editor content`);
                replaceText(doc, p, onDisk.text, onDisk.meta);
                state.written.delete(p);
                continue;
            }
        } else if (!last && meta?.h === h && onDisk) {
            // An unedited copy that no longer matches the disk: someone saved something newer while it was away
            const winner = await whichWins(doc, state, p, abs);
            if (winner === 'wait') {
                failed.push(p);
                continue;
            }
            if (winner === 'disk') {
                replaceText(doc, p, onDisk.text, onDisk.meta);
                continue;
            }
        }

        const format = meta ?? onDisk?.meta ?? { crlf: false, bom: false };
        const buf = Buffer.from(fromY(text, format), 'utf-8');
        try {
            if (diskHash !== h) {
                fs.mkdirSync(path.dirname(abs), { recursive: true });
                fs.writeFileSync(abs, buf);
            }
            remember(state, p, abs, h, false);
            pending.push({ p, ytext, buf, h, format: { crlf: format.crlf, bom: format.bom }, authors: authorsOf(doc) });
        } catch (err) {
            console.error(`[Collab] Failed to write ${ws}${p}:`, err);
            failed.push(p);
        }
    }
    return { pending, failed };
}

// Writes saved files to the database, in the workspace's write order. Resolves to true when everything is
// durably saved; failed files stay dirty and are retried with backoff.
async function commitToDb(doc: Y.Doc, { pending, failed: diskFailed }: DiskResult): Promise<boolean> {
    const state = states.get(doc);
    if (!state) return true;
    const { ws } = state;
    const failed = new Set<string>(diskFailed);
    if (pending.length > 0) {
        await inDbOrder(ws, async () => {
            for (const item of pending) {
                try {
                    await store.upsertFile(ws, item.p, item.buf, item.authors);
                } catch (err) {
                    console.error(`[Collab] Failed to save ${ws}${item.p}:`, err);
                    failed.add(item.p);
                    continue;
                }
                const written = state.written.get(item.p);
                if (written?.h === item.h) written.committed = true;
                // Only if it's still the same file (not deleted or renamed meanwhile)
                if (filesOf(doc).get(item.p) === item.ytext) {
                    doc.transact(() => savedOf(doc).set(item.p, { h: item.h, ...item.format }), DISK_ORIGIN);
                }
            }
        });
    }

    if (failed.size === 0) {
        state.retryMs = FLUSH_WAIT_MS;
        return true;
    }
    failed.forEach(p => state.dirty.add(p));
    if (!state.closed) {
        if (state.timer) clearTimeout(state.timer);
        state.timer = setTimeout(() => runFlush(doc, state), state.retryMs);
        state.retryMs = Math.min(state.retryMs * 2, RETRY_MAX_MS);
    }
    return false;
}

// Disk and database, waiting for both (lock held)
async function flushDoc(doc: Y.Doc): Promise<boolean> {
    return commitToDb(doc, await writeDirtyToDisk(doc));
}

export function initCollabPersistence(): void {
    setPersistence({
        applyClientState,

        // Called synchronously by yws.ts when a doc is created; must not throw
        bindState: (docName: string, doc: Y.Doc) => {
            try {
                const ws = workspaceOf(docName);
                if (!ws) return;
                const state: DocState = { ws, dirty: new Set(), timer: null, firstDirtyAt: 0, retryMs: FLUSH_WAIT_MS, closed: false, written: new Map(), createdAt: Date.now() };
                states.set(doc, state);

                const files = filesOf(doc);
                files.observeDeep((events, tr) => {
                    if (tr.origin === DISK_ORIGIN) return;
                    for (const event of events) {
                        if (event.target === files) {
                            // Entries re-added by a client reconnecting with state from an earlier doc
                            event.changes.keys.forEach((change, key) => {
                                if (change.action !== 'delete') state.dirty.add(key);
                            });
                        } else if (typeof event.path[0] === 'string') {
                            state.dirty.add(event.path[0]);
                        }
                    }
                    if (state.dirty.size > 0) scheduleFlush(doc, state);
                });
            } catch (err) {
                console.error(`[Collab] Failed to set up ${docName}:`, err);
            }
        },

        // Called when the last client disconnects; yws.ts destroys the doc afterwards and shutdown waits for this.
        // An unhandled rejection here would crash the process, so this never rejects.
        writeState: async (_docName: string, doc: Y.Doc) => {
            const state = states.get(doc);
            if (!state) return;
            state.closed = true;
            if (state.timer) {
                clearTimeout(state.timer);
                state.timer = null;
            }
            try {
                for (let attempt = 0; attempt < 4; attempt++) {
                    const disk = await withLock(state.ws, () => writeDirtyToDisk(doc));
                    if (await commitToDb(doc, disk)) return;
                    await sleep(1000 * 2 ** attempt);
                }
                console.error(`[Collab] Gave up saving ${state.dirty.size} file(s) in ${state.ws} after the last client left`);
            } catch (err) {
                console.error(`[Collab] Final save failed for ${state.ws}:`, err);
            }
        },
    });
}

// ---- Operations used by the REST routes (lock held) ----

export type OpenResult = { ok: true } | { ok: false; status: number; error: string };

// Loads a file into the workspace's live doc, if it isn't there already
export function openFile(ws: string, filePath: string): OpenResult {
    const doc = liveDoc(ws);
    if (!doc) return { ok: false, status: 409, error: 'Not connected to this workspace yet' };
    const p = store.normalizePath(filePath);
    const files = filesOf(doc);
    if (files.has(p)) return { ok: true };

    const abs = gitService.resolveFilePath(ws, p);
    if (!fs.existsSync(abs)) return { ok: false, status: 404, error: `File not found: ${p}` };
    const stat = fs.statSync(abs);
    if (!stat.isFile()) return { ok: false, status: 400, error: `Not a file: ${p}` };
    if (stat.size > EDIT_MAX_BYTES) {
        return { ok: false, status: 413, error: `File is too large to open in the editor (over ${Math.round(EDIT_MAX_BYTES / 1024 / 1024)} MB)` };
    }
    const str = decodeText(fs.readFileSync(abs));
    if (str === null) return { ok: false, status: 415, error: 'Binary or non-UTF-8 file — it can\'t be edited here' };

    const { text, meta } = toY(str);
    let open = 0;
    files.forEach(t => { open += t.length; });
    if (open + text.length > DOC_MAX_CHARS) {
        return { ok: false, status: 413, error: 'Too many large files are open in this workspace; delete or close some first' };
    }
    doc.transact(() => {
        files.set(p, new Y.Text(text));
        savedOf(doc).set(p, meta);
    }, DISK_ORIGIN);
    // The disk holds exactly this text: the first save won't need to read the file again
    const state = states.get(doc);
    if (state) remember(state, p, abs, meta.h, true);
    return { ok: true };
}

// Tells everyone connected to a workspace that its files or folders changed (created, deleted, renamed, uploaded, pulled…),
// so their file trees refetch. Clients watch `meta.treeRev`; only its changing matters, not the value.
export function announceTreeChange(ws: string): void {
    const doc = liveDoc(ws);
    if (!doc) return;
    const meta = doc.getMap<number>('meta');
    doc.transact(() => meta.set('treeRev', (meta.get('treeRev') ?? 0) + 1), DISK_ORIGIN);
}

// Saves pending edits of a workspace now. Resolves to false if something couldn't be saved.
export async function flushWorkspace(ws: string): Promise<boolean> {
    const doc = liveDoc(ws);
    if (!doc) return true;
    const state = states.get(doc);
    if (state?.timer) {
        clearTimeout(state.timer);
        state.timer = null;
    }
    return flushDoc(doc);
}

// Current editor content of a file in the on-disk format, if it is open in the live doc
export function liveContent(ws: string, filePath: string): string | undefined {
    const doc = liveDoc(ws);
    if (!doc) return undefined;
    const p = store.normalizePath(filePath);
    const ytext = filesOf(doc).get(p);
    if (!ytext) return undefined;
    return fromY(ytext.toString(), savedOf(doc).get(p) ?? { crlf: false, bom: false });
}

// Removes a file (or a directory's files) from the live doc. Returns the ones that had unsaved
// edits, so a rename can carry them over. Open tabs on other clients close when their key goes.
export function detachPaths(ws: string, filePath: string): Array<{ path: string; text: string; meta?: SavedMeta }> {
    const doc = liveDoc(ws);
    if (!doc) return [];
    const prefix = store.normalizePath(filePath);
    const files = filesOf(doc);
    const saved = savedOf(doc);
    const state = states.get(doc);
    const unsaved: Array<{ path: string; text: string; meta?: SavedMeta }> = [];
    doc.transact(() => {
        for (const key of [...files.keys()]) {
            if (key !== prefix && !key.startsWith(prefix + '/')) continue;
            const text = files.get(key)!.toString();
            const meta = saved.get(key);
            if (!meta || meta.h !== cyrb53(text)) unsaved.push({ path: key, text, meta });
            files.delete(key);
            saved.delete(key);
            state?.dirty.delete(key);
            state?.written.delete(key);
        }
    }, DISK_ORIGIN);
    return unsaved;
}

// Writes detached unsaved edits to a new location after a rename/move. Returns the paths written.
export function writeDetached(ws: string, edits: ReturnType<typeof detachPaths>, fromPrefix: string, toPrefix: string): string[] {
    const from = store.normalizePath(fromPrefix);
    const to = store.normalizePath(toPrefix);
    return edits.map(e => {
        const target = to + e.path.slice(from.length);
        gitService.writeFile(ws, target, fromY(e.text, e.meta ?? { crlf: false, bom: false }));
        return target;
    });
}

// Brings open files in line with the disk after a git pull/checkout, upload or direct write.
// Only files whose disk content differs from their last saved version are touched, so edits to
// files the operation didn't change are kept.
export function reloadFromDisk(ws: string): void {
    const doc = liveDoc(ws);
    if (!doc) return;
    const files = filesOf(doc);
    const saved = savedOf(doc);
    const state = states.get(doc);
    for (const p of [...files.keys()]) {
        let abs: string;
        try {
            abs = gitService.resolveFilePath(ws, p);
        } catch {
            continue;
        }
        const onDisk = readDisk(abs);
        if (!onDisk) {
            detachPaths(ws, p);
        } else if (onDisk.meta.h !== saved.get(p)?.h && onDisk.meta.h !== state?.written.get(p)?.h) {
            // Changed by the operation (not just our own autosave whose database write is still pending)
            replaceText(doc, p, onDisk.text, onDisk.meta);
            state?.dirty.delete(p);
            state?.written.delete(p);
        }
    }
}

// Saves every live doc, waits for the final saves of docs whose last client already left, and for every queued
// database write; used on shutdown
export async function flushAll(): Promise<void> {
    await Promise.all([...docs.entries()].map(([name, doc]) => {
        const ws = workspaceOf(name);
        if (!ws) return undefined;
        return withLock(ws, () => writeDirtyToDisk(doc))
            .then(disk => commitToDb(doc, disk))
            .catch(err => console.error(`[Collab] Shutdown save failed for ${ws}:`, err));
    }));
    await pendingFinalSaves();
    await dbWritesDrained();
}
