// What the rest of the server calls when something changes. Bursts (a judge saving after every test, a whole
// class joining an exam) are merged into one message per topic within a short window, so a monitor reloads
// once instead of fifty times.
import { hasSubscribers, publish } from './hub';

const pending = new Map<string, { timer: NodeJS.Timeout; what: Set<string> }>();

function debounced(key: string, ms: number, what: string, build: (what: string[]) => unknown) {
    if (!hasSubscribers(key)) return;
    const entry = pending.get(key);
    if (entry) {
        entry.what.add(what);
        return;
    }
    const timer = setTimeout(() => {
        const current = pending.get(key);
        pending.delete(key);
        publish(key, build([...(current?.what ?? [what])]));
    }, ms);
    timer.unref();
    pending.set(key, { timer, what: new Set([what]) });
}

// ── Contests ────────────────────────────────────────────────────────────────

const ADMIN_MS = 1000;
const LEADERBOARD_MS = 3000;

/** The organizer's monitor should reload: `what` is submissions, participants, events, leaderboard or contest */
export function contestAdminChanged(contestId: string, what: string) {
    debounced(`contest-admin:${contestId}`, ADMIN_MS, what, list => ({ type: 'changed', what: list }));
}

/** Standings changed: participants with the leaderboard open reload it */
export function leaderboardChanged(contestId: string) {
    debounced(`contest:${contestId}`, LEADERBOARD_MS, 'leaderboard', () => ({ type: 'leaderboard' }));
    contestAdminChanged(contestId, 'leaderboard');
}

/** The contest itself changed (started, ended, rescheduled, settings): reload it right away */
export function contestChanged(contestId: string) {
    publish(`contest:${contestId}`, { type: 'contest' });
    contestAdminChanged(contestId, 'contest');
}

// ── Exams ───────────────────────────────────────────────────────────────────

const EXAM_MS = 1000;

/** The exam monitor should reload its logs and sessions */
export function examChanged(examId: string) {
    debounced(`exam:${examId}`, EXAM_MS, 'changed', () => ({ type: 'changed' }));
}

// ── One person ──────────────────────────────────────────────────────────────

export type UserEvent =
    // `submission` comes with the final status, so the page needn't ask for it
    | { type: 'submission'; contestId: string; id: string; status: string; submission?: object }
    | { type: 'contest-status'; contestId: string; status: string }
    | { type: 'exam-status'; examId: string; blocked: boolean; removed: boolean; reason?: string | null };

export function notifyUser(userId: string, event: UserEvent) {
    publish(`user:${userId}`, event);
}
