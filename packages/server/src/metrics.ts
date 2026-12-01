// In-process counters for measuring the server before and after each performance change.
// Reading them never touches the database, so scraping /internal/metrics doesn't wake Neon.

import { monitorEventLoopDelay } from 'perf_hooks';

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();

// Counts per second for the last 60 seconds, so "per minute" means the last minute, not since boot
class MinuteWindow {
    private buckets = new Array<number>(60).fill(0);
    private second = Math.floor(Date.now() / 1000);

    add(n = 1) {
        this.roll();
        this.buckets[this.second % 60] += n;
    }

    total() {
        this.roll();
        return this.buckets.reduce((a, b) => a + b, 0);
    }

    private roll() {
        const now = Math.floor(Date.now() / 1000);
        for (let s = Math.max(this.second + 1, now - 59); s <= now; s++) this.buckets[s % 60] = 0;
        this.second = now;
    }
}

const dbWindow = new MinuteWindow();
const dbByOperation = new Map<string, number>();
let dbTotal = 0;
const wsOpen = new Map<string, number>();
const executions = new Map<string, number>();
const flush = { count: 0, totalMs: 0, maxMs: 0, failures: 0 };
const startedAt = Date.now();

export const metrics = {
    dbQuery(model: string | undefined, action: string) {
        dbTotal++;
        dbWindow.add();
        const key = `${model ?? 'raw'}.${action}`;
        dbByOperation.set(key, (dbByOperation.get(key) ?? 0) + 1);
    },
    wsOpened(mode: string) {
        wsOpen.set(mode, (wsOpen.get(mode) ?? 0) + 1);
    },
    wsClosed(mode: string) {
        wsOpen.set(mode, Math.max(0, (wsOpen.get(mode) ?? 0) - 1));
    },
    execution(backend: string) {
        executions.set(backend, (executions.get(backend) ?? 0) + 1);
    },
    flushed(ms: number, ok: boolean) {
        flush.count++;
        flush.totalMs += ms;
        flush.maxMs = Math.max(flush.maxMs, ms);
        if (!ok) flush.failures++;
    },
};

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
const ms = (ns: number) => Math.round(ns / 1e4) / 100;

export function metricsSnapshot() {
    const memory = process.memoryUsage();
    const snapshot = {
        uptimeS: Math.round((Date.now() - startedAt) / 1000),
        memoryMb: { rss: mb(memory.rss), heapUsed: mb(memory.heapUsed), heapTotal: mb(memory.heapTotal), external: mb(memory.external) },
        eventLoopDelayMs: { p50: ms(loopDelay.percentile(50)), p99: ms(loopDelay.percentile(99)), max: ms(loopDelay.max) },
        db: {
            queriesLastMinute: dbWindow.total(),
            queriesTotal: dbTotal,
            top: [...dbByOperation.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([op, n]) => ({ op, n })),
        },
        webSockets: Object.fromEntries(wsOpen),
        executionsByBackend: Object.fromEntries(executions),
        flush: { ...flush, avgMs: flush.count ? Math.round(flush.totalMs / flush.count) : 0 },
    };
    loopDelay.reset();
    return snapshot;
}
