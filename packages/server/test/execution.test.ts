import http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { GateFullError, RateGate, parseHeaderList, pickPistonRuntime, validateExecution } from '../src/services/executionService';

describe('RateGate', () => {
    it('gives judging its reserved share of a minute, then serves interactive runs first', async () => {
        let now = 0;
        const gate = new RateGate(3, 1, Infinity, () => now);
        const order: string[] = [];
        const take = (name: string, priority: number) => gate.acquire(priority).then(() => { order.push(name); });

        gate.saturate(); // this minute is used up (e.g. a 429)
        const pending = [take('j1', 1), take('j2', 1), take('i1', 0), take('i2', 0)];
        await new Promise(r => setImmediate(r));
        expect(order).toEqual([]);

        // Next minute, 3 slots: one is reserved for the waiting judge run, the rest go by priority
        now = 61_000;
        (gate as any).drain();
        await new Promise(r => setImmediate(r));
        expect(order).toEqual(['j1', 'i1', 'i2']);

        // j2 gets the following minute rather than waiting behind every interactive run forever
        now = 122_000;
        (gate as any).drain();
        await Promise.all(pending);
        expect(order).toEqual(['j1', 'i1', 'i2', 'j2']);
    });

    it('drops a waiter whose request was cancelled, without spending a slot', async () => {
        let now = 0;
        const gate = new RateGate(1, 0, Infinity, () => now);
        await gate.acquire(0);
        const controller = new AbortController();
        const cancelled = gate.acquire(0, controller.signal);
        const next = gate.acquire(0);
        controller.abort();
        await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
        expect(gate.queued).toBe(1);
        now = 61_000;
        (gate as any).drain();
        await next; // got the slot the cancelled request would have used
    });

    it('refuses interactive runs beyond the waiting limit instead of queuing for minutes', async () => {
        const gate = new RateGate(1, 0, 2, () => 0);
        await gate.acquire(0);
        void gate.acquire(0);
        void gate.acquire(0);
        await expect(gate.acquire(0)).rejects.toBeInstanceOf(GateFullError);
        // judging is never refused: its concurrency is bounded elsewhere
        void gate.acquire(1);
        expect(gate.queued).toBe(3);
    });
});

describe('request validation', () => {
    it('rejects unknown languages and oversized code or input', () => {
        expect(validateExecution({ code: 'x', language: 'cobol' })).toMatch(/Unsupported language/);
        expect(validateExecution({ code: 'x'.repeat(300 * 1024), language: 'python' })).toMatch(/too large/);
        expect(validateExecution({ code: 'x', language: 'python', stdin: 'x'.repeat(2 * 1024 * 1024) })).toMatch(/Input is too large/);
        expect(validateExecution({ code: 'print(1)', language: 'python', stdin: '' })).toBeNull();
    });
});

describe('Piston configuration', () => {
    it('parses extra headers as JSON or as "Name: value" pairs', () => {
        expect(parseHeaderList('{"Authorization":"Bearer x","X-N":1}')).toEqual({ Authorization: 'Bearer x', 'X-N': '1' });
        expect(parseHeaderList('bypass-tunnel-reminder: 1; X-Key: a:b')).toEqual({ 'bypass-tunnel-reminder': '1', 'X-Key': 'a:b' });
        expect(parseHeaderList(undefined)).toEqual({});
    });

    it('uses the newest installed runtime, matching aliases, else the pinned version', () => {
        const runtimes = [
            { language: 'python', version: '3.9.4', aliases: ['py'] },
            { language: 'python', version: '3.12.0', aliases: ['py'] },
            { language: 'c++', version: '10.2.0', aliases: ['cpp', 'g++'] },
        ];
        expect(pickPistonRuntime(runtimes, { language: 'python', version: '3.10.0' })).toEqual({ language: 'python', version: '3.12.0' });
        expect(pickPistonRuntime(runtimes, { language: 'cpp', version: '1' })).toEqual({ language: 'c++', version: '10.2.0' });
        expect(pickPistonRuntime(runtimes, { language: 'rust', version: '1.68.2' })).toEqual({ language: 'rust', version: '1.68.2' });
    });
});

// A stand-in for a self-hosted Piston reached through ngrok's free plan: without the skip header it answers
// API calls with an HTML warning page, like ngrok does.
describe('Piston behind a tunnel', () => {
    let server: http.Server;
    let url: string;
    const seen: Array<{ path: string; headers: http.IncomingHttpHeaders; body: any }> = [];

    beforeAll(async () => {
        server = http.createServer((req, res) => {
            let raw = '';
            req.on('data', c => (raw += c));
            req.on('end', () => {
                seen.push({ path: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : null });
                if (!req.headers['ngrok-skip-browser-warning']) {
                    res.writeHead(200, { 'Content-Type': 'text/html' });
                    return res.end('<!DOCTYPE html><html>You are about to visit…</html>');
                }
                res.setHeader('Content-Type', 'application/json');
                if (req.url === '/api/v2/runtimes') {
                    return res.end(JSON.stringify([{ language: 'python', version: '3.12.0', aliases: ['py'] }]));
                }
                if (req.url === '/api/v2/execute') {
                    const body = JSON.parse(raw);
                    if (body.version !== '3.12.0') {
                        res.statusCode = 400;
                        return res.end(JSON.stringify({ message: `${body.language}-${body.version} runtime is unknown` }));
                    }
                    return res.end(JSON.stringify({ run: { stdout: `ran: ${body.stdin}`, stderr: '', code: 0 } }));
                }
                res.statusCode = 404;
                res.end('{}');
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v2`;
    });

    afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

    it('runs code with only PISTON_URL set: discovers the runtime and sends the tunnel headers', async () => {
        process.env.PISTON_URL = url;
        process.env.PISTON_HEADERS = 'X-Extra: yes';
        vi.resetModules();
        const exec = await import('../src/services/executionService');

        const result = await exec.executeDirectly({ code: 'print(input())', language: 'python', stdin: 'hi' });
        expect(result.status).toBe('completed');
        expect(result.stdout).toBe('ran: hi');

        const execute = seen.find(s => s.path === '/api/v2/execute')!;
        expect(execute.body.version).toBe('3.12.0'); // not the pinned 3.10.0
        expect(execute.headers['x-extra']).toBe('yes');
        expect(seen.some(s => s.path === '/api/v2/runtimes')).toBe(true);

        delete process.env.PISTON_URL;
        delete process.env.PISTON_HEADERS;
        vi.resetModules();
    });
});
