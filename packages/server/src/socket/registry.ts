// Live document sockets of exam students and contest participants, so a block, removal or the end of a
// contest applies to connections that are already open instead of only to the next one.
//
// Keys: exam:<examId>:<userId>  and  contest:<contestId>:<userId>
// Only the person's own document sockets are registered; monitors are separate read-only connections.

import type WebSocket from 'ws';

type DocSocket = WebSocket & { readOnly?: boolean };

const sockets = new Map<string, Set<DocSocket>>();

export const examKey = (examId: string, userId: string) => `exam:${examId}:${userId}`;
export const contestKey = (contestId: string, userId: string) => `contest:${contestId}:${userId}`;

export function registerDocSocket(key: string, ws: DocSocket) {
    let set = sockets.get(key);
    if (!set) sockets.set(key, (set = new Set()));
    set.add(ws);
    ws.on('close', () => {
        set!.delete(ws);
        if (set!.size === 0 && sockets.get(key) === set) sockets.delete(key);
    });
}

function each(prefixOrKey: string, exact: boolean, fn: (ws: DocSocket) => void) {
    if (exact) {
        sockets.get(prefixOrKey)?.forEach(fn);
        return;
    }
    for (const [key, set] of sockets) if (key.startsWith(prefixOrKey)) set.forEach(fn);
}

// Read-only sockets keep receiving the document (the person still sees their code) but their edits are dropped
export function setReadOnly(key: string, readOnly: boolean) {
    each(key, true, ws => { ws.readOnly = readOnly; });
}

export function setReadOnlyForPrefix(prefix: string, readOnly: boolean) {
    each(prefix, false, ws => { ws.readOnly = readOnly; });
}

export function closeSockets(key: string, code: number, reason: string) {
    each(key, true, ws => ws.close(code, reason));
}

// The end of a live contest: every participant's open document becomes read-only on time.
const contestEndTimers = new Map<string, NodeJS.Timeout>();
const MAX_TIMER_MS = 2 ** 31 - 1;

export function armContestEnd(contestId: string, endsAt: Date | null) {
    const existing = contestEndTimers.get(contestId);
    if (existing) clearTimeout(existing);
    contestEndTimers.delete(contestId);
    if (!endsAt) return;
    const delay = endsAt.getTime() - Date.now();
    if (delay <= 0) {
        setReadOnlyForPrefix(`contest:${contestId}:`, true);
        return;
    }
    if (delay > MAX_TIMER_MS) return; // armed again by the next connection, closer to the end
    const timer = setTimeout(() => {
        contestEndTimers.delete(contestId);
        setReadOnlyForPrefix(`contest:${contestId}:`, true);
    }, delay);
    timer.unref();
    contestEndTimers.set(contestId, timer);
}

export const registrySize = () => [...sockets.values()].reduce((n, s) => n + s.size, 0);

// Read-only view of a person's open document sockets (diagnostics and tests)
export const socketsFor = (key: string): ReadonlyArray<{ readOnly?: boolean }> => [...(sockets.get(key) ?? [])];
