// Watches the server while a step runs, from outside:
//   - /healthz every 2 s: is it answering, and how long does the round trip take (network plus the server's smallest job)
//   - /internal/metrics every 2 s (needs the metrics token on production): event-loop delay, memory, sockets, database
//     queries per minute, save times. The server resets its event-loop histogram on each read, so each sample covers
//     the last interval and this must be the only reader.
//   - docker stats every ~4 s when the server is a local container: CPU and memory as the container sees them
// If /healthz fails three times in a row the sampler raises `unhealthy`, and the step ends early.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { http } from './api.ts';
import type { Config } from './config.ts';
import { sleep, summarize } from './util.ts';
import type { Summary } from './util.ts';

const run = promisify(execFile);

export interface ServerSample {
    t: number; // epoch ms
    healthMs: number | null;
    loopP50?: number;
    loopP99?: number;
    loopMax?: number;
    rssMb?: number;
    heapMb?: number;
    queriesPerMin?: number;
    sockets?: Record<string, number>;
    flushAvgMs?: number;
    flushMaxMs?: number;
    flushFailures?: number;
}

export interface DockerSample {
    t: number;
    cpuPct: number;
    memMb: number;
}

// The server's histogram timer resolution (metrics.ts): an idle loop reads about this, so it is subtracted
const SERVER_LOOP_BASELINE_MS = 20;

export interface ServerSummary {
    samples: number;
    metricsAvailable: boolean;
    health: Summary;
    healthFailures: number;
    loopP99MaxMs: number | null;
    loopMaxMs: number | null;
    rssMaxMb: number | null;
    heapMaxMb: number | null;
    queriesPerMinMax: number | null;
    socketsMax: Record<string, number>;
    flushAvgMsMax: number | null;
    flushMaxMs: number | null;
    flushFailures: number | null;
    dockerCpuMaxPct: number | null;
    dockerMemMaxMb: number | null;
}

const maxOf = (xs: (number | undefined)[]) => {
    const v = xs.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
    return v.length ? Math.max(...v) : null;
};

export class Sampler {
    readonly samples: ServerSample[] = [];
    readonly docker: DockerSample[] = [];
    unhealthy: string | null = null;
    private running = false;
    private failures = 0;
    private readonly cfg: Config;
    private readonly container: string | null;
    private readonly intervalMs: number;

    constructor(cfg: Config, opts: { container?: string | null; intervalMs?: number } = {}) {
        this.cfg = cfg;
        this.container = opts.container ?? null;
        this.intervalMs = opts.intervalMs ?? 2000;
    }

    start() {
        if (this.running) return;
        this.running = true;
        void this.loop();
        if (this.container) void this.dockerLoop();
    }

    stop() {
        this.running = false;
    }

    /** Lets a new container's samples count again after a deliberate restart */
    resetHealth() {
        this.failures = 0;
        this.unhealthy = null;
    }

    private async loop() {
        while (this.running) {
            const started = Date.now();
            const [health, metrics] = await Promise.all([
                http(this.cfg, null, 'GET', '/healthz', undefined, { timeoutMs: 10_000, retries: 0 }),
                this.cfg.metricsToken
                    ? http(this.cfg, this.cfg.metricsToken, 'GET', '/internal/metrics', undefined, { timeoutMs: 10_000, retries: 0 })
                    : Promise.resolve(null),
            ]);
            const ok = health.status === 200;
            const sample: ServerSample = { t: started, healthMs: ok ? health.ms : null };
            if (metrics && metrics.status === 200 && metrics.json) {
                const m = metrics.json;
                sample.loopP50 = Math.max(0, m.eventLoopDelayMs.p50 - SERVER_LOOP_BASELINE_MS);
                sample.loopP99 = Math.max(0, m.eventLoopDelayMs.p99 - SERVER_LOOP_BASELINE_MS);
                sample.loopMax = Math.max(0, m.eventLoopDelayMs.max - SERVER_LOOP_BASELINE_MS);
                sample.rssMb = m.memoryMb.rss;
                sample.heapMb = m.memoryMb.heapUsed;
                sample.queriesPerMin = m.db.queriesLastMinute;
                sample.sockets = m.webSockets;
                sample.flushAvgMs = m.flush.avgMs;
                sample.flushMaxMs = m.flush.maxMs;
                sample.flushFailures = m.flush.failures;
            }
            this.samples.push(sample);
            if (ok) {
                this.failures = 0;
            } else if (++this.failures >= 3 && !this.unhealthy) {
                this.unhealthy = `/healthz failed ${this.failures} times in a row (last status ${health.status})`;
            }
            await sleep(Math.max(100, this.intervalMs - (Date.now() - started)));
        }
    }

    private async dockerLoop() {
        while (this.running) {
            try {
                const { stdout } = await run('docker', ['stats', '--no-stream', '--format', '{{.CPUPerc}}|{{.MemUsage}}', this.container!], { timeout: 15_000 });
                const [cpu, mem] = stdout.trim().split('|');
                const memMatch = /([\d.]+)\s*(KiB|MiB|GiB)/.exec(mem ?? '');
                const factor = memMatch ? { KiB: 1 / 1024, MiB: 1, GiB: 1024 }[memMatch[2] as 'KiB' | 'MiB' | 'GiB'] : 0;
                this.docker.push({ t: Date.now(), cpuPct: parseFloat(cpu), memMb: memMatch ? parseFloat(memMatch[1]) * factor : NaN });
            } catch {
                /* the container may be restarting */
            }
            await sleep(2000);
        }
    }

    summarize(fromMs: number, toMs: number): ServerSummary {
        const inWindow = this.samples.filter(s => s.t >= fromMs && s.t <= toMs);
        const dockerIn = this.docker.filter(s => s.t >= fromMs && s.t <= toMs);
        const sockets: Record<string, number> = {};
        for (const s of inWindow) for (const [k, v] of Object.entries(s.sockets ?? {})) sockets[k] = Math.max(sockets[k] ?? 0, v);
        return {
            samples: inWindow.length,
            metricsAvailable: inWindow.some(s => s.loopP99 !== undefined),
            health: summarize(inWindow.filter(s => s.healthMs !== null).map(s => s.healthMs as number)),
            healthFailures: inWindow.filter(s => s.healthMs === null).length,
            loopP99MaxMs: maxOf(inWindow.map(s => s.loopP99)),
            loopMaxMs: maxOf(inWindow.map(s => s.loopMax)),
            rssMaxMb: maxOf(inWindow.map(s => s.rssMb)),
            heapMaxMb: maxOf(inWindow.map(s => s.heapMb)),
            queriesPerMinMax: maxOf(inWindow.map(s => s.queriesPerMin)),
            socketsMax: sockets,
            flushAvgMsMax: maxOf(inWindow.map(s => s.flushAvgMs)),
            flushMaxMs: maxOf(inWindow.map(s => s.flushMaxMs)),
            flushFailures: maxOf(inWindow.map(s => s.flushFailures)),
            dockerCpuMaxPct: maxOf(dockerIn.map(s => s.cpuPct)),
            dockerMemMaxMb: maxOf(dockerIn.map(s => s.memMb)),
        };
    }
}
