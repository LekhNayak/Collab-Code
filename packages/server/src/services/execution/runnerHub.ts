// Runner agents (packages/runner, Go) connect here and run code for this server. They dial out to us, so a
// runner works from any machine with internet access: a lab PC, your laptop, a VM, behind NAT, no tunnel.
//
//  - A runner proves itself with a token; the server keeps only hashes (RUNNER_TOKENS)
//  - Each job goes to the least busy runner that has the language; when all are full, jobs wait in line,
//    interactive runs first
//  - A job has a lease: a runner that stops answering, or drops its connection, fails its jobs, so the
//    caller can try again (the judge does, with backoff)
//  - Heartbeats: a runner that misses two pings is cut off
//
// Protocol: packages/runner/internal/agent/protocol.go; docs/runner.md.

import crypto from 'crypto';
import { EventEmitter } from 'events';
import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import type { BatchRecord } from './batch';

export const RUNNER_PATH = '/_/runners';
const PROTOCOL_VERSION = 1;
const HELLO_TIMEOUT_MS = 10_000;
const PING_EVERY_MS = 20_000;
const MAX_QUEUED = Number(process.env.RUNNER_MAX_QUEUED) || 200;
// On top of the job's own time: compiling, starting up, the network
const LEASE_SLACK_MS = 90_000;

export interface RunnerLimits {
    cpuMs: number;
    wallMs: number;
    memoryMb?: number | null;
    outputBytes?: number;
}

export interface RunnerJobSpec {
    kind: 'run' | 'batch';
    language: string;
    code: string;
    files?: Array<{ file: string; code: string }>;
    stdin?: string;
    inputs?: string[];
    limits: RunnerLimits;
    stopAfterTle?: boolean;
    stream?: boolean;      // send output as it arrives
    interactive?: boolean; // stdin keeps coming (write/end)
    priority?: number;     // lower goes first: 0 = someone waiting at a terminal, 1 = judging
    queueTimeoutMs?: number; // give up waiting for a free runner after this long
}

export interface RunnerJobHandlers {
    onCompiled?: (ok: boolean, output: string) => void;
    onOutput?: (stream: 'stdout' | 'stderr', data: string) => void;
    onTest?: (record: BatchRecord) => void;
    onStart?: (runner: string) => void;
}

export interface RunnerJobResult {
    runner: string;
    compile?: { ok: boolean; output: string };
    records: BatchRecord[]; // batch: one per test that ran
    exit?: BatchRecord;     // run
    error?: string;         // the job failed on the runner side (not the program's fault)
    lost?: boolean;         // the runner disconnected or stopped answering: worth trying again
}

// No runner can take this job. offline: no runner is connected; language: none of them has it; busy: the
// line is full, or the wait for a free runner ran out
export class RunnerUnavailableError extends Error {
    constructor(message: string, readonly reason: 'offline' | 'language' | 'busy') {
        super(message);
        this.name = 'RunnerUnavailableError';
    }
}

interface LanguageInfo { language: string; version: string; aliases?: string[] }

interface Runner {
    id: string;
    ws: WebSocket;
    name: string;
    capacity: number;
    sandbox: string;
    languages: LanguageInfo[];
    names: Set<string>; // languages and aliases, lower case
    active: Map<string, Job>;
    alive: boolean;
    connectedAt: number;
}

interface Job {
    id: string;
    spec: RunnerJobSpec;
    handlers: RunnerJobHandlers;
    runner?: Runner;
    queuedAt: number;
    queueTimer?: NodeJS.Timeout;
    leaseTimer?: NodeJS.Timeout;
    result: RunnerJobResult;
    settle: (result: RunnerJobResult | Error) => void;
    settled: boolean;
    pendingStdin: Array<{ t: 'stdin'; data: string } | { t: 'eof' }>;
}

export interface RunnerJobHandle {
    result: Promise<RunnerJobResult>;
    write(data: string): void;
    end(): void;
    cancel(): void;
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest();

// RUNNER_TOKENS: hashes made by `runner token` ("sha256:<hex>"), or plain tokens, separated by commas or spaces
export function parseTokenHashes(raw: string | undefined): Buffer[] {
    return (raw ?? '')
        .split(/[\s,]+/)
        .map(t => t.trim())
        .filter(Boolean)
        .map(t => (/^sha256:[0-9a-f]{64}$/i.test(t) ? Buffer.from(t.slice(7), 'hex') : sha256(t)));
}

export class RunnerHub extends EventEmitter {
    private runners = new Map<string, Runner>();
    private queue: Job[] = [];
    private nextId = 1;
    private wss = new WebSocketServer({
        noServer: true,
        maxPayload: 64 * 1024 * 1024,
        perMessageDeflate: { threshold: 4096, serverNoContextTakeover: true, clientNoContextTakeover: true },
    });
    private pinger: NodeJS.Timeout | null = null;

    constructor(private tokenHashes: Buffer[] = parseTokenHashes(process.env.RUNNER_TOKENS)) {
        super();
    }

    get enabled() {
        return this.tokenHashes.length > 0;
    }

    private tokenOk(header: string | undefined): boolean {
        const token = header?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
        if (!token) return false;
        const hash = sha256(token);
        let ok = false;
        for (const known of this.tokenHashes) ok = crypto.timingSafeEqual(hash, known) || ok; // look at every one
        return ok;
    }

    // Called for upgrades on RUNNER_PATH. Refusals are plain HTTP answers: a runner reads the status and,
    // for 401, waits before trying again.
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
        const refuse = (status: number, text: string) => {
            socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
            socket.destroy();
        };
        if (!this.enabled) return refuse(404, 'Not Found');
        if (!this.tokenOk(req.headers.authorization)) return refuse(401, 'Unauthorized');
        this.wss.handleUpgrade(req, socket, head, ws => this.attach(ws));
    }

    private attach(ws: WebSocket) {
        const helloTimer = setTimeout(() => ws.close(4400, 'No hello'), HELLO_TIMEOUT_MS);
        let runner: Runner | null = null;

        ws.on('message', (raw: RawData) => {
            let message: any;
            try {
                message = JSON.parse(raw.toString());
            } catch {
                return;
            }
            if (!runner) {
                if (message?.t !== 'hello') return;
                clearTimeout(helloTimer);
                if (message.protocol !== PROTOCOL_VERSION) {
                    ws.close(4426, `This server speaks runner protocol ${PROTOCOL_VERSION}`);
                    return;
                }
                const languages: LanguageInfo[] = Array.isArray(message.languages) ? message.languages : [];
                runner = {
                    id: `r${this.nextId++}`,
                    ws,
                    name: String(message.name || 'runner').slice(0, 80),
                    capacity: Math.max(1, Math.min(64, Number(message.capacity) || 1)),
                    sandbox: String(message.sandbox || 'unknown'),
                    languages,
                    names: new Set(languages.flatMap(l => [l.language, ...(l.aliases ?? [])].map(n => String(n).toLowerCase()))),
                    active: new Map(),
                    alive: true,
                    connectedAt: Date.now(),
                };
                this.runners.set(runner.id, runner);
                console.log(`[Runners] ${runner.name} connected: ${runner.capacity} at a time, sandbox ${runner.sandbox}, ${languages.map(l => `${l.language} ${l.version}`).join(', ')}`);
                this.ensurePinger();
                this.emit('change');
                this.dispatch();
                return;
            }
            this.onMessage(runner, message);
        });
        ws.on('pong', () => {
            if (runner) runner.alive = true;
        });
        ws.on('close', () => {
            clearTimeout(helloTimer);
            if (runner) this.detach(runner);
        });
        ws.on('error', () => ws.terminate());
    }

    private detach(runner: Runner) {
        if (!this.runners.delete(runner.id)) return;
        console.log(`[Runners] ${runner.name} disconnected${runner.active.size ? `, failing ${runner.active.size} job(s)` : ''}`);
        for (const job of runner.active.values()) {
            job.result.lost = true;
            job.result.error = `The runner ${runner.name} disconnected`;
            this.finish(job);
        }
        runner.active.clear();
        // Jobs waiting for a language no runner has any more can't run
        for (const job of [...this.queue]) {
            if (!this.supports(job.spec.language)) this.fail(job, new RunnerUnavailableError(`No runner has ${job.spec.language} any more`, this.runners.size === 0 ? 'offline' : 'language'));
        }
        this.emit('change');
        this.dispatch();
    }

    private ensurePinger() {
        if (this.pinger) return;
        this.pinger = setInterval(() => {
            for (const runner of this.runners.values()) {
                if (!runner.alive) {
                    runner.ws.terminate(); // 'close' fails its jobs
                    continue;
                }
                runner.alive = false;
                runner.ws.ping();
            }
            if (this.runners.size === 0 && this.pinger) {
                clearInterval(this.pinger);
                this.pinger = null;
            }
        }, PING_EVERY_MS);
        this.pinger.unref();
    }

    private onMessage(runner: Runner, message: any) {
        const job = runner.active.get(String(message?.job));
        if (!job) return;
        if (job.settled) {
            // A cancelled job: its slot is free once the runner says so
            if (message.t === 'done') {
                runner.active.delete(job.id);
                this.dispatch();
            }
            return;
        }
        switch (message.t) {
            case 'compiled':
                job.result.compile = { ok: !!message.ok, output: String(message.output ?? '') };
                job.handlers.onCompiled?.(job.result.compile.ok, job.result.compile.output);
                break;
            case 'out':
                job.handlers.onOutput?.(message.stream === 'stderr' ? 'stderr' : 'stdout', String(message.data ?? ''));
                break;
            case 'test':
                if (message.record) {
                    job.result.records.push(message.record);
                    job.handlers.onTest?.(message.record);
                }
                break;
            case 'done':
                runner.active.delete(job.id);
                if (message.busy) {
                    // The runner was fuller than we knew: put the job back at the front of the line
                    clearTimeout(job.leaseTimer);
                    job.runner = undefined;
                    this.queue.unshift(job);
                } else {
                    if (message.exit) job.result.exit = message.exit;
                    if (message.error) job.result.error = String(message.error);
                    this.finish(job);
                }
                this.dispatch();
                break;
        }
    }

    // ── Jobs ──

    supports(language: string) {
        const name = language.toLowerCase();
        for (const runner of this.runners.values()) if (runner.names.has(name)) return true;
        return false;
    }

    get connected() {
        return this.runners.size;
    }

    capacity() {
        let total = 0;
        for (const runner of this.runners.values()) total += runner.capacity;
        return total;
    }

    status() {
        return {
            enabled: this.enabled,
            queued: this.queue.length,
            runners: [...this.runners.values()].map(r => ({
                name: r.name,
                capacity: r.capacity,
                busy: r.active.size,
                sandbox: r.sandbox,
                languages: r.languages.map(l => ({ language: l.language, version: l.version })),
                connectedAt: new Date(r.connectedAt).toISOString(),
            })),
        };
    }

    submit(spec: RunnerJobSpec, handlers: RunnerJobHandlers = {}, signal?: AbortSignal): RunnerJobHandle {
        let settle!: Job['settle'];
        const result = new Promise<RunnerJobResult>((resolve, reject) => {
            settle = r => (r instanceof Error ? reject(r) : resolve(r));
        });
        const job: Job = {
            id: `j${this.nextId++}`,
            spec,
            handlers,
            queuedAt: Date.now(),
            result: { runner: '', records: [] },
            settle,
            settled: false,
            pendingStdin: [],
        };
        const handle: RunnerJobHandle = {
            result,
            write: data => this.stdin(job, { t: 'stdin', data }),
            end: () => this.stdin(job, { t: 'eof' }),
            cancel: () => this.cancel(job),
        };

        if (!this.supports(spec.language)) {
            this.fail(job, new RunnerUnavailableError(`No runner has ${spec.language}`, this.runners.size === 0 ? 'offline' : 'language'));
            return handle;
        }
        if (this.queue.length >= MAX_QUEUED) {
            this.fail(job, new RunnerUnavailableError('Every runner is busy and the line is full', 'busy'));
            return handle;
        }
        if (signal) {
            if (signal.aborted) {
                this.fail(job, Object.assign(new Error('The run was cancelled'), { name: 'AbortError' }));
                return handle;
            }
            signal.addEventListener('abort', () => this.cancel(job), { once: true });
        }
        if (spec.queueTimeoutMs) {
            job.queueTimer = setTimeout(() => {
                if (!job.runner && !job.settled) this.fail(job, new RunnerUnavailableError('Every runner is busy', 'busy'));
            }, spec.queueTimeoutMs);
        }
        // In line by priority, then arrival
        const priority = spec.priority ?? 0;
        const at = this.queue.findIndex(j => (j.spec.priority ?? 0) > priority);
        if (at === -1) this.queue.push(job);
        else this.queue.splice(at, 0, job);
        this.dispatch();
        return handle;
    }

    private dispatch() {
        for (let i = 0; i < this.queue.length;) {
            const job = this.queue[i];
            const runner = this.pick(job.spec.language);
            if (!runner) {
                i++;
                continue;
            }
            this.queue.splice(i, 1);
            this.start(job, runner);
        }
    }

    // The least busy runner with the language and a free slot
    private pick(language: string): Runner | null {
        const name = language.toLowerCase();
        let best: Runner | null = null;
        for (const runner of this.runners.values()) {
            if (!runner.names.has(name) || runner.active.size >= runner.capacity) continue;
            if (!best || runner.active.size / runner.capacity < best.active.size / best.capacity) best = runner;
        }
        return best;
    }

    private start(job: Job, runner: Runner) {
        clearTimeout(job.queueTimer);
        job.runner = runner;
        job.result.runner = runner.name;
        runner.active.set(job.id, job);
        const { spec } = job;
        const tests = spec.kind === 'batch' ? Math.max(1, spec.inputs?.length ?? 1) : 1;
        job.leaseTimer = setTimeout(() => {
            if (job.settled) return;
            this.send(runner, { t: 'cancel', job: job.id });
            runner.active.delete(job.id);
            job.result.lost = true;
            job.result.error = `The runner ${runner.name} didn't finish in time`;
            this.finish(job);
            this.dispatch();
        }, tests * spec.limits.wallMs + LEASE_SLACK_MS);
        job.leaseTimer.unref?.();
        this.send(runner, {
            t: 'job',
            job: job.id,
            kind: spec.kind,
            language: spec.language,
            code: spec.code,
            files: spec.files ?? [],
            stdin: spec.stdin ?? '',
            inputs: spec.inputs ?? [],
            limits: { cpuMs: spec.limits.cpuMs, wallMs: spec.limits.wallMs, memoryMb: spec.limits.memoryMb ?? 0, outputBytes: spec.limits.outputBytes ?? 0 },
            stopAfterTle: !!spec.stopAfterTle,
            stream: !!spec.stream,
            interactive: !!spec.interactive,
        });
        for (const message of job.pendingStdin) this.send(runner, { ...message, job: job.id });
        job.pendingStdin = [];
        job.handlers.onStart?.(runner.name);
    }

    private send(runner: Runner, message: object) {
        if (runner.ws.readyState === runner.ws.OPEN) runner.ws.send(JSON.stringify(message));
    }

    private stdin(job: Job, message: { t: 'stdin'; data: string } | { t: 'eof' }) {
        if (job.settled || !job.spec.interactive) return;
        if (job.runner) this.send(job.runner, { ...message, job: job.id });
        else job.pendingStdin.push(message);
    }

    private cancel(job: Job) {
        if (job.settled) return;
        const runner = job.runner;
        if (runner) {
            this.send(runner, { t: 'cancel', job: job.id });
            // Its "done" frees the slot; don't wait for it to tell the caller. A runner that never answers loses
            // the slot only for a while.
            job.result.error = 'cancelled';
            this.finish(job, false);
            setTimeout(() => {
                if (runner.active.get(job.id) === job) {
                    runner.active.delete(job.id);
                    this.dispatch();
                }
            }, 15_000).unref();
            return;
        }
        this.fail(job, Object.assign(new Error('The run was cancelled'), { name: 'AbortError' }));
    }

    private finish(job: Job, release = true) {
        if (job.settled) return;
        job.settled = true;
        clearTimeout(job.queueTimer);
        clearTimeout(job.leaseTimer);
        if (release && job.runner) job.runner.active.delete(job.id);
        job.settle(job.result);
    }

    private fail(job: Job, error: Error) {
        if (job.settled) return;
        job.settled = true;
        clearTimeout(job.queueTimer);
        clearTimeout(job.leaseTimer);
        const at = this.queue.indexOf(job);
        if (at !== -1) this.queue.splice(at, 1);
        job.settle(error);
    }

    // Tests and shutdown
    closeAll() {
        for (const runner of this.runners.values()) runner.ws.terminate();
        if (this.pinger) clearInterval(this.pinger);
        this.pinger = null;
    }
}

export const runnerHub = new RunnerHub();
