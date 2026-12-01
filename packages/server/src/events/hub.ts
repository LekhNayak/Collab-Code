// Topics that browsers subscribe to over the events WebSocket (events/socket.ts), and publishing to them.
//
// Messages only say *what changed*; pages then reload that part with the GET they already use. That keeps
// one source of truth for every payload, and a client that missed a message (reconnecting) just reloads.
//
// Topic keys (server side):
//   user:<userId>             things about this person: their submission moved, they were blocked or unblocked
//   contest:<contestId>       the contest changed (start, end, settings) or its leaderboard did
//   contest-admin:<contestId> the organizer's monitor: submissions, participants, events
//   exam:<examId>             the exam monitor: logs and sessions
//
// Publishing never touches the database; with nobody subscribed it costs nothing.

export interface Subscriber {
    // `topic` is the name the client subscribed with (for `user:<id>` that's just "user")
    deliver(topic: string, data: unknown): void;
}

const topics = new Map<string, Map<Subscriber, string>>();

export function subscribe(key: string, subscriber: Subscriber, clientTopic: string) {
    let subs = topics.get(key);
    if (!subs) topics.set(key, (subs = new Map()));
    subs.set(subscriber, clientTopic);
}

export function unsubscribe(key: string, subscriber: Subscriber) {
    const subs = topics.get(key);
    if (!subs) return;
    subs.delete(subscriber);
    if (subs.size === 0) topics.delete(key);
}

export function publish(key: string, data: unknown) {
    topics.get(key)?.forEach((clientTopic, subscriber) => subscriber.deliver(clientTopic, data));
}

export const hasSubscribers = (key: string) => (topics.get(key)?.size ?? 0) > 0;
export const subscriberCount = () => [...topics.values()].reduce((n, s) => n + s.size, 0);
