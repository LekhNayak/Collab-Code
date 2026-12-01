// Runs Python (Pyodide) and JavaScript inside a Web Worker, so a Run in a collab room costs no server work and
// no code-runner quota. A worker can't reach the page, its DOM or the login token in localStorage; a program
// that never ends is stopped by the page terminating the worker (browserRun.ts).

const PYODIDE_URL = 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/';
const MAX_OUTPUT_CHARS = 1024 * 1024;
const FLUSH_MS = 50;
const FLUSH_CHARS = 4096;

export interface RunMessage {
    id: number;
    language: 'python' | 'javascript';
    code: string;
    filename: string;
    stdin: string;
    files: Array<{ file: string; code: string }>;
}

export type WorkerReply =
    | { id: number; type: 'loading' }
    | { id: number; type: 'start' }
    | { id: number; type: 'out' | 'err'; text: string }
    | { id: number; type: 'done'; exitCode: number }
    | { id: number; type: 'unavailable'; error: string };

const ctx = self as unknown as {
    postMessage(message: WorkerReply): void;
    onmessage: ((event: MessageEvent<RunMessage>) => void) | null;
};

// ---- Output, batched so a print loop doesn't post one message per line ----

class Output {
    private pending = { out: '', err: '' };
    private lastFlush = Date.now();
    private total = 0;
    private truncated = false;
    private readonly id: number;

    constructor(id: number) {
        this.id = id;
    }

    write(stream: 'out' | 'err', text: string) {
        if (this.truncated) return;
        if (this.total + text.length > MAX_OUTPUT_CHARS) {
            text = text.slice(0, MAX_OUTPUT_CHARS - this.total) + '\n[output truncated]\n';
            this.truncated = true;
        }
        this.total += text.length;
        this.pending[stream] += text;
        // A running Python program blocks the worker, so timers wouldn't fire: flush from here instead
        if (this.pending[stream].length >= FLUSH_CHARS || Date.now() - this.lastFlush >= FLUSH_MS) this.flush();
    }

    flush() {
        for (const stream of ['out', 'err'] as const) {
            if (this.pending[stream]) ctx.postMessage({ id: this.id, type: stream, text: this.pending[stream] });
            this.pending[stream] = '';
        }
        this.lastFlush = Date.now();
    }
}

// ---- Python ----

const PY_DRIVER = `
import os, sys, traceback

def __colab_run(code, folder, filename, modules):
    for name in modules:  # files next to the program: a re-run imports their new contents
        sys.modules.pop(name, None)
    os.chdir(folder)
    sys.path.insert(0, folder)
    g = {'__name__': '__main__', '__file__': os.path.join(folder, filename), '__builtins__': __builtins__}
    try:
        exec(compile(code, filename, 'exec'), g)
        return 0
    except SystemExit as e:
        if e.code is None:
            return 0
        if isinstance(e.code, int):
            return e.code
        print(e.code, file=sys.stderr)
        return 1
    except BaseException:
        t, v, tb = sys.exc_info()
        traceback.print_exception(t, v, tb.tb_next)  # without this function's own frame
        return 1
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
        if folder in sys.path:
            sys.path.remove(folder)
        os.chdir('/')
`;

const RUN_DIR = '/home/pyodide/run';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Pyodide = any;
let pyodide: Promise<Pyodide> | null = null;

function loadPython(): Promise<Pyodide> {
    pyodide ??= (async () => {
        const { loadPyodide } = await import(/* @vite-ignore */ `${PYODIDE_URL}pyodide.mjs`);
        const py = await loadPyodide({ indexURL: PYODIDE_URL });
        py.runPython(PY_DRIVER);
        py.FS.mkdirTree(RUN_DIR);
        return py;
    })();
    pyodide.catch(() => {
        pyodide = null;
    });
    return pyodide;
}

async function runPython(message: RunMessage, output: Output): Promise<number> {
    let py: Pyodide;
    if (!pyodide) ctx.postMessage({ id: message.id, type: 'loading' });
    try {
        py = await loadPython();
    } catch (err) {
        ctx.postMessage({ id: message.id, type: 'unavailable', error: err instanceof Error ? err.message : String(err) });
        return -1;
    }

    // Packages the program imports (numpy, pandas, ...) are fetched on first use
    const allSource = [message.code, ...message.files.filter(f => f.file.endsWith('.py')).map(f => f.code)].join('\n');
    await py.loadPackagesFromImports(allSource, { messageCallback: () => {}, errorCallback: () => {} }).catch(() => {});

    for (const name of py.FS.readdir(RUN_DIR) as string[]) {
        if (name === '.' || name === '..') continue;
        try {
            py.FS.unlink(`${RUN_DIR}/${name}`);
        } catch {
            // a folder the last program made: left alone
        }
    }
    for (const f of message.files) py.FS.writeFile(`${RUN_DIR}/${f.file}`, f.code);

    const decoder = { out: new TextDecoder(), err: new TextDecoder() };
    py.setStdout({ write: (buf: Uint8Array) => (output.write('out', decoder.out.decode(buf, { stream: true })), buf.length) });
    py.setStderr({ write: (buf: Uint8Array) => (output.write('err', decoder.err.decode(buf, { stream: true })), buf.length) });
    let stdin: string | null = message.stdin;
    py.setStdin({
        stdin: () => {
            const s = stdin;
            stdin = null;
            return s || null; // null: end of input, as on the server when nothing was typed
        },
    });

    const modules = message.files.filter(f => f.file.endsWith('.py')).map(f => f.file.slice(0, -3));
    const run = py.globals.get('__colab_run');
    ctx.postMessage({ id: message.id, type: 'start' });
    try {
        return run(message.code, RUN_DIR, message.filename, py.toPy(modules));
    } finally {
        run.destroy();
    }
}

// ---- JavaScript (CommonJS, the way `node file.js` runs it) ----

class Exit {
    readonly code: number;
    constructor(code: number) {
        this.code = code;
    }
}

function show(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.stack ?? String(value);
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return String(value);
    try {
        return JSON.stringify(value, null, 2) ?? String(value);
    } catch {
        return String(value);
    }
}

async function runJavaScript(message: RunMessage, output: Output): Promise<number> {
    const files = new Map(message.files.map(f => [f.file, f.code]));
    const cache = new Map<string, { exports: unknown }>();
    const print = (stream: 'out' | 'err') => (...args: unknown[]) => output.write(stream, args.map(show).join(' ') + '\n');
    const consoleShim = { log: print('out'), info: print('out'), debug: print('out'), warn: print('err'), error: print('err'), table: print('out') };

    // Timers are counted so the run ends when nothing is left scheduled, like node does
    let pending = 0;
    let settle: () => void = () => {};
    const idle = () => new Promise<void>(resolve => {
        settle = resolve;
        if (pending === 0) resolve();
    });
    const live = new Map<number, 'timeout' | 'interval'>();
    const done = (handle: number) => {
        if (live.delete(handle) && --pending === 0) settle();
    };
    const timers = {
        setTimeout: (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
            const handle = self.setTimeout(() => {
                done(handle);
                call(() => fn(...a));
            }, ms);
            live.set(handle, 'timeout');
            pending++;
            return handle;
        },
        clearTimeout: (handle: number) => {
            self.clearTimeout(handle);
            done(handle);
        },
        setInterval: (fn: (...a: unknown[]) => void, ms?: number, ...a: unknown[]) => {
            const handle = self.setInterval(() => call(() => fn(...a)), ms);
            live.set(handle, 'interval');
            pending++;
            return handle;
        },
        clearInterval: (handle: number) => {
            self.clearInterval(handle);
            done(handle);
        },
    };

    let exitCode = 0;
    let exited = false;
    const fail = (err: unknown) => {
        if (err instanceof Exit) {
            exitCode = err.code;
        } else {
            output.write('err', show(err) + '\n');
            exitCode = 1;
        }
        exited = true;
        for (const [handle, kind] of live) (kind === 'timeout' ? self.clearTimeout : self.clearInterval)(handle);
        live.clear();
        pending = 0;
        settle();
    };
    const call = (fn: () => unknown) => {
        if (exited) return;
        try {
            const r = fn();
            if (r instanceof Promise) r.catch(fail);
        } catch (err) {
            fail(err);
        }
    };

    const stdinText = message.stdin;
    const fsShim = {
        readFileSync: (target: number | string) => {
            if (target === 0 || target === '/dev/stdin') return stdinText;
            const name = String(target).replace(/^\.\//, '');
            const content = files.get(name);
            if (content === undefined) throw new Error(`ENOENT: no such file or directory, open '${target}'`);
            return content;
        },
        existsSync: (target: string) => files.has(String(target).replace(/^\.\//, '')),
    };
    const processShim = {
        argv: ['node', message.filename],
        env: {},
        platform: 'browser',
        exit: (code = 0) => {
            throw new Exit(code);
        },
        stdout: { write: (s: string) => (output.write('out', String(s)), true) },
        stderr: { write: (s: string) => (output.write('err', String(s)), true) },
    };

    const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...args: unknown[]) => Promise<unknown>;
    const PARAMS = ['module', 'exports', 'require', 'console', 'process', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', '__filename'];

    const require = (name: string): unknown => {
        if (name === 'fs' || name === 'node:fs') return fsShim;
        if (name === 'process' || name === 'node:process') return processShim;
        const base = name.replace(/^\.\//, '');
        const file = [base, `${base}.js`, `${base}.cjs`, `${base}.json`].find(f => files.has(f));
        if (!file) throw new Error(`Cannot find module '${name}'. In the browser, only files in the same folder can be required.`);
        if (file.endsWith('.json')) return JSON.parse(files.get(file)!);
        const cached = cache.get(file);
        if (cached) return cached.exports;
        const module = { exports: {} as unknown };
        cache.set(file, module);
        new Function(...PARAMS, files.get(file)!)(module, module.exports, require, consoleShim, processShim, timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval, file);
        return module.exports;
    };

    ctx.postMessage({ id: message.id, type: 'start' });
    try {
        // Async, so top-level await works too
        const module = { exports: {} };
        await new AsyncFunction(...PARAMS, message.code)(module, module.exports, require, consoleShim, processShim, timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval, message.filename);
    } catch (err) {
        fail(err);
    }
    if (!exited) await idle();
    return exitCode;
}

ctx.onmessage = async event => {
    const message = event.data;
    const output = new Output(message.id);
    let exitCode: number;
    try {
        exitCode = message.language === 'python' ? await runPython(message, output) : await runJavaScript(message, output);
    } catch (err) {
        output.write('err', `${err instanceof Error ? err.message : String(err)}\n`);
        exitCode = 1;
    }
    output.flush();
    if (exitCode !== -1) ctx.postMessage({ id: message.id, type: 'done', exitCode });
};
