// Run Python and JavaScript in this browser tab (a Web Worker) instead of on the code runner: instant after the
// first load, and no server work or Wandbox quota. Exams always run on the server, because each run there is
// logged with a snapshot of the code.

import type { ExecutionResult } from '../api';
import type { RunMessage, WorkerReply } from './browserRunWorker';

export type BrowserLanguage = RunMessage['language'];

const LANGUAGES: Record<string, BrowserLanguage> = { python: 'python', javascript: 'javascript' };
export const browserLanguage = (language: string): BrowserLanguage | undefined => LANGUAGES[language];

// Where Run goes: the person can switch with the terminal's `runner` command
const PREFERENCE_KEY = 'runWhere';
export type RunWhere = 'browser' | 'server';
export const runWhere = (): RunWhere => (localStorage.getItem(PREFERENCE_KEY) === 'server' ? 'server' : 'browser');
export const setRunWhere = (where: RunWhere) => localStorage.setItem(PREFERENCE_KEY, where);

export const RUN_TIMEOUT_MS = 10_000; // like the server's run limit
const LOAD_TIMEOUT_MS = 90_000; // Pyodide's first download, on a slow connection

// The browser couldn't run it (Pyodide didn't load): run it on the server instead
export class BrowserRunUnavailable extends Error {}

export interface BrowserRunRequest {
    language: BrowserLanguage;
    code: string;
    filename: string;
    stdin?: string;
    files?: Array<{ file: string; code: string }>;
}

export interface BrowserRunHooks {
    onOutput?: (stream: 'stdout' | 'stderr', text: string) => void;
    onLoading?: () => void; // first Python run: downloading Pyodide
}

let worker: Worker | null = null;
let nextId = 1;
let queue: Promise<unknown> = Promise.resolve();

function getWorker(): Worker {
    worker ??= new Worker(new URL('./browserRunWorker.ts', import.meta.url), { type: 'module' });
    return worker;
}

// One run at a time per tab (two terminals share the worker and its loaded Python)
export function runInBrowser(request: BrowserRunRequest, hooks: BrowserRunHooks = {}): Promise<ExecutionResult> {
    const run = queue.then(() => runNow(request, hooks));
    queue = run.catch(() => {});
    return run;
}

function runNow(request: BrowserRunRequest, hooks: BrowserRunHooks): Promise<ExecutionResult> {
    const id = nextId++;
    const w = getWorker();
    let stdout = '';
    let stderr = '';
    let started = 0;

    return new Promise<ExecutionResult>((resolve, reject) => {
        let timer = setTimeout(() => stop('Took too long to start'), LOAD_TIMEOUT_MS);

        const finish = () => {
            clearTimeout(timer);
            w.removeEventListener('message', onMessage);
            w.removeEventListener('error', onError);
        };
        // A program that never ends can only be stopped by ending the worker. The next run starts a new one
        // (and loads Python again, from the browser's cache).
        const stop = (why: string) => {
            finish();
            w.terminate();
            if (worker === w) worker = null;
            if (!started) return reject(new BrowserRunUnavailable(why));
            resolve({
                jobId: `browser-${id}`,
                status: 'failed',
                stdout,
                stderr,
                error: `Time limit exceeded: stopped after ${RUN_TIMEOUT_MS / 1000} s`,
                executionTime: Date.now() - started,
            });
        };
        const onError = (event: ErrorEvent) => {
            event.preventDefault();
            stop(event.message || 'The browser runner failed to start');
        };
        const onMessage = (event: MessageEvent<WorkerReply>) => {
            const reply = event.data;
            if (reply.id !== id) return;
            switch (reply.type) {
                case 'loading':
                    hooks.onLoading?.();
                    break;
                case 'start':
                    started = Date.now();
                    clearTimeout(timer);
                    timer = setTimeout(() => stop('timeout'), RUN_TIMEOUT_MS);
                    break;
                case 'out':
                    stdout += reply.text;
                    hooks.onOutput?.('stdout', reply.text);
                    break;
                case 'err':
                    stderr += reply.text;
                    hooks.onOutput?.('stderr', reply.text);
                    break;
                case 'unavailable':
                    finish();
                    reject(new BrowserRunUnavailable(reply.error));
                    break;
                case 'done':
                    finish();
                    resolve({
                        jobId: `browser-${id}`,
                        status: 'completed',
                        stdout,
                        stderr,
                        exitCode: reply.exitCode,
                        executionTime: Date.now() - started,
                    });
                    break;
            }
        };

        w.addEventListener('message', onMessage);
        w.addEventListener('error', onError);
        const message: RunMessage = {
            id,
            language: request.language,
            code: request.code,
            filename: request.filename,
            stdin: request.stdin ?? '',
            files: request.files ?? [],
        };
        w.postMessage(message);
    });
}
