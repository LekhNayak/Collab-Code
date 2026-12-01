// Batch judging: run many tests of one submission in a single request to the code runner.
//
// A small harness is sent along with the participant's code. It runs the program once per test, each in a fresh
// child process (fork), with the test's input as stdin and CPU-time, output-size and (optionally) memory limits,
// and reports for each test its exit status, CPU time and memory as measured by the operating system (wait4), plus
// its output. For C and C++ the program is compiled once for all the tests instead of once per test.
//
// Checked on Wandbox (2026-12): extra files are placed next to the program, fork works, wait4 reports CPU time.
// Expected outputs never leave the server; samples and hidden tests are sent in separate batches, so a program
// can't print hidden inputs where the participant would see them.

export type BatchLanguage = 'python' | 'c' | 'cpp';

export const batchLanguageOf = (language: string): BatchLanguage | null => {
    const l = language.toLowerCase();
    if (l === 'python' || l === 'py') return 'python';
    if (l === 'c') return 'c';
    if (l === 'cpp' || l === 'c++') return 'cpp';
    return null;
};

export interface BatchLimits {
    cpuMs: number;        // the problem's time limit: CPU time beyond this is TLE
    wallMs: number;       // safety net for a program that sleeps or waits: killed after this much real time
    outputBytes: number;  // larger output is cut (SIGXFSZ) and judged OLE
    memoryMb: number | null;
    stopAfterTle: boolean;
}

// What the harness reports for one test, before judging
export interface BatchRecord {
    i: number;
    code: number | null; // exit code, if it exited
    sig: number | null;  // signal that killed it
    cpu: number;         // CPU time, ms
    rss: number;         // peak memory, KB
    wallKilled: boolean;
    stdout: string;
    stdoutTruncated: boolean; // larger than EMIT_BYTES_PER_TEST: not reported, the test runs again on its own
    stderr: string;
    ole?: boolean;       // runner agents: stopped at the output limit
    oom?: boolean;       // runner agents: the kernel stopped it at the memory limit
}

// Wandbox cuts off a request whose output is too large (about a megabyte, measured). A test's output is reported
// only up to EMIT_BYTES_PER_TEST, and a batch stops reporting at EMIT_BYTES_TOTAL; tests over either run on their
// own afterwards. Contest outputs are almost always far smaller.
export const EMIT_BYTES_PER_TEST = 128 * 1024;
export const EMIT_BYTES_TOTAL = 512 * 1024;

export const SIGKILL = 9;
export const SIGXCPU = 24;
export const SIGXFSZ = 25;

// ── Python ──────────────────────────────────────────────────────────────────
// Runs as the program; the participant's code is solution.py, the tests in_<i>.txt, the settings batch.json.

export const PYTHON_HARNESS = String.raw`import os, sys, json, resource, base64, time, signal
cfg = json.load(open("batch.json"))

emitted = 0

def read(path, limit):
    try:
        if os.path.getsize(path) > limit:
            return None
        with open(path, "rb") as f:
            return base64.b64encode(f.read()).decode()
    except OSError:
        return ""

def run(inp):
    pid = os.fork()
    if pid == 0:
        try:
            os.dup2(os.open(inp, os.O_RDONLY), 0)
            os.dup2(os.open("o.txt", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 1)
            os.dup2(os.open("e.txt", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 2)
            secs = -(-cfg["cpu_ms"] // 1000) + 1
            resource.setrlimit(resource.RLIMIT_CPU, (secs, secs + 1))
            resource.setrlimit(resource.RLIMIT_FSIZE, (cfg["out_bytes"], cfg["out_bytes"]))
            if cfg.get("mem_mb"):
                m = (cfg["mem_mb"] + 64) * 1024 * 1024
                resource.setrlimit(resource.RLIMIT_AS, (m, m))
            os.execv(sys.executable, [sys.executable, "solution.py"])
        except BaseException:
            os._exit(127)
    start = time.monotonic()
    killed = False
    while True:
        r, status, usage = os.wait4(pid, os.WNOHANG)
        if r != 0:
            break
        if (time.monotonic() - start) * 1000 > cfg["wall_ms"]:
            os.kill(pid, signal.SIGKILL)
            killed = True
            r, status, usage = os.wait4(pid, 0)
            break
        time.sleep(0.002)
    out = read("o.txt", cfg["emit_bytes"])
    err = read("e.txt", 65536)
    return {
        "code": os.WEXITSTATUS(status) if os.WIFEXITED(status) else None,
        "sig": os.WTERMSIG(status) if os.WIFSIGNALED(status) else None,
        "cpu": round((usage.ru_utime + usage.ru_stime) * 1000),
        "rss": usage.ru_maxrss,
        "wall_killed": killed,
        "out": out or "",
        "out_truncated": out is None,
        "err": err or "",
    }

for i, inp in enumerate(cfg["tests"]):
    rec = run(inp)
    rec["i"] = i
    line = "\x1eT" + json.dumps(rec) + "\n"
    emitted += len(line)
    if emitted > cfg["emit_total"]:
        break  # the runner limits how much a request may print: the rest run separately
    sys.stdout.write(line)
    sys.stdout.flush()
    if rec["code"] == 1 and i == 0 and b"SyntaxError" in base64.b64decode(rec["err"]):
        break
    if cfg["stop_after_tle"] and (rec["wall_killed"] or rec["sig"] in (signal.SIGXCPU, signal.SIGKILL) or rec["cpu"] > cfg["cpu_ms"]):
        break
`;

// ── C and C++ ───────────────────────────────────────────────────────────────
// The harness (prog.c / prog.cc) is compiled together with the participant's file and runs as a startup hook,
// before main and before the program's own global initializers. For each test it forks: the child returns from the
// hook and goes on into the participant's real main (normal exit rules, fresh global state every time), the parent
// waits, reports, and finally exits without ever running main itself. Written to compile both as C and as C++.

export const C_HARNESS = String.raw`#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include <signal.h>
#include <time.h>
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <sys/resource.h>

static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static void put_b64(const char *path, long max) {
    FILE *f = fopen(path, "rb");
    unsigned char in[3];
    long total = 0;
    size_t n;
    if (!f) return;
    while (total < max && (n = fread(in, 1, 3, f)) > 0) {
        unsigned v = ((unsigned)in[0] << 16) | (n > 1 ? ((unsigned)in[1] << 8) : 0u) | (n > 2 ? (unsigned)in[2] : 0u);
        total += (long)n;
        putchar(B64[(v >> 18) & 63]);
        putchar(B64[(v >> 12) & 63]);
        putchar(n > 1 ? B64[(v >> 6) & 63] : '=');
        putchar(n > 2 ? B64[v & 63] : '=');
        if (n < 3) break;
    }
    fclose(f);
}

static long size_of(const char *path) {
    struct stat st;
    return stat(path, &st) == 0 ? (long)st.st_size : 0;
}

__attribute__((constructor(101))) static void batch_harness(void) {
    long n, cpu_ms, wall_ms, out_bytes, mem_mb, stop, emit_bytes, emit_total, emitted = 0, i;
    FILE *cfg = fopen("batch.cfg", "r");
    if (!cfg || fscanf(cfg, "%ld %ld %ld %ld %ld %ld %ld %ld", &n, &cpu_ms, &wall_ms, &out_bytes, &mem_mb, &stop, &emit_bytes, &emit_total) != 8) _exit(3);
    fclose(cfg);
    for (i = 0; i < n; i++) {
        char in[64];
        pid_t pid;
        int status = 0, killed = 0, code, sig;
        long cpu;
        struct rusage ru;
        struct timespec start, now, nap;
        snprintf(in, sizeof in, "in_%ld.txt", i);
        fflush(stdout);
        pid = fork();
        if (pid < 0) _exit(4);
        if (pid == 0) {
            struct rlimit lim;
            long secs = (cpu_ms + 999) / 1000 + 1;
            int fd = open(in, O_RDONLY);
            int o = open("o.txt", O_WRONLY | O_CREAT | O_TRUNC, 0600);
            int e = open("e.txt", O_WRONLY | O_CREAT | O_TRUNC, 0600);
            dup2(fd, 0); dup2(o, 1); dup2(e, 2);
            close(fd); close(o); close(e);
            lim.rlim_cur = (rlim_t)secs; lim.rlim_max = (rlim_t)(secs + 1);
            setrlimit(RLIMIT_CPU, &lim);
            lim.rlim_cur = lim.rlim_max = (rlim_t)out_bytes;
            setrlimit(RLIMIT_FSIZE, &lim);
            if (mem_mb > 0) {
                lim.rlim_cur = lim.rlim_max = (rlim_t)(mem_mb + 16) * 1024 * 1024;
                setrlimit(RLIMIT_AS, &lim);
            }
            return; /* the child goes on into the program's own startup and main */
        }
        nap.tv_sec = 0; nap.tv_nsec = 2000000;
        clock_gettime(CLOCK_MONOTONIC, &start);
        for (;;) {
            long ms;
            if (wait4(pid, &status, WNOHANG, &ru) == pid) break;
            clock_gettime(CLOCK_MONOTONIC, &now);
            ms = (now.tv_sec - start.tv_sec) * 1000L + (now.tv_nsec - start.tv_nsec) / 1000000L;
            if (ms > wall_ms) {
                kill(pid, SIGKILL);
                killed = 1;
                wait4(pid, &status, 0, &ru);
                break;
            }
            nanosleep(&nap, NULL);
        }
        cpu = (ru.ru_utime.tv_sec + ru.ru_stime.tv_sec) * 1000L + (ru.ru_utime.tv_usec + ru.ru_stime.tv_usec) / 1000L;
        code = WIFEXITED(status) ? WEXITSTATUS(status) : -1;
        sig = WIFSIGNALED(status) ? WTERMSIG(status) : 0;
        {
            long out_size = size_of("o.txt"), err_size = size_of("e.txt");
            int truncated = out_size > emit_bytes;
            if (err_size > 65536) err_size = 65536;
            /* the runner limits how much a request may print: the rest run separately */
            emitted += 200 + (truncated ? 0 : (out_size + 2) / 3 * 4) + (err_size + 2) / 3 * 4;
            if (emitted > emit_total) break;
            printf("\x1eT{\"i\":%ld,\"code\":%d,\"sig\":%d,\"cpu\":%ld,\"rss\":%ld,\"wall_killed\":%s,\"out_truncated\":%s,\"out\":\"",
                i, code, sig, cpu, (long)ru.ru_maxrss, killed ? "true" : "false", truncated ? "true" : "false");
            if (!truncated) put_b64("o.txt", out_size);
            printf("\",\"err\":\"");
            put_b64("e.txt", 65536);
            printf("\"}\n");
        }
        if (stop && (killed || sig == SIGXCPU || sig == SIGKILL || cpu > cpu_ms)) break;
    }
    fflush(stdout);
    _exit(0); /* the harness itself never runs main */
}
`;

/** The files a batch needs besides the harness itself */
export function batchFiles(language: BatchLanguage, code: string, inputs: string[], limits: BatchLimits): Array<{ file: string; code: string }> {
    const tests = inputs.map((input, i) => ({ file: `in_${i}.txt`, code: input }));
    if (language === 'python') {
        const config = {
            tests: tests.map(t => t.file),
            cpu_ms: limits.cpuMs,
            wall_ms: limits.wallMs,
            out_bytes: limits.outputBytes,
            mem_mb: limits.memoryMb ?? 0,
            stop_after_tle: limits.stopAfterTle,
            emit_bytes: EMIT_BYTES_PER_TEST,
            emit_total: EMIT_BYTES_TOTAL,
        };
        return [{ file: 'solution.py', code }, { file: 'batch.json', code: JSON.stringify(config) }, ...tests];
    }
    const config = [
        inputs.length, limits.cpuMs, limits.wallMs, limits.outputBytes, limits.memoryMb ?? 0, limits.stopAfterTle ? 1 : 0,
        EMIT_BYTES_PER_TEST, EMIT_BYTES_TOTAL,
    ].join(' ');
    return [{ file: language === 'c' ? 'user.c' : 'user.cpp', code }, { file: 'batch.cfg', code: config }, ...tests];
}

/** Compiler options that build the participant's file together with the harness (C and C++) */
export const batchCompilerOptions = (language: BatchLanguage) =>
    language === 'python' ? undefined : (language === 'c' ? 'user.c' : 'user.cpp');

export const batchHarness = (language: BatchLanguage) => (language === 'python' ? PYTHON_HARNESS : C_HARNESS);

const fromBase64 = (s: unknown) => (typeof s === 'string' && s ? Buffer.from(s, 'base64').toString('utf8') : '');

/** Reads the harness's report. Records that are cut off or garbled are left out (the caller re-runs those tests). */
export function parseBatchOutput(output: string): BatchRecord[] {
    const records: BatchRecord[] = [];
    for (const chunk of output.split('\x1eT').slice(1)) {
        const line = chunk.split('\n')[0];
        try {
            const r = JSON.parse(line);
            if (typeof r.i !== 'number') continue;
            records.push({
                i: r.i,
                code: typeof r.code === 'number' && r.code >= 0 ? r.code : null,
                sig: typeof r.sig === 'number' && r.sig > 0 ? r.sig : null,
                cpu: Number(r.cpu) || 0,
                rss: Number(r.rss) || 0,
                wallKilled: !!r.wall_killed,
                stdout: fromBase64(r.out),
                stdoutTruncated: !!r.out_truncated,
                stderr: fromBase64(r.err),
            });
        } catch {
            // a record cut off by the runner's own limits: that test runs again on its own
        }
    }
    return records;
}

// How many tests fit in one batch: the runner allows a request only so much time, and every test may use up
// to its time limit (plus process start-up)
export function batchSize(timeLimitMs: number, budgetMs: number, maxTests = 50): number {
    return Math.max(1, Math.min(maxTests, Math.floor(budgetMs / (timeLimitMs + 150))));
}
