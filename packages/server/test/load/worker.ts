// A worker thread hosting some of the virtual users. One Node thread can't carry a hundred busy Yjs clients
// without becoming the bottleneck itself, so users are spread over several threads (a room's people end up in
// different threads, which also exercises the cross-thread latency markers). The orchestrator drives it with
// small commands; every command gets one reply.

import { parentPort, workerData } from 'node:worker_threads';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { VUser } from './vuser.ts';
import type { Model, UserSpec } from './vuser.ts';
import { makeRng, sleep } from './util.ts';

process.setMaxListeners(0); // every y-websocket provider adds an 'exit' listener

interface Init {
    specs: UserSpec[];
    model: Model;
    urls: { apiUrl: string; wsUrl: string };
    workerIndex: number;
}

const init = workerData as Init;
const users = init.specs.map(spec => new VUser(spec, init.model, init.urls));
const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();
const background: Promise<unknown>[] = [];
const dropErrors: { id: string; error: string }[] = [];

async function handle(msg: any): Promise<{ result: Record<string, unknown>; transfer?: ArrayBuffer[] }> {
    switch (msg.cmd) {
        case 'connect': {
            const errors: { id: string; error: string }[] = [];
            const started = performance.now();
            await Promise.all(
                users.map(async (user, i) => {
                    await sleep(i * msg.staggerMs);
                    try {
                        await user.connect(msg.timeoutMs);
                    } catch (err: any) {
                        user.fatal ??= String(err?.message ?? err);
                        errors.push({ id: user.spec.id, error: user.fatal! });
                    }
                }),
            );
            return { result: { connected: users.length - errors.length, errors, ms: performance.now() - started } };
        }
        case 'start': {
            lag.reset();
            for (const user of users) if (!user.fatal) user.startTyping();
            return { result: {} };
        }
        case 'stop': {
            for (const user of users) user.stopTyping();
            return { result: {} };
        }
        case 'drop': {
            // Some people lose their connection at a random moment inside the typing window, type on offline, then return
            const rng = makeRng(msg.seed + init.workerIndex);
            const candidates = users.filter(u => !u.fatal);
            const count = Math.round(candidates.length * msg.fraction);
            const chosen = [...candidates].sort(() => rng.next() - 0.5).slice(0, count);
            for (const user of chosen) {
                const at = rng.between(0.1, 0.7) * msg.windowMs;
                const offline = rng.between(msg.offlineMinMs, msg.offlineMaxMs);
                setTimeout(() => {
                    if (msg.never) {
                        user.sabotage();
                        return;
                    }
                    background.push(
                        user.dropAndReturn(offline).catch(err => {
                            dropErrors.push({ id: user.spec.id, error: String(err?.message ?? err) });
                        }),
                    );
                }, at);
            }
            return { result: { dropping: chosen.map(u => u.spec.id) } };
        }
        case 'waitOnline': {
            const deadline = performance.now() + msg.timeoutMs;
            for (;;) {
                const waiting = users.filter(u => !u.fatal && !u.online);
                if (waiting.length === 0) return { result: { ok: true, offline: [], dropErrors } };
                if (performance.now() > deadline) return { result: { ok: false, offline: waiting.map(u => u.spec.id), dropErrors } };
                await sleep(100);
            }
        }
        case 'closeCodes': {
            const codes: Record<string, number> = {};
            for (const u of users) for (const [code, n] of Object.entries(u.closeCodes)) codes[code] = (codes[code] ?? 0) + n;
            return { result: { codes } };
        }
        case 'online': {
            return { result: { online: users.filter(u => u.online).length } };
        }
        case 'hashes': {
            // Cheap convergence probe: each online user's text hash
            return { result: { hashes: users.filter(u => !u.fatal).map(u => ({ id: u.spec.id, room: u.spec.room, online: u.online, hash: u.snapshot(false).textHash })) } };
        }
        case 'report': {
            await Promise.allSettled(background);
            const withText = new Set<string>(msg.textFor ?? []);
            const latencies = Float64Array.from(users.flatMap(u => u.latenciesMs));
            const latencyAt = Float64Array.from(users.flatMap(u => u.latencyAtMs));
            const baselineMs = 10; // the histogram's timer resolution: an idle loop reads about this
            const loop = {
                p50: Math.max(0, lag.percentile(50) / 1e6 - baselineMs),
                p99: Math.max(0, lag.percentile(99) / 1e6 - baselineMs),
                max: Math.max(0, lag.max / 1e6 - baselineMs),
            };
            return {
                result: { users: users.map(u => u.snapshot(withText.has(u.spec.id))), latencies, latencyAt, loop, dropErrors },
                transfer: [latencies.buffer as ArrayBuffer, latencyAt.buffer as ArrayBuffer],
            };
        }
        case 'close': {
            for (const user of users) user.close();
            lag.disable();
            return { result: {} };
        }
        default:
            throw new Error(`unknown command ${msg.cmd}`);
    }
}

parentPort!.on('message', async (msg: any) => {
    try {
        const { result, transfer } = await handle(msg);
        parentPort!.postMessage({ id: msg.id, ok: true, ...result }, transfer ?? []);
        if (msg.cmd === 'close') setTimeout(() => process.exit(0), 50);
    } catch (err: any) {
        parentPort!.postMessage({ id: msg.id, ok: false, error: String(err?.stack ?? err) });
    }
});
