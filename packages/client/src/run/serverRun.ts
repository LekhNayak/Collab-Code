// A run on the server through its run socket: output arrives as the program prints it, and when a runner agent
// runs it, what the person types goes to the program's input. Without a runner the server runs it on Piston or
// Wandbox and the output arrives at the end; the messages are the same.

import type { ExecutionResult, RunSource } from '../api';
import { WS_BASE } from '../config';

const OPEN_TIMEOUT_MS = 10_000;

// The socket couldn't be opened: run over HTTP instead
export class RunSocketUnavailable extends Error {}

export interface ServerRunHooks {
    onStart?: (info: { backend: string; interactive: boolean; runner?: string }) => void;
    onOutput: (stream: 'stdout' | 'stderr', data: string) => void;
}

export interface ServerRun {
    result: Promise<ExecutionResult>;
    write(data: string): void;
    end(): void;
    kill(): void;
}

export function runOnServer(
    request: { code: string; language: string; stdin?: string; source?: RunSource },
    hooks: ServerRunHooks,
): ServerRun {
    const token = localStorage.getItem('token') ?? '';
    const ws = new WebSocket(`${WS_BASE}/_/run?mode=run&token=${encodeURIComponent(token)}`);
    const send = (message: object) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    };

    const result = new Promise<ExecutionResult>((resolve, reject) => {
        let opened = false;
        let finished = false;
        const openTimer = setTimeout(() => {
            if (!opened) {
                finished = true;
                ws.close();
                reject(new RunSocketUnavailable('The server took too long to answer'));
            }
        }, OPEN_TIMEOUT_MS);

        ws.onopen = () => {
            opened = true;
            clearTimeout(openTimer);
            send({ t: 'start', code: request.code, language: request.language, stdin: request.stdin, ...request.source });
        };
        ws.onmessage = event => {
            let message: {
                t?: string; stream?: string; data?: unknown; result?: ExecutionResult; message?: string;
                backend?: string; interactive?: boolean; runner?: string;
            };
            try {
                message = JSON.parse(event.data);
            } catch {
                return;
            }
            switch (message.t) {
                case 'started':
                    hooks.onStart?.({ backend: String(message.backend), interactive: !!message.interactive, runner: message.runner });
                    break;
                case 'out':
                    hooks.onOutput(message.stream === 'stderr' ? 'stderr' : 'stdout', String(message.data ?? ''));
                    break;
                case 'exit':
                    finished = true;
                    resolve(message.result ?? { jobId: 'stream', status: 'failed', error: 'No result' });
                    ws.close();
                    break;
                case 'error':
                    finished = true;
                    reject(new Error(message.message || 'The run failed'));
                    ws.close();
                    break;
            }
        };
        ws.onclose = event => {
            clearTimeout(openTimer);
            if (finished) return;
            finished = true;
            // Never opened (an older server without the run socket, a refused token, a proxy): HTTP still works
            if (!opened || event.code === 4401) reject(new RunSocketUnavailable('The run socket is not available'));
            else reject(new Error('Lost the connection to the server while the program ran'));
        };
    });

    return {
        result,
        write: data => send({ t: 'stdin', data }),
        end: () => send({ t: 'eof' }),
        kill: () => send({ t: 'kill' }),
    };
}
