// One simulated person in a collab room: the same Yjs client the browser uses (y-websocket's provider), one Y.Doc,
// a typing model, a cursor published through awareness, and latency markers.
//
// Latency: now and then the user types a marker, "@@<user>~<n>~<sent time>~<flag>@@". The sent time is in the
// marker itself, so any other client, in any worker thread, can compute how long the edit took to reach it the
// moment its own copy of the document contains the marker. Nothing is shared between threads for that.
//   flag n  sent while connected and synced: counts for latency
//   flag o  typed while offline: counts for integrity only (it arrives after a reconnect, so its "latency" is the outage)
// A receiver also skips markers sent before its own connection opened, which reach it through the initial state
// transfer rather than as live edits.

import * as Y from 'yjs';
import WebSocket from 'ws';
import { WebsocketProvider } from 'y-websocket';
import { http } from './api.ts';
import { stopPresenceEcho } from '../../../client/src/collab/presenceEcho.ts';
import { makeRng, nowUs, sha1, sleep } from './util.ts';
import type { Rng } from './util.ts';

export interface UserSpec {
    id: string;
    username: string;
    token: string;
    room: string;
    /** Position inside the room (0 = the first person, the owner) */
    index: number;
    /** Unique across the whole run: part of every marker */
    global: number;
    /** Types at the room's shared spot (several people in one place) instead of its own region */
    shared: boolean;
    seed: number;
}

export interface Model {
    /** File to open, as in POST /git/open */
    file: string;
    cpsMin: number;
    cpsMax: number;
    burstMs: [number, number];
    pauseMs: [number, number];
    /** Plain characters typed between markers */
    markerEvery: number;
    deleteChance: number;
}

export const DEFAULT_MODEL: Model = {
    file: 'main.py',
    cpsMin: 4,
    cpsMax: 6,
    burstMs: [1000, 3000],
    pauseMs: [1000, 4000],
    markerEvery: 12,
    deleteChance: 0.08,
};

export interface Counters {
    insertedChars: number;
    deletedChars: number;
    plainKeys: number;
    markersSent: number;
    markersSentOffline: number;
    markersSeen: number;
    drops: number;
    closes: number;
    refusals: number;
    errors: number;
    reconnects: number;
    /** The server replaced the file's shared text ("the disk wins"); the client re-binds to the new one, as the app does */
    rebinds: number;
}

export const MARKER = /@@([a-z0-9]+)~(\d+)~([a-z0-9]+)~([no])@@/g;

/** The starting file is FILE_LINES lines like this one. Typing positions are found by these lines, which nobody deletes. */
export const fillerLine = (n: number) => `value_${n} = ${n}  # line ${n}`;
export const FILE_LINES = 120;
const SHARED_LINE = 2; // where the "shared" users type
const FIRST_HOME_LINE = 5; // solo users get lines 5 to 104, one each
const HOME_LINES = 100;
const SELECTION_THROTTLE_MS = 80; // the real editor binding publishes the cursor at most this often
const CHARS = 'abcdefghijklmnopqrstuvwxyz abcdefghijklmnopqrstuvwxyz 0123456789=()[]:,.\n';

export interface Snapshot {
    id: string;
    room: string;
    index: number;
    counters: Counters;
    online: boolean;
    textHash: string;
    textLen: number;
    sentKeys: string[];
    connectMs: number;
    resyncMs: number[];
    fatal: string | null;
    text?: string;
    markerKeys?: string[];
}

export class VUser {
    readonly doc = new Y.Doc();
    readonly counters: Counters = {
        insertedChars: 0, deletedChars: 0, plainKeys: 0, markersSent: 0, markersSentOffline: 0, markersSeen: 0,
        drops: 0, closes: 0, refusals: 0, errors: 0, reconnects: 0, rebinds: 0,
    };
    readonly latenciesMs: number[] = [];
    /** When each latency sample was taken (epoch ms), same order: lets the analysis see latency climbing during a step */
    readonly latencyAtMs: number[] = [];
    readonly sentKeys: string[] = [];
    readonly resyncMs: number[] = [];
    /** How often the server closed this client's connection, by WebSocket close code (1013 = server busy, try again shortly) */
    readonly closeCodes: Record<string, number> = {};
    connectMs = 0;
    fatal: string | null = null;

    private provider!: WebsocketProvider;
    private ytext: Y.Text | null = null;
    private filesMap: Y.Map<Y.Text> | null = null;
    private filePath = '';
    private noDeletes = false;
    private readonly rng: Rng;
    private readonly seen = new Set<string>();
    private onlineSinceUs = Infinity;
    private connectingAt = 0;
    private everConnected = false;
    private cursor: Y.RelativePosition | null = null;
    private typing = false;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private inBurst = false;
    private phaseEnd = 0;
    private cps = 5;
    private seq = 0;
    private sinceMarker = 0;
    private lastPlain = false;
    private lastPublish = 0;
    private publishTimer: ReturnType<typeof setTimeout> | null = null;
    private readonly uid: string;
    readonly spec: UserSpec;
    private readonly model: Model;
    private readonly urls: { apiUrl: string; wsUrl: string };

    // (no parameter properties: Node strips types from this file and does not support them)
    constructor(spec: UserSpec, model: Model, urls: { apiUrl: string; wsUrl: string }) {
        this.spec = spec;
        this.model = model;
        this.urls = urls;
        this.rng = makeRng(spec.seed);
        this.uid = 'u' + spec.global.toString(36);
    }

    /** The file's current text in this client's copy of the document */
    text(): string {
        return this.ytext ? this.ytext.toString() : '';
    }

    /** Connected and synced right now */
    get online(): boolean {
        return !!this.provider && this.provider.wsconnected && this.provider.synced;
    }

    async connect(timeoutMs = 60_000): Promise<void> {
        const started = performance.now();
        this.provider = new WebsocketProvider(this.urls.wsUrl, this.spec.room, this.doc, {
            params: { token: this.spec.token },
            WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
            disableBc: true, // as the app does
        });
        if (process.env.LOAD_PRESENCE_ECHO !== '1') stopPresenceEcho(this.provider); // as the app does (=1: the old behaviour)
        this.provider.on('status', ({ status }: { status: string }) => {
            if (status === 'connecting') this.connectingAt = performance.now();
            if (status === 'connected') {
                if (this.everConnected) this.counters.reconnects++;
                this.everConnected = true;
                this.onlineSinceUs = nowUs();
            }
        });
        this.provider.on('sync', (synced: boolean) => {
            if (synced && this.connectingAt && this.connectMs > 0) this.resyncMs.push(performance.now() - this.connectingAt);
        });
        this.provider.on('connection-close', (event: CloseEvent | null) => {
            this.counters.closes++;
            const code = String(event?.code ?? 0);
            this.closeCodes[code] = (this.closeCodes[code] ?? 0) + 1;
            // The app's client stops retrying when the server refuses with 4xxx (useCollabWorkspace.ts)
            if (event && event.code >= 4000 && event.code < 5000) {
                this.counters.refusals++;
                this.fatal = `refused with ${event.code} ${event.reason}`;
                this.provider.disconnect();
            }
        });
        this.provider.on('connection-error', () => {
            this.counters.errors++;
        });
        this.provider.awareness.setLocalStateField('user', { name: this.spec.username, id: this.spec.id, color: '#3b82f6' });

        await this.waitFor(() => this.provider.synced, timeoutMs, 'the document to sync');

        // The server puts a file into the shared document when someone opens it, once the live document exists
        const deadline = performance.now() + timeoutMs;
        let path = '';
        for (;;) {
            const r = await http(this.urls, this.spec.token, 'POST', `/git/open/${this.spec.room}/${this.model.file}`);
            if (r.status === 200) {
                path = r.json.path;
                break;
            }
            if (r.status !== 409 || performance.now() > deadline) throw new Error(`open ${this.model.file}: ${r.status} ${r.json?.error ?? ''}`);
            await sleep(300);
        }
        const files = this.doc.getMap<Y.Text>('files');
        await this.waitFor(() => files.has(path), timeoutMs, 'the file to appear in the document');
        this.filesMap = files;
        this.filePath = path;
        this.ytext = files.get(path)!;
        this.ytext.observe(this.onTextEvent);
        // The app follows the file's entry: if the server puts a new shared text there, the editor binds to it
        files.observe(this.onFilesChange);
        this.connectMs = performance.now() - started;
    }

    private waitFor(test: () => boolean, timeoutMs: number, what: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const started = performance.now();
            const check = () => {
                if (this.fatal) return reject(new Error(this.fatal));
                if (test()) return resolve();
                if (performance.now() - started > timeoutMs) return reject(new Error(`timed out waiting for ${what}`));
                setTimeout(check, 25);
            };
            check();
        });
    }

    private onFilesChange = () => {
        const current = this.filesMap?.get(this.filePath);
        if (current && current !== this.ytext) this.rebind(current);
    };

    private rebind(next: Y.Text) {
        this.ytext?.unobserve(this.onTextEvent);
        this.ytext = next;
        next.observe(this.onTextEvent);
        this.counters.rebinds++;
        // Our region is gone with the old text: carry on at the end, and never backspace over other people's text
        this.noDeletes = true;
        this.lastPlain = false;
        if (this.typing) this.cursor = Y.createRelativePositionFromTypeIndex(next, next.length);
    }

    // ---- receiving ----

    private onTextEvent = (event: Y.YTextEvent, tr: Y.Transaction) => {
        if (tr.local) return;
        for (const op of event.delta) {
            if (typeof op.insert === 'string' && op.insert.includes('@@')) this.scan(op.insert);
        }
    };

    private scan(inserted: string) {
        for (const m of inserted.matchAll(MARKER)) {
            const key = `${m[1]}~${m[2]}`;
            if (this.seen.has(key)) continue;
            this.seen.add(key);
            this.counters.markersSeen++;
            if (m[4] === 'o') continue;
            const sentUs = parseInt(m[3], 36);
            if (sentUs < this.onlineSinceUs) continue; // came with the state transfer, not as a live edit
            const receivedUs = nowUs();
            this.latenciesMs.push((receivedUs - sentUs) / 1000);
            this.latencyAtMs.push(receivedUs / 1000);
        }
    }

    // ---- typing ----

    startTyping() {
        if (this.typing || !this.ytext) return;
        this.typing = true;
        this.enterRegion();
        this.phaseEnd = 0;
        this.inBurst = false;
        this.timer = setTimeout(this.tick, this.rng.between(0, 1500));
    }

    stopTyping() {
        this.typing = false;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }

    /**
     * Solo people each type in a region of their own, in front of a line of the original file that nobody else
     * uses; "shared" ones all type at one spot (in front of line SHARED_LINE), which is real concurrent editing.
     * The two kinds never meet, so a solo person's backspace can only ever remove their own character.
     */
    private enterRegion() {
        const yt = this.ytext!;
        const text = yt.toString();
        const lineStart = (n: number) => Math.max(0, text.indexOf(fillerLine(n)));
        if (this.spec.shared) {
            this.cursor = Y.createRelativePositionFromTypeIndex(yt, lineStart(SHARED_LINE));
            return;
        }
        const at = lineStart(FIRST_HOME_LINE + (this.spec.index % HOME_LINES));
        const header = `# ${this.spec.username}\n`;
        yt.insert(at, header);
        this.counters.insertedChars += header.length;
        this.cursor = Y.createRelativePositionFromTypeIndex(yt, at + header.length);
    }

    private tick = () => {
        if (!this.typing) return;
        const now = performance.now();
        if (now >= this.phaseEnd) {
            this.inBurst = !this.inBurst;
            const [lo, hi] = this.inBurst ? this.model.burstMs : this.model.pauseMs;
            this.phaseEnd = now + this.rng.between(lo, hi);
            this.cps = this.rng.between(this.model.cpsMin, this.model.cpsMax);
        }
        if (this.inBurst) this.keystroke();
        const delay = this.inBurst ? (1000 / this.cps) * this.rng.between(0.7, 1.3) : Math.min(100, Math.max(1, this.phaseEnd - now));
        this.timer = setTimeout(this.tick, Math.max(1, delay));
    };

    private keystroke() {
        const yt = this.ytext!;
        const abs = this.cursor ? Y.createAbsolutePositionFromRelativePosition(this.cursor, this.doc) : null;
        let idx = abs && abs.type === yt ? abs.index : yt.length;
        const m = this.model;

        if (!this.spec.shared && !this.noDeletes && this.lastPlain && idx > 0 && this.rng.chance(m.deleteChance)) {
            // Backspace over the character just typed (own regions only, so a delete never takes another person's text)
            yt.delete(idx - 1, 1);
            this.counters.deletedChars++;
            idx -= 1;
            this.lastPlain = false;
        } else if (this.sinceMarker >= m.markerEvery) {
            const flag = this.online ? 'n' : 'o';
            const key = `${this.uid}~${++this.seq}`;
            const sentAt = nowUs().toString(36);
            const marker = `@@${key}~${sentAt}~${flag}@@`;
            this.sentKeys.push(key);
            this.counters.markersSent++;
            if (flag === 'o') this.counters.markersSentOffline++;
            yt.insert(idx, marker);
            this.counters.insertedChars += marker.length;
            idx += marker.length;
            this.sinceMarker = 0;
            this.lastPlain = false;
        } else {
            const ch = CHARS[Math.floor(this.rng.next() * CHARS.length)];
            yt.insert(idx, ch);
            this.counters.insertedChars += 1;
            this.counters.plainKeys++;
            idx += 1;
            this.sinceMarker++;
            this.lastPlain = true;
        }
        this.cursor = Y.createRelativePositionFromTypeIndex(yt, idx);
        this.publishSelection();
    }

    private publishSelection = () => {
        const wait = SELECTION_THROTTLE_MS - (performance.now() - this.lastPublish);
        if (wait > 0) {
            if (!this.publishTimer) {
                this.publishTimer = setTimeout(() => {
                    this.publishTimer = null;
                    this.publishSelection();
                }, wait);
            }
            return;
        }
        if (!this.cursor) return;
        this.lastPublish = performance.now();
        this.provider.awareness.setLocalStateField('selection', { anchor: this.cursor, head: this.cursor });
    };

    // ---- connection control ----

    /** Cuts the connection abruptly (no close handshake), stays offline while typing goes on, then reconnects */
    async dropAndReturn(offlineMs: number, resyncTimeoutMs = 90_000): Promise<void> {
        this.counters.drops++;
        this.provider.shouldConnect = false;
        (this.provider.ws as unknown as { terminate?: () => void } | null)?.terminate?.();
        await sleep(offlineMs);
        this.provider.connect();
        await this.waitFor(() => this.provider.synced, resyncTimeoutMs, 'the document to sync after a reconnect');
    }

    /** Negative control for the integrity check: cut the connection for good while typing goes on, so these edits can never arrive */
    sabotage(): void {
        this.counters.drops++;
        this.provider.shouldConnect = false;
        (this.provider.ws as unknown as { terminate?: () => void } | null)?.terminate?.();
        this.fatal = 'cut off on purpose (negative control)';
    }

    snapshot(withText: boolean): Snapshot {
        const text = this.ytext ? this.ytext.toString() : '';
        const snap: Snapshot = {
            id: this.spec.id,
            room: this.spec.room,
            index: this.spec.index,
            counters: { ...this.counters },
            online: this.online,
            textHash: sha1(text),
            textLen: text.length,
            sentKeys: this.sentKeys,
            connectMs: this.connectMs,
            resyncMs: this.resyncMs,
            fatal: this.fatal,
        };
        if (withText) {
            snap.text = text;
            snap.markerKeys = [...text.matchAll(MARKER)].map(m => `${m[1]}~${m[2]}`);
        }
        return snap;
    }

    close() {
        this.stopTyping();
        if (this.publishTimer) clearTimeout(this.publishTimer);
        try {
            this.provider?.destroy();
        } catch {
            /* already gone */
        }
        this.doc.destroy();
    }
}
