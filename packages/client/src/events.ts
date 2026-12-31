// One WebSocket per tab for "this changed" notifications (server: packages/server/src/events/socket.ts).
//
// Pages subscribe to topics — `user`, `contest:<id>`, `contest-admin:<id>`, `exam:<id>` — and reload the part
// that changed with the GET they already use. Each time a subscription is confirmed (first time and after every
// reconnect) the page's `onReady` runs, so anything missed while disconnected is picked up by reloading once.
// While a topic isn't live (server unreachable, or an older server without events) pages fall back to polling.
import { useEffect, useRef, useState } from 'react';
import type { SubmissionDetail } from './contestApi';
import { WS_BASE } from './config';

// What the server sends on a topic (packages/server/src/events/notify.ts)
export type EventMessage =
    | { type: 'submission'; contestId: string; id: string; status: string; submission?: SubmissionDetail }
    | { type: 'contest-status'; contestId: string; status: string }
    | { type: 'exam-status'; examId: string; blocked: boolean; removed: boolean; reason?: string | null }
    | { type: 'contest' }
    | { type: 'leaderboard' }
    | { type: 'changed'; what?: string[] };

type Listener = (data: EventMessage) => void;

interface Frame {
    op?: string;
    topic?: unknown;
    data?: EventMessage;
    code?: number;
    error?: string;
}

interface TopicState {
    listeners: Set<Listener>;
    ready: Set<() => void>;
    live: Set<(live: boolean) => void>;
    isLive: boolean;
    refused: boolean; // the server said no (not allowed, unknown): don't ask again on reconnect
}

const RECONNECT_MAX_MS = 15_000;
const SILENCE_MS = 60_000; // the server sends a heartbeat every 25 s; this much silence means the link is dead
const CLOSE_GRACE_MS = 5_000; // keep the socket a moment after the last topic goes, for route changes

class EventsClient {
    private ws: WebSocket | null = null;
    private topics = new Map<string, TopicState>();
    private refs = new Map<number, string>();
    private nextRef = 0;
    private tries = 0;
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    private watchdog: ReturnType<typeof setInterval> | null = null;
    private lastMessage = 0;
    private stopped = false;

    subscribe(topic: string, onMessage: Listener, onReady?: () => void, onLive?: (live: boolean) => void): () => void {
        let state = this.topics.get(topic);
        if (!state) {
            state = { listeners: new Set(), ready: new Set(), live: new Set(), isLive: false, refused: false };
            this.topics.set(topic, state);
            this.sendSub(topic);
        } else if (state.isLive) {
            onReady?.();
        }
        state.listeners.add(onMessage);
        if (onReady) state.ready.add(onReady);
        if (onLive) {
            state.live.add(onLive);
            onLive(state.isLive);
        }
        if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        this.ensureConnected();

        return () => {
            const s = this.topics.get(topic);
            if (!s) return;
            s.listeners.delete(onMessage);
            if (onReady) s.ready.delete(onReady);
            if (onLive) s.live.delete(onLive);
            if (s.listeners.size === 0) {
                this.topics.delete(topic);
                this.send({ op: 'unsub', topic });
            }
            if (this.topics.size === 0 && !this.idleTimer) {
                this.idleTimer = setTimeout(() => {
                    this.idleTimer = null;
                    if (this.topics.size === 0) this.close();
                }, CLOSE_GRACE_MS);
            }
        };
    }

    private ensureConnected() {
        if (this.stopped || this.ws || this.reconnectTimer) return;
        const token = localStorage.getItem('token');
        if (!token) return;
        // "/_/events" can't be mistaken for a room id, so an older server refuses it instead of opening a document
        const ws = new WebSocket(`${WS_BASE}/_/events?mode=events&token=${encodeURIComponent(token)}`);
        this.ws = ws;

        ws.onopen = () => {
            this.tries = 0;
            this.lastMessage = Date.now();
            this.topics.forEach((_s, topic) => this.sendSub(topic));
            this.watchdog = setInterval(() => {
                if (Date.now() - this.lastMessage > SILENCE_MS) ws.close();
            }, 10_000);
        };
        ws.onmessage = event => {
            this.lastMessage = Date.now();
            let frame: Frame;
            try {
                frame = JSON.parse(event.data);
            } catch {
                return;
            }
            const state = typeof frame.topic === 'string' ? this.topics.get(frame.topic) : undefined;
            if (frame.op === 'msg' && frame.data) {
                const data = frame.data;
                state?.listeners.forEach(l => l(data));
            } else if (frame.op === 'ok' && state) {
                this.setLive(state, true);
                state.ready.forEach(r => r());
            } else if (frame.op === 'err' && state) {
                state.refused = true;
                this.setLive(state, false);
                if (frame.code !== 403) console.warn(`[events] ${frame.topic}: ${frame.error}`);
            }
        };
        ws.onclose = event => {
            if (this.watchdog) clearInterval(this.watchdog);
            this.watchdog = null;
            this.ws = null;
            this.topics.forEach(s => this.setLive(s, false));
            if (this.stopped || this.topics.size === 0) return;
            if (event.code === 4401) return; // the token was refused; a new login starts over
            const delay = Math.min(1000 * 2 ** this.tries++, RECONNECT_MAX_MS);
            this.reconnectTimer = setTimeout(() => {
                this.reconnectTimer = null;
                this.ensureConnected();
            }, delay);
        };
    }

    private setLive(state: TopicState, live: boolean) {
        if (state.isLive === live) return;
        state.isLive = live;
        state.live.forEach(l => l(live));
    }

    private sendSub(topic: string) {
        const state = this.topics.get(topic);
        if (!state || state.refused) return;
        const ref = ++this.nextRef;
        this.refs.set(ref, topic);
        this.send({ op: 'sub', topic, ref });
    }

    private send(frame: unknown) {
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(frame));
    }

    private close() {
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this.ws?.close();
        this.ws = null;
    }
}

const client = new EventsClient();

/**
 * Follows a topic while the component is mounted (pass null to follow nothing).
 * `onMessage` gets each notification; `onReady` runs whenever the subscription is (re)confirmed, which is the
 * moment to reload what the page shows. Returns whether the topic is live: while it isn't, poll instead.
 */
export function useEventTopic(topic: string | null, onMessage: Listener, onReady?: () => void): boolean {
    const [live, setLive] = useState(false);
    const handlers = useRef({ onMessage, onReady });
    useEffect(() => {
        handlers.current = { onMessage, onReady };
    });

    useEffect(() => {
        if (!topic) return;
        const unsubscribe = client.subscribe(
            topic,
            data => handlers.current.onMessage(data),
            () => handlers.current.onReady?.(),
            setLive,
        );
        return () => {
            unsubscribe();
            setLive(false);
        };
    }, [topic]);

    return topic ? live : false;
}
