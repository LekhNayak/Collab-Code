// The terminal's run socket (/_/run?mode=run): one run at a time, its output as it arrives, and what the person
// types sent to the program's input.
//
// Client to server: {t:'start', code, language, stdin?, workspaceId?, path?}  {t:'stdin', data}  {t:'eof'}  {t:'kill'}
// Server to client: {t:'started', backend, interactive, runner?}  {t:'out', stream, data}  {t:'exit', result}  {t:'error', message}
//
// Exams don't use it: their runs go through POST /exam/:id/execute, which logs each one.

import type { WebSocket, RawData } from 'ws';
import { startStreamingRun, type StreamingRun } from '../executionService';
import { companionsForParams } from '../../routes/execution';

const RUNS_PER_MINUTE = 20; // as POST /execute/run/direct
const MAX_STDIN_MESSAGE = 64 * 1024;
const recentStarts = new Map<string, number[]>();

function allowStart(userId: string) {
    const now = Date.now();
    const starts = (recentStarts.get(userId) ?? []).filter(t => now - t < 60_000);
    if (starts.length >= RUNS_PER_MINUTE) {
        recentStarts.set(userId, starts);
        return false;
    }
    starts.push(now);
    recentStarts.set(userId, starts);
    return true;
}

// Forget people who stopped running code
setInterval(() => {
    const now = Date.now();
    for (const [userId, starts] of recentStarts) if (starts.every(t => now - t >= 60_000)) recentStarts.delete(userId);
}, 5 * 60_000).unref();

export function attachRunSocket(ws: WebSocket, userId: string) {
    let run: StreamingRun | null = null;
    let busy = false; // from "start" until "exit", including the wait for the program's files
    const send = (message: object) => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    };

    ws.on('message', async (raw: RawData) => {
        let message: any;
        try {
            message = JSON.parse(raw.toString());
        } catch {
            return;
        }
        switch (message?.t) {
            case 'start': {
                if (busy) return send({ t: 'error', message: 'A program is already running' });
                if (!allowStart(userId)) return send({ t: 'error', message: 'Execution rate limit reached. Please wait before running more code.' });
                const { code, language, stdin } = message;
                if (typeof code !== 'string' || typeof language !== 'string' || (stdin != null && typeof stdin !== 'string')) {
                    return send({ t: 'error', message: 'code and language are required' });
                }
                busy = true;
                const files = await companionsForParams(message, userId);
                if (ws.readyState !== ws.OPEN) return;
                const current: StreamingRun = startStreamingRun(
                    { code, language, stdin, files },
                    {
                        onStart: info => send({ t: 'started', ...info }),
                        onOutput: (stream, data) => send({ t: 'out', stream, data }),
                    },
                );
                run = current;
                const result = await current.result;
                run = null;
                busy = false;
                send({ t: 'exit', result });
                return;
            }
            case 'stdin':
                if (typeof message.data === 'string' && message.data.length <= MAX_STDIN_MESSAGE) run?.write(message.data);
                return;
            case 'eof':
                run?.end();
                return;
            case 'kill':
                run?.cancel();
                return;
        }
    });
    ws.on('close', () => run?.cancel());
}
