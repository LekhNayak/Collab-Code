// The events WebSocket: one per browser tab, carrying small "this changed" messages for the topics the page
// subscribed to (see hub.ts). Replaces pages asking the server every few seconds whether anything happened.
//
// Client → server   {"op":"sub","topic":"contest:<id>","ref":1}   {"op":"unsub","topic":...}   {"op":"ping"}
// Server → client   {"op":"ok","ref":1,"topic":...}               {"op":"err","ref":1,"topic":...,"code":403,"error":"..."}
//                   {"op":"msg","topic":...,"data":{...}}         {"op":"hb"} every 25 s   {"op":"pong"}
//
// Access is checked once, when subscribing; it mirrors the REST routes the page reloads from.
import type WebSocket from 'ws';
import prisma from '../db';
import { subscribe, unsubscribe, type Subscriber } from './hub';

export interface EventsUser {
    id: string;
    role?: string;
}

const HEARTBEAT_MS = 25_000; // browsers can't see WebSocket pings; this lets the client notice a dead link
const PING_MS = 30_000;      // and this lets the server drop connections whose other end is gone
const MAX_TOPICS = 20;

type Access = { key: string } | { code: number; error: string };

const isGuest = (user: EventsUser) => user.id.startsWith('guest-');

export async function topicAccess(topic: string, user: EventsUser): Promise<Access> {
    if (topic === 'user') return { key: `user:${user.id}` };
    const colon = topic.indexOf(':');
    const kind = colon > 0 ? topic.slice(0, colon) : '';
    const id = colon > 0 ? topic.slice(colon + 1) : '';
    if (!id || id.length > 100) return { code: 400, error: 'Unknown topic' };

    switch (kind) {
        case 'contest':
        case 'contest-admin': {
            const contest = await prisma.contest.findUnique({ where: { id }, select: { ownerId: true } });
            if (!contest) return { code: 404, error: 'Contest not found' };
            if (contest.ownerId === user.id) return { key: topic };
            if (kind === 'contest-admin') return { code: 403, error: 'Only the organizer can watch this' };
            const participant = await prisma.contestParticipant.findUnique({
                where: { contestId_userId: { contestId: id, userId: user.id } },
                select: { status: true },
            });
            if (!participant || participant.status === 'REMOVED') return { code: 403, error: 'Join the contest first' };
            return { key: topic };
        }
        case 'exam':
            // Same rule as the exam monitor's REST routes (requireRole('ADMIN'))
            if (isGuest(user) || user.role !== 'ADMIN') return { code: 403, error: 'Only admins can watch exams' };
            return { key: topic };
        default:
            return { code: 400, error: 'Unknown topic' };
    }
}

export function attachEvents(ws: WebSocket, user: EventsUser) {
    const subs = new Map<string, string>(); // client topic -> hub key
    let closed = false;
    let alive = true;

    const send = (frame: unknown) => {
        if (ws.readyState === 1) ws.send(JSON.stringify(frame));
    };
    const subscriber: Subscriber = { deliver: (topic, data) => send({ op: 'msg', topic, data }) };

    const heartbeat = setInterval(() => send({ op: 'hb' }), HEARTBEAT_MS);
    const pinger = setInterval(() => {
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
    }, PING_MS);
    heartbeat.unref();
    pinger.unref();
    ws.on('pong', () => { alive = true; });

    ws.on('message', async raw => {
        alive = true;
        let frame: { op?: string; topic?: unknown; ref?: unknown };
        try {
            frame = JSON.parse(String(raw));
        } catch {
            return;
        }
        const topic = typeof frame.topic === 'string' ? frame.topic : '';
        const ref = typeof frame.ref === 'number' ? frame.ref : undefined;

        if (frame.op === 'ping') return send({ op: 'pong' });

        if (frame.op === 'unsub') {
            const key = subs.get(topic);
            if (key) unsubscribe(key, subscriber);
            subs.delete(topic);
            return;
        }

        if (frame.op === 'sub') {
            if (subs.has(topic)) return send({ op: 'ok', ref, topic });
            if (subs.size >= MAX_TOPICS) return send({ op: 'err', ref, topic, code: 429, error: 'Too many topics' });
            let access: Access;
            try {
                access = await topicAccess(topic, user);
            } catch {
                return send({ op: 'err', ref, topic, code: 500, error: 'Could not check access' });
            }
            if (closed) return;
            if ('error' in access) return send({ op: 'err', ref, topic, code: access.code, error: access.error });
            subscribe(access.key, subscriber, topic);
            subs.set(topic, access.key);
            send({ op: 'ok', ref, topic });
        }
    });

    ws.on('close', () => {
        closed = true;
        clearInterval(heartbeat);
        clearInterval(pinger);
        subs.forEach(key => unsubscribe(key, subscriber));
        subs.clear();
    });
    ws.on('error', () => {});
}
