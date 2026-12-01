// The editor's cursor position, outside React state. It changes on every keystroke and cursor move, and
// only the status bar shows it: subscribing just there keeps the rest of the IDE from re-rendering each time.
import { useSyncExternalStore } from 'react';

export interface CursorPos {
    line: number;
    column: number;
}

export interface CursorStore {
    set(line: number, column: number): void;
    get(): CursorPos;
    subscribe(listener: () => void): () => void;
}

export function createCursorStore(): CursorStore {
    let pos: CursorPos = { line: 1, column: 1 };
    const listeners = new Set<() => void>();
    return {
        set(line, column) {
            if (pos.line === line && pos.column === column) return;
            pos = { line, column };
            listeners.forEach(l => l());
        },
        get: () => pos,
        subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
}

export const useCursorPos = (store: CursorStore) => useSyncExternalStore(store.subscribe, store.get);
