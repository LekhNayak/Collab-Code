// The orchestrator's handle on the worker threads: spawn them, send a command to all, collect every reply.

import { Worker } from 'node:worker_threads';
import type { Model, Snapshot, UserSpec } from './vuser.ts';

interface Pending {
    resolve: (value: any) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

export interface Reply {
    ok: boolean;
    error?: string;
    [key: string]: any;
}

export class Cluster {
    private readonly workers: Worker[] = [];
    private readonly pending = new Map<number, Pending>();
    private nextId = 1;
    readonly size: number;

    constructor(specs: UserSpec[], model: Model, urls: { apiUrl: string; wsUrl: string }, workerCount: number) {
        // Round robin, so a room's people are spread across threads and every thread gets a similar load
        const lanes: UserSpec[][] = Array.from({ length: workerCount }, () => []);
        specs.forEach((spec, i) => lanes[i % workerCount].push(spec));
        lanes.forEach((lane, workerIndex) => {
            if (lane.length === 0) return;
            const worker = new Worker(new URL('./worker.ts', import.meta.url), { workerData: { specs: lane, model, urls, workerIndex } });
            worker.on('message', (msg: any) => {
                const entry = this.pending.get(msg.id);
                if (!entry) return;
                // Replies are keyed by command id and worker; collected in request()
                entry.resolve(msg);
            });
            worker.on('error', err => console.error(`[load] worker ${workerIndex} crashed:`, err));
            this.workers.push(worker);
        });
        this.size = this.workers.length;
    }

    /** Sends one command to every worker and resolves with all replies (in worker order) */
    request(cmd: string, args: Record<string, unknown> = {}, timeoutMs = 120_000): Promise<Reply[]> {
        return Promise.all(
            this.workers.map(
                worker =>
                    new Promise<Reply>((resolve, reject) => {
                        const id = this.nextId++;
                        const timer = setTimeout(() => {
                            this.pending.delete(id);
                            reject(new Error(`worker did not answer "${cmd}" within ${timeoutMs / 1000} s`));
                        }, timeoutMs);
                        this.pending.set(id, {
                            resolve: (msg: Reply) => {
                                clearTimeout(timer);
                                this.pending.delete(id);
                                if (!msg.ok) reject(new Error(`"${cmd}" failed in a worker: ${msg.error}`));
                                else resolve(msg);
                            },
                            reject,
                            timer,
                        });
                        worker.postMessage({ id, cmd, ...args });
                    }),
            ),
        );
    }

    private closed = false;

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        try {
            await this.request('close', {}, 15_000);
        } catch {
            /* terminate below */
        }
        await Promise.all(this.workers.map(w => w.terminate()));
    }
}

export type { Snapshot };
