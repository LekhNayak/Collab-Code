// Wakes the API as soon as the app loads, and tells the UI when it's still waking up.
//
// The API runs on a free plan that sleeps after 15 idle minutes and takes up to a minute to start again.
// Pinging /healthz on load overlaps that start with the user's first clicks (login, picking a room), and
// /healthz never touches the database.
import { useSyncExternalStore } from 'react';
import { API_BASE } from './config';

export type ServerStatus = 'unknown' | 'waking' | 'up';

// Slower than this and the user is told what's going on
const SLOW_MS = 2500;
const GIVE_UP_MS = 3 * 60_000;

let status: ServerStatus = 'unknown';
const listeners = new Set<() => void>();

function set(next: ServerStatus) {
    if (status === next) return;
    status = next;
    listeners.forEach(l => l());
}

let started = false;

export function warmUpServer() {
    if (started) return;
    started = true;
    const begin = Date.now();
    const slow = setTimeout(() => set('waking'), SLOW_MS);

    const attempt = async (delay: number) => {
        try {
            const res = await fetch(`${API_BASE}/healthz`, { cache: 'no-store', signal: AbortSignal.timeout(70_000) });
            if (res.ok) {
                clearTimeout(slow);
                set('up');
                return;
            }
        } catch {
            // still starting, or offline: try again
        }
        if (Date.now() - begin > GIVE_UP_MS) {
            clearTimeout(slow);
            set('unknown'); // stop the banner; requests will show their own errors
            return;
        }
        setTimeout(() => void attempt(Math.min(delay * 2, 10_000)), delay);
    };
    void attempt(1000);
}

export function useServerStatus(): ServerStatus {
    return useSyncExternalStore(
        cb => {
            listeners.add(cb);
            return () => listeners.delete(cb);
        },
        () => status,
    );
}
