// Small helpers shared by the load test: a clock that agrees between threads, percentiles, a seeded RNG.

import { createHash } from 'node:crypto';

/**
 * Microseconds since the Unix epoch, from the high-resolution clock. `performance.now()` alone starts at zero
 * in every thread, so the origin is added: a marker typed in one worker thread can then be timed by a client in
 * another (all on this machine, so they share one system clock).
 */
export const nowUs = (): number => Math.round((performance.timeOrigin + performance.now()) * 1000);

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** A seeded generator (mulberry32), so a run can be repeated with the same typing pattern */
export function makeRng(seed: number) {
    let a = seed >>> 0;
    const next = () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return {
        next,
        between: (lo: number, hi: number) => lo + next() * (hi - lo),
        int: (lo: number, hi: number) => Math.floor(lo + next() * (hi - lo + 1)),
        pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)],
        chance: (p: number) => next() < p,
    };
}
export type Rng = ReturnType<typeof makeRng>;

export interface Summary {
    n: number;
    min: number;
    p50: number;
    p90: number;
    p95: number;
    p99: number;
    max: number;
    mean: number;
}

const round = (x: number) => Math.round(x * 100) / 100;

/** Nearest-rank percentiles of a list of numbers (milliseconds, usually) */
export function summarize(values: ArrayLike<number>): Summary {
    const n = values.length;
    if (n === 0) return { n: 0, min: NaN, p50: NaN, p90: NaN, p95: NaN, p99: NaN, max: NaN, mean: NaN };
    const sorted = Float64Array.from(values as ArrayLike<number>).sort();
    const at = (p: number) => sorted[Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1))];
    let sum = 0;
    for (let i = 0; i < n; i++) sum += sorted[i];
    return { n, min: round(sorted[0]), p50: round(at(50)), p90: round(at(90)), p95: round(at(95)), p99: round(at(99)), max: round(sorted[n - 1]), mean: round(sum / n) };
}

export const sha1 = (text: string) => createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 16);

export const fmt = (x: number) => (Number.isFinite(x) ? String(round(x)) : 'n/a');

/** Runs async work over a list with a bounded number in flight */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i], i);
        }
    });
    await Promise.all(lanes);
    return results;
}

export const log = (...parts: unknown[]) => {
    const t = new Date().toISOString().slice(11, 19);
    console.log(`[${t}]`, ...parts);
};
