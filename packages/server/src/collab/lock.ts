// Per-workspace ordering.
//
// withLock: a mutex for the disk and the live document. Every disk operation on a workspace (autosave writing
// files, opening a file into the live doc, REST file and git operations, restores) runs through it, so for example
// a page reload can't load a file from disk while the previous connection's final save is still writing it.
// Not re-entrant: code running inside withLock must not call withLock for the same workspace.
//
// inDbOrder: a queue for the workspace's database writes. Autosave hands its writes to it after releasing the
// lock (so a slow or sleeping database no longer holds up every request on the workspace), and REST operations
// queue behind them, so writes land in the order they happened: an autosave still in flight can't re-create a
// file that was deleted after it.

const LOCK_WAIT_MS = Number(process.env.WORKSPACE_LOCK_WAIT_MS) || 60_000;

export class LockTimeoutError extends Error {
    constructor(ws: string) {
        super(`The workspace ${ws} is busy; try again in a moment`);
    }
}

const locks = new Map<string, Promise<unknown>>();

export function withLock<T>(ws: string, fn: () => Promise<T> | T, waitMs = LOCK_WAIT_MS): Promise<T> {
    const before = (locks.get(ws) ?? Promise.resolve()).catch(() => {});
    let gaveUp = false;
    const result = new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            gaveUp = true;
            reject(new LockTimeoutError(ws));
        }, waitMs);
        timer.unref?.();
        before.then(() => {
            clearTimeout(timer);
            if (gaveUp) return; // the caller stopped waiting: don't run
            Promise.resolve().then(fn).then(resolve, reject);
        });
    });
    // The next holder waits for this one to finish, or, if it gave up waiting, for the one before it
    const tail: Promise<unknown> = before.then(() => (gaveUp ? undefined : result.catch(() => {})));
    locks.set(ws, tail);
    tail.then(() => {
        if (locks.get(ws) === tail) locks.delete(ws);
    });
    return result;
}

const dbQueues = new Map<string, Promise<unknown>>();

export function inDbOrder<T>(ws: string, fn: () => Promise<T> | T): Promise<T> {
    const before = (dbQueues.get(ws) ?? Promise.resolve()).catch(() => {});
    const next = before.then(fn);
    const tail = next.catch(() => {});
    dbQueues.set(ws, tail);
    tail.then(() => {
        if (dbQueues.get(ws) === tail) dbQueues.delete(ws);
    });
    return next;
}

/** Resolves once every queued database write has finished (shutdown) */
export const dbWritesDrained = () => Promise.all([...dbQueues.values()]).then(() => undefined);
