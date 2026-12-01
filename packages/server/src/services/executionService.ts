// Execution backends:
//  - Piston (self-hosted) when PISTON_URL is set, e.g. the docker-compose instance at http://localhost:2000/api/v2,
//    or one exposed through a tunnel such as ngrok. Installed runtimes are discovered from /runtimes, so any
//    Piston with the usual language packages works without matching versions here.
//  - Wandbox (https://wandbox.org, free, no key) otherwise. The public emkc.org Piston API is whitelist-only.
import { metrics } from '../metrics';
import {
    batchCompilerOptions, batchFiles, batchHarness, batchLanguageOf, parseBatchOutput, SIGXCPU, SIGXFSZ, type BatchRecord,
} from './execution/batch';

const PISTON_URL = process.env.PISTON_URL?.replace(/\/$/, '');
const WANDBOX_URL = (process.env.WANDBOX_URL || 'https://wandbox.org/api').replace(/\/$/, '');
const EXECUTION_TIMEOUT_MS = 30_000;
console.log(`[Execution] Backend: ${PISTON_URL ? `Piston (${PISTON_URL})` : `Wandbox (${WANDBOX_URL})`}`);

// Interactive runs: what a user may send, and how much output comes back
export const MAX_CODE_CHARS = 256 * 1024;
export const MAX_STDIN_CHARS = 1024 * 1024;
const MAX_INTERACTIVE_OUTPUT = 1024 * 1024;

interface LangConfig {
    // Piston language name, and the version to ask for when the host's runtime list can't be read
    piston: { language: string; version: string };
    // Wandbox language name as listed in /list.json, plus a fallback compiler if the list can't be fetched,
    // and roughly how long Wandbox takes to compile it (judging can't separate compile time from run time there)
    wandbox: { language: string; fallback: string; compileMs: number };
}

const PYTHON: LangConfig     = { piston: { language: 'python', version: '3.10.0' },      wandbox: { language: 'Python', fallback: 'cpython-3.12.7', compileMs: 0 } };
const JAVASCRIPT: LangConfig = { piston: { language: 'javascript', version: '18.15.0' }, wandbox: { language: 'JavaScript', fallback: 'nodejs-20.17.0', compileMs: 0 } };
const TYPESCRIPT: LangConfig = { piston: { language: 'typescript', version: '5.0.3' },  wandbox: { language: 'TypeScript', fallback: 'typescript-5.6.2', compileMs: 8000 } };
const JAVA: LangConfig       = { piston: { language: 'java', version: '15.0.2' },       wandbox: { language: 'Java', fallback: 'openjdk-jdk-22+36', compileMs: 8000 } };
const C: LangConfig          = { piston: { language: 'c', version: '10.2.0' },          wandbox: { language: 'C', fallback: 'gcc-13.2.0-c', compileMs: 5000 } };
const CPP: LangConfig        = { piston: { language: 'c++', version: '10.2.0' },        wandbox: { language: 'C++', fallback: 'gcc-13.2.0', compileMs: 10000 } };
const GO: LangConfig         = { piston: { language: 'go', version: '1.16.2' },         wandbox: { language: 'Go', fallback: 'go-1.23.2', compileMs: 15000 } };
const RUST: LangConfig       = { piston: { language: 'rust', version: '1.68.2' },       wandbox: { language: 'Rust', fallback: 'rust-1.82.0', compileMs: 20000 } };
const BASH: LangConfig       = { piston: { language: 'bash', version: '5.2.0' },        wandbox: { language: 'Bash script', fallback: 'bash', compileMs: 0 } };

const LANG_MAP: Record<string, LangConfig> = {
    python: PYTHON, py: PYTHON,
    javascript: JAVASCRIPT, js: JAVASCRIPT, node: JAVASCRIPT,
    typescript: TYPESCRIPT, ts: TYPESCRIPT,
    java: JAVA,
    c: C,
    cpp: CPP, 'c++': CPP,
    go: GO,
    rust: RUST,
    bash: BASH, shell: BASH,
};

export interface ExecutionRequest {
    code: string;
    language: string;
    stdin?: string;
    args?: string[];
    signal?: AbortSignal; // e.g. the HTTP client went away: stop waiting for a Wandbox slot
    files?: Array<{ file: string; code: string }>; // more files next to the program (execution/companions.ts)
}

export interface ExecutionResult {
    jobId: string;
    status: 'queued' | 'running' | 'completed' | 'failed';
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    error?: string;
    executionTime?: number; // the run itself, not the wait for a free slot
}

const resultStore = new Map<string, ExecutionResult>();

// Thin wrapper so the /run (queued) route still works — runs directly, no Redis needed
export async function enqueueExecution(request: ExecutionRequest): Promise<string> {
    const jobId = `job-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    resultStore.set(jobId, { jobId, status: 'running' });
    const result = await executeDirectly(request);
    resultStore.set(jobId, { ...result, jobId });
    // Results are fetched once by the client; don't let the map grow forever
    setTimeout(() => resultStore.delete(jobId), 10 * 60_000).unref();
    return jobId;
}

export function getExecutionResult(jobId: string): ExecutionResult | undefined {
    return resultStore.get(jobId);
}

const capOutput = (text: string) =>
    text.length <= MAX_INTERACTIVE_OUTPUT
        ? text
        : `${text.slice(0, MAX_INTERACTIVE_OUTPUT)}\n… output truncated (${text.length - MAX_INTERACTIVE_OUTPUT} more characters)`;

// The reason an interactive run can't start, or null
export function validateExecution(request: Pick<ExecutionRequest, 'code' | 'language' | 'stdin'>): string | null {
    if (!LANG_MAP[String(request.language).toLowerCase()]) {
        return `Unsupported language: ${request.language}. Supported: ${Object.keys(LANG_MAP).join(', ')}`;
    }
    if (typeof request.code !== 'string' || request.code.length > MAX_CODE_CHARS) return `Code is too large to run (limit ${MAX_CODE_CHARS / 1024} KB)`;
    if (request.stdin != null && (typeof request.stdin !== 'string' || request.stdin.length > MAX_STDIN_CHARS)) {
        return `Input is too large (limit ${MAX_STDIN_CHARS / 1024 / 1024} MB)`;
    }
    return null;
}

export async function executeDirectly(request: ExecutionRequest): Promise<ExecutionResult> {
    const invalid = validateExecution(request);
    if (invalid) return { jobId: 'direct', status: 'failed', error: invalid };
    const langConfig = LANG_MAP[request.language.toLowerCase()];

    const started = { at: Date.now() };
    try {
        const result = PISTON_URL
            ? await runOnPiston(langConfig, request, started)
            : await runOnWandbox(langConfig, request, started);
        metrics.execution(`${PISTON_URL ? 'piston' : 'wandbox'}:interactive`);
        return {
            ...result,
            stdout: result.stdout !== undefined ? capOutput(result.stdout) : undefined,
            stderr: result.stderr !== undefined ? capOutput(result.stderr) : undefined,
            jobId: 'direct',
            executionTime: Date.now() - started.at,
        };
    } catch (error: any) {
        return {
            jobId: 'direct',
            status: 'failed',
            error: error instanceof GateFullError ? error.message
                : error.name === 'AbortError' ? 'Execution cancelled'
                : error.name === 'TimeoutError' ? 'Execution timed out'
                : error.message,
            executionTime: Date.now() - started.at,
        };
    }
}

type BackendResult = Omit<ExecutionResult, 'jobId' | 'executionTime'>;

// ─── Piston ─────────────────────────────────────────────────────────────────

// Extra request headers for the Piston host, e.g. a tunnel's bypass header or an auth header in front of it:
// PISTON_HEADERS='{"Authorization":"Bearer x"}' or PISTON_HEADERS='bypass-tunnel-reminder: 1; X-Key: y'
export function parseHeaderList(raw: string | undefined): Record<string, string> {
    if (!raw?.trim()) return {};
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
        }
    } catch {
        // not JSON: "Name: value; Other: value"
    }
    const headers: Record<string, string> = {};
    for (const part of raw.split(/[;\n]/)) {
        const colon = part.indexOf(':');
        if (colon <= 0) continue;
        const name = part.slice(0, colon).trim();
        if (name) headers[name] = part.slice(colon + 1).trim();
    }
    return headers;
}

// ngrok's free plan answers API calls with an HTML warning page unless this header is present; other hosts
// ignore it. Sent always, so a Piston behind ngrok works with nothing but PISTON_URL.
const PISTON_HEADERS: Record<string, string> = {
    'Content-Type': 'application/json',
    'ngrok-skip-browser-warning': '1',
    ...parseHeaderList(process.env.PISTON_HEADERS),
};
// Piston rejects compile limits above its own maximum (PISTON_COMPILE_TIMEOUT on the host, default 10s)
const PISTON_COMPILE_TIMEOUT_MS = Number(process.env.PISTON_COMPILE_TIMEOUT_MS) || 10_000;

interface PistonRuntime { language: string; version: string; aliases?: string[] }

const compareVersions = (a: string, b: string) => {
    const pa = a.split(/[.+-]/).map(n => parseInt(n, 10) || 0);
    const pb = b.split(/[.+-]/).map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const d = (pa[i] ?? 0) - (pb[i] ?? 0);
        if (d !== 0) return d;
    }
    return 0;
};

let pistonRuntimes: Promise<PistonRuntime[]> | null = null;

function getPistonRuntimes(): Promise<PistonRuntime[]> {
    if (!pistonRuntimes) {
        pistonRuntimes = fetch(`${PISTON_URL}/runtimes`, { headers: PISTON_HEADERS, signal: AbortSignal.timeout(10_000) })
            .then(async r => {
                if (!r.ok) throw new Error(`Piston runtimes error (${r.status})`);
                const list = await r.json();
                if (!Array.isArray(list)) throw new Error('Piston returned an unexpected runtime list');
                return list as PistonRuntime[];
            })
            .catch(err => {
                console.warn('[Execution] Could not load Piston runtimes, using pinned versions:', err.message);
                pistonRuntimes = null; // retry on the next request
                return [];
            });
    }
    return pistonRuntimes;
}

// The newest installed runtime for the language, or the pinned version if the host's list is unavailable
export function pickPistonRuntime(runtimes: PistonRuntime[], wanted: { language: string; version: string }) {
    const matches = runtimes.filter(r => r.language === wanted.language || r.aliases?.includes(wanted.language));
    if (!matches.length) return wanted;
    const best = matches.sort((a, b) => compareVersions(b.version, a.version))[0];
    return { language: best.language, version: best.version };
}

async function pistonExecute(langConfig: LangConfig, body: Record<string, unknown>, signal: AbortSignal) {
    const target = pickPistonRuntime(await getPistonRuntimes(), langConfig.piston);
    const response = await fetch(`${PISTON_URL}/execute`, {
        method: 'POST',
        headers: PISTON_HEADERS,
        signal,
        body: JSON.stringify({ language: target.language, version: target.version, ...body }),
    });
    // The host's packages changed since we read the list: read it again next time
    if (response.status === 400) pistonRuntimes = null;
    return response;
}

const withTimeout = (ms: number, signal?: AbortSignal) =>
    signal ? AbortSignal.any([AbortSignal.timeout(ms), signal]) : AbortSignal.timeout(ms);

async function runOnPiston(langConfig: LangConfig, request: ExecutionRequest, started: { at: number }): Promise<BackendResult> {
    started.at = Date.now();
    const response = await pistonExecute(langConfig, {
        files: [{ content: request.code }, ...(request.files ?? []).map(f => ({ name: f.file, content: f.code }))],
        stdin: request.stdin || '',
        args: request.args || [],
        run_timeout: PISTON_MAX_RUN_MS,
        compile_timeout: PISTON_COMPILE_TIMEOUT_MS,
    }, withTimeout(EXECUTION_TIMEOUT_MS, request.signal));

    if (!response.ok) {
        const text = (await response.text()).slice(0, 500);
        return { status: 'failed', error: `Piston API error (${response.status}): ${text}` };
    }

    const data = await response.json();
    return {
        status: 'completed',
        stdout: data.run?.stdout || '',
        stderr: data.run?.stderr || data.compile?.stderr || '',
        exitCode: data.run?.code ?? -1,
    };
}

// ─── Wandbox ────────────────────────────────────────────────────────────────

// The public Wandbox API accepts about 10 requests per minute per IP and answers 429 beyond that, and every
// user of this server shares one IP. Pace our own requests so they wait in line instead of failing.
// Lower priority numbers go first (interactive runs before judging), except that judging is guaranteed a
// share of each minute whenever it is waiting, so a busy room can't stall a contest's queue.
const WANDBOX_RATE_PER_MIN = Number(process.env.WANDBOX_RATE_PER_MIN) || 9;
const JUDGE_RESERVED_PER_MIN = Number(process.env.WANDBOX_JUDGE_RESERVED_PER_MIN) || 3;
// Interactive runs beyond this many waiting are refused instead of queuing for minutes
const MAX_INTERACTIVE_WAITING = Number(process.env.WANDBOX_MAX_WAITING) || 30;

export class GateFullError extends Error {
    constructor() {
        super('The code runner is busy right now. Try again in a minute.');
    }
}

const abortError = () => Object.assign(new Error('The run was cancelled'), { name: 'AbortError' });

interface Waiter {
    priority: number;
    resolve: () => void;
    reject: (err: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
}

export class RateGate {
    private sent: Array<{ at: number; priority: number }> = [];
    private waiting: Waiter[] = [];
    private timer: NodeJS.Timeout | null = null;

    constructor(
        private readonly perMinute: number,
        private readonly judgeReserved = 0,
        private readonly maxInteractiveWaiting = Infinity,
        private readonly now: () => number = Date.now,
    ) {}

    acquire(priority: number, signal?: AbortSignal): Promise<void> {
        if (signal?.aborted) return Promise.reject(abortError());
        if (priority === 0 && this.waiting.filter(w => w.priority === 0).length >= this.maxInteractiveWaiting) {
            return Promise.reject(new GateFullError());
        }
        return new Promise((resolve, reject) => {
            const waiter: Waiter = { priority, resolve, reject, signal };
            if (signal) {
                waiter.onAbort = () => {
                    const i = this.waiting.indexOf(waiter);
                    if (i >= 0) this.waiting.splice(i, 1);
                    reject(abortError());
                };
                signal.addEventListener('abort', waiter.onAbort, { once: true });
            }
            this.waiting.push(waiter);
            this.waiting.sort((a, b) => a.priority - b.priority); // stable: FIFO within a priority
            this.drain();
        });
    }

    // After a 429, treat the current minute as used up
    saturate() {
        const now = this.now();
        while (this.sent.length < this.perMinute) this.sent.push({ at: now, priority: -1 });
        this.drain();
    }

    get queued() {
        return this.waiting.length;
    }

    private next(): Waiter {
        const judgeSent = this.sent.filter(s => s.priority > 0).length;
        if (judgeSent < this.judgeReserved) {
            const i = this.waiting.findIndex(w => w.priority > 0);
            if (i >= 0) return this.waiting.splice(i, 1)[0];
        }
        return this.waiting.shift()!;
    }

    private drain() {
        const now = this.now();
        this.sent = this.sent.filter(s => now - s.at < 60_000);
        while (this.waiting.length > 0 && this.sent.length < this.perMinute) {
            const waiter = this.next();
            this.sent.push({ at: now, priority: waiter.priority });
            if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
            waiter.resolve();
        }
        if (this.waiting.length > 0 && !this.timer) {
            const wait = 60_000 - (now - Math.min(...this.sent.map(s => s.at))) + 50;
            this.timer = setTimeout(() => {
                this.timer = null;
                this.drain();
            }, wait);
            this.timer.unref?.();
        }
    }
}

const wandboxGate = new RateGate(WANDBOX_RATE_PER_MIN, JUDGE_RESERVED_PER_MIN, MAX_INTERACTIVE_WAITING);
export const executionBacklog = () => (PISTON_URL ? 0 : wandboxGate.queued);

// Wandbox renames compilers as versions change, so resolve the newest stable one per language from its list
let wandboxCompilers: Promise<Map<string, string>> | null = null;

function getWandboxCompilers(): Promise<Map<string, string>> {
    if (!wandboxCompilers) {
        wandboxCompilers = fetch(`${WANDBOX_URL}/list.json`, { signal: AbortSignal.timeout(10_000) })
            .then(r => {
                if (!r.ok) throw new Error(`Wandbox list error (${r.status})`);
                return r.json();
            })
            .then((list: { name: string; language: string }[]) => {
                const byLanguage = new Map<string, string>();
                for (const c of list) {
                    // Skip unreleased toolchains (e.g. gcc-head, cpython-head)
                    if (c.name.includes('head') || byLanguage.has(c.language)) continue;
                    byLanguage.set(c.language, c.name);
                }
                return byLanguage;
            })
            .catch(err => {
                console.warn('[Execution] Could not load Wandbox compiler list, using fallbacks:', err.message);
                wandboxCompilers = null; // retry on next request
                return new Map<string, string>();
            });
    }
    return wandboxCompilers;
}

// Wandbox saves Java source as prog.java, so a top-level `public class` fails to compile
const forWandbox = (langConfig: LangConfig, code: string) =>
    langConfig === JAVA ? code.replace(/(^|\n)(\s*)public\s+((?:final\s+|abstract\s+)*class\s)/, '$1$2$3') : code;

async function runOnWandbox(langConfig: LangConfig, request: ExecutionRequest, started: { at: number }): Promise<BackendResult> {
    const compilers = await getWandboxCompilers();
    const compiler = compilers.get(langConfig.wandbox.language) || langConfig.wandbox.fallback;
    const code = forWandbox(langConfig, request.code);

    await wandboxGate.acquire(0, request.signal);
    started.at = Date.now(); // time the run, not the wait for a free slot
    const response = await fetch(`${WANDBOX_URL}/compile.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: withTimeout(EXECUTION_TIMEOUT_MS, request.signal),
        body: JSON.stringify({
            compiler,
            code,
            stdin: request.stdin || '',
            'runtime-option-raw': (request.args || []).join('\n'),
            ...(request.files?.length ? { codes: request.files } : {}),
        }),
    });

    if (!response.ok) {
        if (response.status === 429) wandboxGate.saturate();
        const text = (await response.text()).slice(0, 500);
        return { status: 'failed', error: `Wandbox API error (${response.status}): ${text}` };
    }

    const data = await response.json();
    const exitCode = data.status !== undefined && data.status !== '' ? Number(data.status) : -1;
    return {
        status: 'completed',
        stdout: data.program_output || '',
        stderr: [data.compiler_error, data.program_error, data.signal && `Killed by ${data.signal}`].filter(Boolean).join(''),
        exitCode: Number.isNaN(exitCode) ? -1 : exitCode,
    };
}

// ─── Judging (contests) ─────────────────────────────────────────────────────
// runForJudge classifies a single test run. Unlike executeDirectly it separates compile errors from
// runtime errors and applies the problem's time limit.
//  - Piston enforces real CPU/wall time and memory limits (capped by the Piston host's own limits).
//  - Wandbox can't take limits, so a run is cut off at timeLimit + the language's compile allowance +
//    WANDBOX_OVERHEAD_MS (network and startup) and reported as an approximate TLE.

export const judgeBackend: 'piston' | 'wandbox' = PISTON_URL ? 'piston' : 'wandbox';
// Piston rejects limits above its configured maximum (PISTON_RUN_TIMEOUT on the Piston host, default 3s)
export const PISTON_MAX_RUN_MS = Number(process.env.PISTON_MAX_RUN_MS) || 3000;
const WANDBOX_OVERHEAD_MS = Number(process.env.WANDBOX_OVERHEAD_MS) || 4000;
// Program output larger than this is treated as "output limit exceeded"
const MAX_JUDGE_OUTPUT = 4 * 1024 * 1024;

export type JudgeKind = 'ok' | 'ce' | 're' | 'tle' | 'mle' | 'ole' | 'ie';

export interface JudgeRequest {
    code: string;
    language: string;
    stdin: string;
    timeLimitMs: number;
    memoryLimitMb?: number | null;
    priority?: number;    // Wandbox queue order: 0 = interactive run (default), 1 = judging
    signal?: AbortSignal; // the judge lost its claim, or the HTTP client went away
}

export interface JudgeRun {
    kind: JudgeKind;
    stdout: string;
    stderr: string;
    compileOutput?: string;
    exitCode?: number;
    signal?: string;
    timeMs: number;
    timeExact: boolean;   // false on Wandbox: wall-clock including network and compilation
    retryable?: boolean;  // 'ie' caused by the backend being unavailable (5xx, 429, network)
    message?: string;     // 'ie' details
}

export const isSupportedLanguage = (language: string) => !!LANG_MAP[language.toLowerCase()];

export async function runForJudge(request: JudgeRequest): Promise<JudgeRun> {
    const langConfig = LANG_MAP[request.language.toLowerCase()];
    const startTime = Date.now();
    if (!langConfig) {
        return { kind: 'ie', stdout: '', stderr: '', timeMs: 0, timeExact: false, message: `Unsupported language: ${request.language}` };
    }
    try {
        const run = PISTON_URL
            ? await judgeOnPiston(langConfig, request, startTime)
            : await judgeOnWandbox(langConfig, request);
        metrics.execution(`${judgeBackend}:${(request.priority ?? 0) > 0 ? 'judge' : 'samples'}`);
        return run;
    } catch (error: any) {
        if (error instanceof GateFullError) {
            return { kind: 'ie', stdout: '', stderr: '', timeMs: 0, timeExact: false, retryable: false, message: error.message };
        }
        if (request.signal?.aborted) {
            return { kind: 'ie', stdout: '', stderr: '', timeMs: Date.now() - startTime, timeExact: false, retryable: false, message: 'cancelled' };
        }
        // Network failure or our 30s safety timeout on Piston: the backend is unavailable, not the program's fault
        return { kind: 'ie', stdout: '', stderr: '', timeMs: Date.now() - startTime, timeExact: false, retryable: true, message: error.message };
    }
}

async function readJudgeResponse(response: Response, startTime: number): Promise<{ data?: any; failure?: JudgeRun }> {
    const timeMs = Date.now() - startTime;
    if (!response.ok) {
        const text = (await response.text()).slice(0, 500);
        const retryable = response.status >= 500 || response.status === 429;
        return { failure: { kind: 'ie', stdout: '', stderr: '', timeMs, timeExact: false, retryable, message: `Execution backend error (${response.status}): ${text}` } };
    }
    const text = await response.text();
    if (text.length > 2 * MAX_JUDGE_OUTPUT) {
        return { failure: { kind: 'ole', stdout: '', stderr: '', timeMs, timeExact: false } };
    }
    return { data: JSON.parse(text) };
}

async function judgeOnPiston(langConfig: LangConfig, request: JudgeRequest, startTime: number): Promise<JudgeRun> {
    const runMs = Math.min(request.timeLimitMs, PISTON_MAX_RUN_MS);
    const response = await pistonExecute(langConfig, {
        files: [{ content: request.code }],
        stdin: request.stdin,
        args: [],
        run_timeout: runMs,
        run_cpu_time: runMs,
        compile_timeout: PISTON_COMPILE_TIMEOUT_MS,
        compile_cpu_time: PISTON_COMPILE_TIMEOUT_MS,
        ...(request.memoryLimitMb ? { run_memory_limit: request.memoryLimitMb * 1024 * 1024 } : {}),
    }, withTimeout(EXECUTION_TIMEOUT_MS, request.signal));
    const { data, failure } = await readJudgeResponse(response, startTime);
    if (failure) return failure;

    const measured = Date.now() - startTime;
    // When compilation fails Piston skips the run stage and copies `compile` into `run`, so check compile first
    const compile = data.compile;
    if (compile && (compile.code !== 0 || compile.status || compile.signal)) {
        return { kind: 'ce', stdout: '', stderr: '', compileOutput: compile.stderr || compile.output || '', timeMs: measured, timeExact: false };
    }

    const run = data.run || {};
    const stdout: string = run.stdout || '';
    const stderr: string = run.stderr || '';
    const timeMs = run.cpu_time ?? run.wall_time ?? measured;
    const base = { stdout, stderr, exitCode: run.code ?? undefined, signal: run.signal ?? undefined, timeMs, timeExact: run.cpu_time != null };

    if (stdout.length > MAX_JUDGE_OUTPUT) return { ...base, kind: 'ole' };
    switch (run.status) {
        case 'TO': return { ...base, kind: 'tle' };
        case 'OL':
        case 'EL': return { ...base, kind: 'ole' };
        case 'XX': return { ...base, kind: 'ie', message: run.message || 'Internal error in the sandbox' };
    }
    if (run.signal === 'SIGKILL' && request.memoryLimitMb && run.memory != null && run.memory >= 0.95 * request.memoryLimitMb * 1024 * 1024) {
        return { ...base, kind: 'mle' };
    }
    // Older Piston images report no status: a SIGKILL near the time limit is a timeout
    if (!run.status && run.signal === 'SIGKILL' && measured >= 0.8 * runMs) return { ...base, kind: 'tle' };
    if (run.status === 'SG' || run.status === 'RE' || run.signal || (run.code ?? 0) !== 0) return { ...base, kind: 're' };
    return { ...base, kind: 'ok' };
}

async function judgeOnWandbox(langConfig: LangConfig, request: JudgeRequest): Promise<JudgeRun> {
    const compilers = await getWandboxCompilers();
    const compiler = compilers.get(langConfig.wandbox.language) || langConfig.wandbox.fallback;
    const code = forWandbox(langConfig, request.code);

    await wandboxGate.acquire(request.priority ?? 0, request.signal);
    // Time the run itself, not the wait for a free Wandbox slot
    const startTime = Date.now();
    let response: Response;
    try {
        response = await fetch(`${WANDBOX_URL}/compile.json`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: withTimeout(request.timeLimitMs + langConfig.wandbox.compileMs + WANDBOX_OVERHEAD_MS, request.signal),
            body: JSON.stringify({ compiler, code, stdin: request.stdin }),
        });
    } catch (error: any) {
        // Our own cut-off at the time limit (Wandbox can't enforce one)
        if (!request.signal?.aborted && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
            return { kind: 'tle', stdout: '', stderr: '', timeMs: Date.now() - startTime, timeExact: false };
        }
        throw error;
    }
    if (response.status === 429) wandboxGate.saturate();
    const { data, failure } = await readJudgeResponse(response, startTime);
    if (failure) return failure;

    const timeMs = Date.now() - startTime;
    const stdout: string = data.program_output || '';
    const stderr: string = data.program_error || '';
    const status = data.status !== undefined && data.status !== '' ? String(data.status) : '';
    const exitCode = status !== '' && !Number.isNaN(Number(status)) ? Number(status) : undefined;
    const signal: string | undefined = data.signal || undefined;
    // Wandbox always sends the program_* fields; they're empty when compilation failed
    const ran = !!(stdout || stderr);
    const base = { stdout, stderr, exitCode, signal, timeMs, timeExact: false };

    // Compiler warnings alone don't count: only a failed status with no program output
    if (status !== '0' && data.compiler_error && !ran && !signal) {
        return { ...base, kind: 'ce', compileOutput: data.compiler_error };
    }
    // Python reports syntax errors at run time; treat them as compile errors so judging stops early
    if (langConfig === PYTHON && !stdout && /\b(SyntaxError|IndentationError|TabError)\b/.test(stderr)) {
        return { ...base, kind: 'ce', compileOutput: stderr };
    }
    if (stdout.length > MAX_JUDGE_OUTPUT) return { ...base, kind: 'ole' };
    if (signal) return { ...base, kind: /kill|cpu time|xcpu/i.test(signal) ? 'tle' : 're' };
    if (status !== '0') return { ...base, kind: 're' };
    return { ...base, kind: 'ok' };
}

// ─── Batch judging (services/execution/batch.ts) ────────────────────────────
// Many tests of one submission in one Wandbox request: Python, C and C++. A 10-test submission costs one request
// instead of ten (and C/C++ compile once), against Wandbox's ~10 requests a minute.

export type BatchResult =
    | { kind: 'unsupported' }                                   // judge these tests one by one
    | { kind: 'ce'; compileOutput: string }
    | { kind: 'ie'; retryable: boolean; message: string }
    | { kind: 'runs'; runs: Array<JudgeRun | null> };           // null: not reported, run that test on its own

export interface BatchJudgeRequest {
    code: string;
    language: string;
    inputs: string[];
    timeLimitMs: number;
    memoryLimitMb?: number | null;
    stopAfterTle: boolean;
    priority?: number;
    signal?: AbortSignal;
}

// How much time a batch may take on Wandbox, beyond compiling
export const WANDBOX_BATCH_BUDGET_MS = Number(process.env.WANDBOX_BATCH_BUDGET_MS) || 15_000;
// Inputs sent in one batch
export const BATCH_MAX_INPUT_BYTES = 1024 * 1024;

export const canBatch = (language: string) => !PISTON_URL && batchLanguageOf(language) !== null && process.env.JUDGE_BATCH !== 'false';

const SIGNAL_NAMES: Record<number, string> = { 6: 'SIGABRT', 8: 'SIGFPE', 9: 'SIGKILL', 11: 'SIGSEGV', 24: 'SIGXCPU', 25: 'SIGXFSZ' };

/** How the judge sees one test of a batch (null: run it again on its own) */
export function judgeRunFromRecord(record: BatchRecord, request: Pick<BatchJudgeRequest, 'timeLimitMs' | 'memoryLimitMb' | 'language'>): JudgeRun | null {
    const python = batchLanguageOf(request.language) === 'python';
    const { stdout, stderr } = record;
    const base = {
        stdout,
        stderr,
        exitCode: record.code ?? undefined,
        signal: record.sig ? SIGNAL_NAMES[record.sig] ?? `signal ${record.sig}` : undefined,
        timeMs: record.cpu,
        timeExact: true, // CPU time from the operating system, not wall time over the network
    };
    const failed = record.sig !== null || record.code !== 0;
    if (record.wallKilled || record.sig === SIGXCPU || record.cpu > request.timeLimitMs) return { ...base, kind: 'tle' };
    if (record.sig === SIGXFSZ || (python && failed && /File too large/.test(stderr))) return { ...base, kind: 'ole' };
    if (record.stdoutTruncated) return null;
    if (python && !stdout && failed && /\b(SyntaxError|IndentationError|TabError)\b/.test(stderr)) {
        return { ...base, kind: 'ce', compileOutput: stderr };
    }
    const memoryKb = request.memoryLimitMb ? request.memoryLimitMb * 1024 : null;
    if (failed && memoryKb && (record.rss >= 0.9 * memoryKb || /MemoryError|bad_alloc/.test(stderr))) return { ...base, kind: 'mle' };
    if (memoryKb && record.rss > memoryKb) return { ...base, kind: 'mle' };
    if (python && record.code === 127 && !stderr) return { ...base, kind: 'ie', message: 'The runner could not start Python', retryable: true };
    if (failed) return { ...base, kind: 're' };
    if (stdout.length > MAX_JUDGE_OUTPUT) return { ...base, kind: 'ole' };
    return { ...base, kind: 'ok' };
}

export async function runBatchForJudge(request: BatchJudgeRequest): Promise<BatchResult> {
    const batchLanguage = batchLanguageOf(request.language);
    const langConfig = LANG_MAP[request.language.toLowerCase()];
    if (!canBatch(request.language) || !batchLanguage || !langConfig) return { kind: 'unsupported' };

    const limits = {
        cpuMs: request.timeLimitMs,
        wallMs: request.timeLimitMs * 2 + 1000,
        outputBytes: MAX_JUDGE_OUTPUT,
        memoryMb: request.memoryLimitMb ?? null,
        stopAfterTle: request.stopAfterTle,
    };
    const compilers = await getWandboxCompilers();
    const compiler = compilers.get(langConfig.wandbox.language) || langConfig.wandbox.fallback;
    const body: Record<string, unknown> = {
        compiler,
        code: batchHarness(batchLanguage),
        codes: batchFiles(batchLanguage, request.code, request.inputs, limits),
    };
    const options = batchCompilerOptions(batchLanguage);
    if (options) body['compiler-option-raw'] = options;

    try {
        await wandboxGate.acquire(request.priority ?? 0, request.signal);
    } catch (error: any) {
        return { kind: 'ie', retryable: false, message: error.message };
    }
    let response: Response;
    try {
        response = await fetch(`${WANDBOX_URL}/compile.json`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: withTimeout(langConfig.wandbox.compileMs + request.inputs.length * limits.wallMs + 8000, request.signal),
            body: JSON.stringify(body),
        });
    } catch (error: any) {
        return { kind: 'ie', retryable: !request.signal?.aborted, message: error.message };
    }
    metrics.execution(`wandbox:batch`);
    if (response.status === 429) wandboxGate.saturate();
    if (!response.ok) {
        const text = (await response.text()).slice(0, 300);
        return { kind: 'ie', retryable: response.status >= 500 || response.status === 429, message: `Execution backend error (${response.status}): ${text}` };
    }
    const data = await response.json();
    const output: string = data.program_output || '';
    const records = parseBatchOutput(output);

    if (records.length === 0 && data.compiler_error && String(data.status) !== '0') {
        // An error in the harness itself (prog.c / prog.cc) isn't the participant's fault: judge one by one
        if (/\bprog\.cc?\b/.test(data.compiler_error)) return { kind: 'unsupported' };
        return { kind: 'ce', compileOutput: data.compiler_error };
    }
    const byIndex = new Map(records.map(r => [r.i, r]));
    const runs = request.inputs.map((_, i) => {
        const record = byIndex.get(i);
        return record ? judgeRunFromRecord(record, request) : null;
    });
    // Stopped early (a TLE, or a syntax error on the first test): what's left isn't run, so leave it out
    const last = Math.max(-1, ...records.map(r => r.i));
    const stoppedEarly = last >= 0 && runs[last] && (runs[last]!.kind === 'tle' || runs[last]!.kind === 'ce');
    return { kind: 'runs', runs: stoppedEarly ? runs.slice(0, last + 1) : runs };
}
