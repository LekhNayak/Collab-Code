// A small HTTP client for the REST calls the app itself makes (init a workspace, open a file, flush).

import type { Config } from './config.ts';
import { sleep } from './util.ts';

export interface HttpResult {
    status: number;
    json: any;
    ms: number;
}

/** One request; waits and retries when the server's rate limiter says 429 */
export async function http(
    cfg: Pick<Config, 'apiUrl'>,
    token: string | null,
    method: string,
    path: string,
    body?: unknown,
    opts: { timeoutMs?: number; retries?: number } = {},
): Promise<HttpResult> {
    const retries = opts.retries ?? 3;
    for (let attempt = 0; ; attempt++) {
        const started = performance.now();
        let res: Response;
        try {
            res = await fetch(cfg.apiUrl + path, {
                method,
                headers: {
                    ...(token ? { Authorization: `Bearer ${token}` } : {}),
                    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                },
                body: body !== undefined ? JSON.stringify(body) : undefined,
                signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
            });
        } catch (err: any) {
            if (attempt < retries) {
                await sleep(500 * (attempt + 1));
                continue;
            }
            return { status: 0, json: { error: String(err?.cause?.code ?? err?.name ?? err) }, ms: performance.now() - started };
        }
        const text = await res.text();
        let json: any = null;
        try {
            json = text ? JSON.parse(text) : null;
        } catch {
            json = { raw: text.slice(0, 200) };
        }
        if (res.status === 429 && attempt < retries) {
            await sleep((Number(res.headers.get('retry-after')) || 5) * 1000);
            continue;
        }
        return { status: res.status, json, ms: performance.now() - started };
    }
}

/** Waits until /healthz answers (a free Render instance takes up to a minute to wake) */
export async function waitHealthy(cfg: Pick<Config, 'apiUrl'>, maxMs = 120_000): Promise<number> {
    const started = performance.now();
    while (performance.now() - started < maxMs) {
        const r = await http(cfg, null, 'GET', '/healthz', undefined, { timeoutMs: 15_000, retries: 0 });
        if (r.status === 200) return Math.round(performance.now() - started);
        await sleep(1500);
    }
    throw new Error(`The server at ${cfg.apiUrl} did not answer /healthz within ${maxMs / 1000} s`);
}

/** Round trips to /healthz on one kept-alive connection: network plus the server's smallest possible work */
export async function measureRtt(cfg: Pick<Config, 'apiUrl'>, samples = 25): Promise<number[]> {
    const out: number[] = [];
    for (let i = 0; i < samples; i++) {
        const r = await http(cfg, null, 'GET', '/healthz', undefined, { timeoutMs: 10_000, retries: 0 });
        if (r.status === 200) out.push(r.ms);
        await sleep(100);
    }
    return out;
}
