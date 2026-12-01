import { useEffect, useRef } from 'react';

// Calls `fn` every `ms` while the page is visible, and once right away when it becomes visible again.
// A monitor left open in a background tab no longer keeps querying the server (and its database) all day.
export function useVisibleInterval(fn: () => void, ms: number, enabled = true) {
    const latest = useRef(fn);
    useEffect(() => {
        latest.current = fn;
    });

    useEffect(() => {
        if (!enabled) return;
        const runIfVisible = () => {
            if (document.visibilityState === 'visible') latest.current();
        };
        const timer = setInterval(runIfVisible, ms);
        document.addEventListener('visibilitychange', runIfVisible);
        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', runIfVisible);
        };
    }, [ms, enabled]);
}
