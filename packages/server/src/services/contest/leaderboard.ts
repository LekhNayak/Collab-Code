// Contest standings. A participant's score for a problem is their best finished submission; the total is
// the sum. Ties go to whoever reached their current total first (by submission time, so judge delays
// never change the order).

import prisma from '../../db';
import { leaderboardChanged } from '../../events/notify';

export interface LeaderboardRow {
    rank: number;
    userId: string;
    username: string;
    status: string;
    total: number;
    reachedAt: string | null;
    problems: Record<string, { score: number; at: string }>; // by problem id
}

interface RawRow {
    userId: string;
    username: string;
    status: string;
    total: number | null;
    reachedAt: Date | null;
    problems: Record<string, { score: number; at: string }> | null;
}

const CACHE_MS = 5000;
const cache = new Map<string, { at: number; rows: LeaderboardRow[] }>();
// One computation per contest at a time: requests arriving together (a contest starting, everyone's
// leaderboard reloading after a change notification) share it
const inFlight = new Map<string, { generation: number; rows: Promise<LeaderboardRow[]> }>();
const generations = new Map<string, number>();

// Called wherever the standings may have changed; open leaderboards are told to reload (events/notify.ts)
export function invalidateLeaderboard(contestId: string) {
    cache.delete(contestId);
    generations.set(contestId, (generations.get(contestId) ?? 0) + 1);
    leaderboardChanged(contestId);
}

export function getLeaderboard(contest: { id: string; endsAt: Date | null }): Promise<LeaderboardRow[]> {
    const cached = cache.get(contest.id);
    if (cached && Date.now() - cached.at < CACHE_MS) return Promise.resolve(cached.rows);
    const generation = generations.get(contest.id) ?? 0;
    const running = inFlight.get(contest.id);
    // A computation that started before the latest change might miss it: don't share that one
    if (running && running.generation === generation) return running.rows;

    const rows = computeLeaderboard(contest).then(result => {
        // Cache only if nothing changed while computing
        if ((generations.get(contest.id) ?? 0) === generation) cache.set(contest.id, { at: Date.now(), rows: result });
        return result;
    }).finally(() => {
        if (inFlight.get(contest.id)?.rows === rows) inFlight.delete(contest.id);
    });
    inFlight.set(contest.id, { generation, rows });
    return rows;
}

async function computeLeaderboard(contest: { id: string; endsAt: Date | null }): Promise<LeaderboardRow[]> {

    // Submissions made after the end (allowed for nobody but the organizer) never count
    const endsAt = contest.endsAt ?? new Date('9999-12-31');
    const raw = await prisma.$queryRaw<RawRow[]>`
        WITH best AS (
            SELECT DISTINCT ON (s."userId", s."problemId") s."userId", s."problemId", s.score, s."createdAt"
            FROM "Submission" s
            WHERE s."contestId" = ${contest.id} AND s.status = 'DONE' AND s."createdAt" < ${endsAt}
            ORDER BY s."userId", s."problemId", s.score DESC, s."createdAt" ASC
        )
        SELECT p."userId", u.username, p.status::text AS status,
               COALESCE(SUM(b.score), 0)::float8 AS total,
               MAX(b."createdAt") FILTER (WHERE b.score > 0) AS "reachedAt",
               COALESCE(
                   json_object_agg(b."problemId", json_build_object('score', b.score, 'at', b."createdAt"))
                       FILTER (WHERE b."problemId" IS NOT NULL),
                   '{}'
               ) AS problems
        FROM "ContestParticipant" p
        JOIN "User" u ON u.id = p."userId"
        LEFT JOIN best b ON b."userId" = p."userId"
        WHERE p."contestId" = ${contest.id} AND p.status <> 'REMOVED'
        GROUP BY p."userId", u.username, p.status
        ORDER BY total DESC, "reachedAt" ASC NULLS LAST, u.username ASC`;

    let rank = 0;
    let previous: RawRow | null = null;
    const rows = raw.map((row, i) => {
        const total = Number(row.total ?? 0);
        // Equal total and equal time share a rank
        const tied = previous && Number(previous.total ?? 0) === total
            && (previous.reachedAt?.getTime() ?? null) === (row.reachedAt?.getTime() ?? null);
        if (!tied) rank = i + 1;
        previous = row;
        return {
            rank,
            userId: row.userId,
            username: row.username,
            status: row.status,
            total,
            reachedAt: row.reachedAt ? row.reachedAt.toISOString() : null,
            problems: row.problems ?? {},
        };
    });
    return rows;
}
