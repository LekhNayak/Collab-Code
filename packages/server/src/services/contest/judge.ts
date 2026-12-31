// Judges contest submissions: runs every test case of the problem one by one and scores the result.
//
// The Submission table is the queue, so nothing is lost when the server restarts (Render free plan):
//  - a submission is claimed by moving it QUEUED -> RUNNING in one statement (FOR UPDATE SKIP LOCKED,
//    so several judges never take the same row); its startedAt is the claim token
//  - while a submission is being judged its row gets a heartbeat (updatedAt) every 30 seconds
//  - RUNNING rows that stopped moving go back to QUEUED and start over (createdAt is kept, so rankings
//    don't change): on boot, once more after a deploy overlap, and whenever the judge goes idle
//
// When there is nothing to judge the judge makes no database queries at all, so Neon's compute can
// suspend (free plan: 100 compute-hours a month). It wakes on a submission, a rejudge, a finish, or a runner
// connecting.
//
// A contest is judged on one backend (runner, piston or wandbox) from its first judged submission on, so time
// limits mean the same for everyone. While that backend is offline (no runner connected) its submissions wait
// in the queue rather than move to another one.

import type { Prisma, Problem, Submission, TestCase, Verdict } from '@prisma/client';
import prisma from '../../db';
import {
    runForJudge, runBatchForJudge, canBatch, judgeBackend, batchBudgetMs, BATCH_MAX_INPUT_BYTES, WANDBOX_BATCH_BUDGET_MS,
    availableBackends, isBackend, isBackendAvailable, preferredJudgeBackend, type Backend, type JudgeRun,
} from '../executionService';
import { runnerHub } from '../execution/runnerHub';
import { batchSize } from '../execution/batch';
import { clip, clipTable, outputsMatch, overallVerdict, parseSqlTable, resultsMatch, scoreFor, type SqlTable } from './verdict';
import { runSql, type SqlRun } from './sqlRunner';
import { invalidateLeaderboard } from './leaderboard';
import { contestAdminChanged, notifyUser } from '../../events/notify';

// Submissions judged at once: JUDGE_CONCURRENCY, or what the backends can take (every connected runner's slots)
const concurrency = () =>
    Number(process.env.JUDGE_CONCURRENCY) || Math.max(judgeBackend === 'piston' ? 4 : 2, runnerHub.capacity());
// After a TLE the remaining tests are skipped (counted as failed). On by default on Wandbox, where every
// timed-out test costs several seconds and a share of the shared rate limit.
const stopAfterTle = (backend: Backend) => process.env.JUDGE_STOP_AFTER_TLE
    ? process.env.JUDGE_STOP_AFTER_TLE !== 'false'
    : backend === 'wandbox';
const STALE_AFTER_MS = 2 * 60_000;
const HEARTBEAT_MS = Number(process.env.JUDGE_HEARTBEAT_MS) || 30_000;
// While anything is being judged, look at the queue this often in case a wake-up was missed
const SAFETY_PUMP_MS = 10_000;
// An idle pump also requeues stale rows, at most this often
const RECOVERY_EVERY_MS = 60_000;
// Progress (which doubles as the heartbeat) is written at most this often: SQL tests take milliseconds
// each, and a write per test would make the database the slowest part of judging
const PROGRESS_SAVE_MS = 1_000;
const RETRY_DELAYS_MS = [3_000, 15_000];

// Wandbox queue priority (see executionService): interactive runs go before judging
export const PRIORITY_INTERACTIVE = 0;
const PRIORITY_JUDGE = 1;

export interface TestResult {
    verdict: Verdict;
    timeMs: number | null;
    timeExact: boolean;
    sample: boolean;
    // Only kept for sample tests; participants never see anything of hidden tests but the verdict
    stdout?: string;
    stderr?: string;
    table?: (SqlTable & { totalRows: number }) | null; // SQL problems: the query's result
}

export function verdictForRun(run: JudgeRun, expected: string): Verdict {
    switch (run.kind) {
        case 'ok': return outputsMatch(run.stdout, expected) ? 'AC' : 'WA';
        case 'ce': return 'CE';
        case 're': return 'RE';
        case 'tle': return 'TLE';
        case 'mle': return 'MLE';
        case 'ole': return 'OLE';
        default: return 'IE';
    }
}

export function verdictForSql(run: SqlRun, expectedJson: string, orderMatters: boolean): Verdict {
    switch (run.kind) {
        case 'ok': {
            const expected = parseSqlTable(expectedJson);
            if (!expected) return 'IE';
            return run.table && resultsMatch(run.table, expected, orderMatters) ? 'AC' : 'WA';
        }
        case 're': return 'RE';
        case 'tle': return 'TLE';
        case 'mle': return 'MLE';
        case 'ole': return 'OLE';
        default: return 'IE'; // setup-error: the organizer's schema or data no longer loads
    }
}

// What to show next to an SQL result: the SQLite error, or why there is no result
export const sqlRunMessage = (run: SqlRun) =>
    run.message ?? (run.kind === 'ok' && !run.table ? "Your query didn't return a result (no SELECT)" : '');

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Runs one test, retrying when the execution backend (not the program) failed
async function runTest(request: Parameters<typeof runForJudge>[0]): Promise<JudgeRun> {
    let run = await runForJudge(request);
    for (const delay of RETRY_DELAYS_MS) {
        if (run.kind !== 'ie' || !run.retryable || request.signal?.aborted) break;
        await sleep(delay);
        run = await runForJudge(request);
    }
    return run;
}

interface TestOutcome {
    result: TestResult;
    compileOutput?: string; // CE
    failure?: string;       // IE: the execution backend failed
    requeue?: boolean;      // IE because the contest's runner went offline: back to the queue
}

async function judgeCodeTest(
    submission: Submission, problem: Problem, test: TestCase, backend: Backend, signal: AbortSignal, batched?: JudgeRun,
): Promise<TestOutcome> {
    const run = batched ?? await runTest({
        code: submission.code,
        language: submission.language,
        stdin: test.input,
        timeLimitMs: problem.timeLimitMs,
        memoryLimitMb: problem.memoryLimitMb,
        priority: PRIORITY_JUDGE,
        signal,
        backend,
    });
    const verdict = verdictForRun(run, test.expectedOutput);
    return {
        result: {
            verdict,
            timeMs: run.kind === 'ce' ? null : run.timeMs,
            timeExact: run.timeExact,
            sample: test.isSample,
            ...(test.isSample ? { stdout: clip(run.stdout), stderr: clip(run.stderr) } : {}),
        },
        compileOutput: verdict === 'CE' ? clip(run.compileOutput) : undefined,
        failure: verdict === 'IE' ? run.message || 'The code runner is unavailable' : undefined,
        requeue: verdict === 'IE' && run.requeue,
    };
}

async function judgeSqlTest(submission: Submission, problem: Problem, test: TestCase): Promise<TestOutcome> {
    const request = { schema: problem.sqlSchema, data: test.input, query: submission.code, timeLimitMs: problem.timeLimitMs };
    let run = await runSql(request);
    if (run.kind === 'ie') run = await runSql(request); // a crashed worker: one more try
    const verdict = verdictForSql(run, test.expectedOutput, problem.sqlOrderMatters);
    return {
        result: {
            verdict,
            timeMs: run.timeMs,
            timeExact: true,
            sample: test.isSample,
            ...(test.isSample ? { table: clipTable(run.table), stderr: clip(sqlRunMessage(run)) } : {}),
        },
        failure: verdict === 'IE' ? run.message || 'The test data could not be loaded' : undefined,
    };
}

// The tests from `index` that go in one batch: consecutive, all samples or all hidden (a program could print a
// hidden input where a sample's output is shown), within the runner's time budget and an input size cap
export function nextBatchGroup(tests: TestCase[], index: number, timeLimitMs: number, budgetMs = WANDBOX_BATCH_BUDGET_MS): TestCase[] {
    const size = batchSize(timeLimitMs, budgetMs);
    const group: TestCase[] = [];
    let bytes = 0;
    for (let i = index; i < tests.length && group.length < size; i++) {
        if (tests[i].isSample !== tests[index].isSample) break;
        const inputBytes = Buffer.byteLength(tests[i].input);
        if (group.length > 0 && bytes + inputBytes > BATCH_MAX_INPUT_BYTES) break;
        group.push(tests[i]);
        bytes += inputBytes;
    }
    return group;
}

// Runs the next group of tests in one request and records what came back. Returns whether to keep batching
// (false: this language or program can't be batched, judge test by test).
async function judgeNextBatch(
    submission: Submission, problem: Problem, tests: TestCase[], index: number, batched: Map<string, JudgeRun | null>,
    backend: Backend, signal: AbortSignal,
): Promise<boolean> {
    const group = nextBatchGroup(tests, index, problem.timeLimitMs, batchBudgetMs(backend));
    const request = {
        code: submission.code,
        language: submission.language,
        inputs: group.map(t => t.input),
        timeLimitMs: problem.timeLimitMs,
        memoryLimitMb: problem.memoryLimitMb,
        stopAfterTle: stopAfterTle(backend),
        priority: PRIORITY_JUDGE,
        signal,
        backend,
    };
    let result = await runBatchForJudge(request);
    for (const delay of RETRY_DELAYS_MS) {
        if (result.kind !== 'ie' || !result.retryable || signal.aborted) break;
        await sleep(delay);
        result = await runBatchForJudge(request);
    }
    if (result.kind === 'unsupported') return false;
    if (result.kind === 'ce') {
        const run: JudgeRun = { kind: 'ce', stdout: '', stderr: '', compileOutput: result.compileOutput, timeMs: 0, timeExact: false };
        group.forEach(t => batched.set(t.id, run));
    } else if (result.kind === 'ie') {
        const run: JudgeRun = { kind: 'ie', stdout: '', stderr: '', timeMs: 0, timeExact: false, message: result.message, requeue: result.requeue };
        group.forEach(t => batched.set(t.id, run));
    } else {
        // Tests the batch didn't report (cut off, or output too large to report) get null: they run on their own
        group.forEach((t, i) => batched.set(t.id, result.runs[i] ?? null));
    }
    return true;
}

let accepting = true;
let judging = 0;
let pumping = false;
let pumpAgain = false;
let lastRecovery = 0;
let safetyTimer: NodeJS.Timeout | null = null;
// Submissions this process is judging: claim token, and a signal that stops the work when the claim is lost
const inFlight = new Map<string, { claimedAt: Date; lost: AbortController }>();

export interface Claim {
    id: string;
    contestId: string;
    problemId: string;
    claimedAt: Date;
}

// Takes the oldest queued submission in one statement. Timestamps are written as UTC wall time, the way
// Prisma stores DateTime in `timestamp(3)` columns, so the token compares equal in later Prisma queries
// whatever the session's time zone.
// Skips contests judged on a backend that is offline now (no runner connected); SQL problems run here and
// never wait.
export async function claimNextSubmission(available: Backend[] = availableBackends()): Promise<Claim | null> {
    const claimedAt = new Date();
    const at = claimedAt.toISOString();
    const rows = await prisma.$queryRaw<Omit<Claim, 'claimedAt'>[]>`
        UPDATE "Submission"
        SET "status" = 'RUNNING',
            "startedAt" = (${at}::timestamptz AT TIME ZONE 'UTC'),
            "updatedAt" = (${at}::timestamptz AT TIME ZONE 'UTC'),
            "results" = '[]'::jsonb, "passed" = 0, "verdict" = NULL, "compileOutput" = NULL
        WHERE "id" = (
            SELECT s."id" FROM "Submission" s
            JOIN "Contest" c ON c."id" = s."contestId"
            JOIN "Problem" p ON p."id" = s."problemId"
            WHERE s."status" = 'QUEUED'
              AND (p."kind" = 'SQL' OR c."judgeBackend" IS NULL OR c."judgeBackend" = ANY(${available}::text[]))
            ORDER BY s."createdAt" ASC
            LIMIT 1
            FOR UPDATE OF s SKIP LOCKED
        )
        RETURNING "id", "contestId", "problemId"`;
    return rows.length ? { ...rows[0], claimedAt } : null;
}

function armSafetyPump() {
    if (safetyTimer || !accepting) return;
    safetyTimer = setTimeout(() => {
        safetyTimer = null;
        pumpJudge();
    }, SAFETY_PUMP_MS);
    safetyTimer.unref();
}

// Claims queued submissions until all judge slots are busy
export function pumpJudge() {
    if (!accepting) return;
    if (pumping) {
        // The running pump may have read the queue before this submission arrived: look again after it
        pumpAgain = true;
        return;
    }
    pumping = true;
    void (async () => {
        let failed = false;
        try {
            do {
                pumpAgain = false;
                while (accepting && judging < concurrency()) {
                    const claim = await claimNextSubmission();
                    if (!claim) break;
                    judging++;
                    judgeSubmission(claim)
                        .catch(err => console.error(`[Judge] Submission ${claim.id} failed:`, err))
                        .finally(() => {
                            judging--;
                            pumpJudge();
                        });
                }
                // Idle: the only moment the judge looks for rows a crashed judge left RUNNING, so an idle
                // server doesn't query the database on a timer
                if (accepting && judging === 0 && Date.now() - lastRecovery >= RECOVERY_EVERY_MS) {
                    if ((await recoverStaleSubmissions()) > 0) pumpAgain = true;
                }
            } while (pumpAgain && accepting);
        } catch (err) {
            failed = true;
            console.error('[Judge] Could not read the queue:', err);
        } finally {
            pumping = false;
        }
        // Look again later only while there is work in flight, or to retry after a database error
        if (judging > 0 || failed) armSafetyPump();
    })();
}

async function judgeSubmission(claim: Claim) {
    const { id, claimedAt } = claim;
    const lost = new AbortController();
    inFlight.set(id, { claimedAt, lost });
    const heartbeat = setInterval(() => {
        prisma.submission
            .updateMany({ where: { id, status: 'RUNNING', startedAt: claimedAt }, data: { updatedAt: new Date() } })
            .then(({ count }) => {
                if (count === 0) lost.abort(); // rejudged, recovered or requeued elsewhere: stop
            })
            .catch(() => { /* a missed heartbeat is fine; two minutes of them is not */ });
    }, HEARTBEAT_MS);
    heartbeat.unref();
    try {
        await judgeClaimed(claim, lost.signal);
    } finally {
        clearInterval(heartbeat);
        inFlight.delete(id);
    }
}

// The contest's backend, chosen when its first code submission is judged and kept after that
export async function contestJudgeBackend(contestId: string): Promise<Backend> {
    const preferred = preferredJudgeBackend();
    await prisma.contest.updateMany({ where: { id: contestId, judgeBackend: null }, data: { judgeBackend: preferred } });
    const contest = await prisma.contest.findUnique({ where: { id: contestId }, select: { judgeBackend: true } });
    return isBackend(contest?.judgeBackend) ? contest.judgeBackend : preferred;
}

async function judgeClaimed({ id, contestId, problemId, claimedAt }: Claim, signal: AbortSignal) {
    // The claim gave every key, so all of it is read in one round trip
    const [submission, problem, tests, contest, user] = await Promise.all([
        prisma.submission.findUnique({ where: { id } }),
        prisma.problem.findUnique({ where: { id: problemId } }),
        prisma.testCase.findMany({ where: { problemId }, orderBy: { order: 'asc' } }),
        prisma.contest.findUnique({ where: { id: contestId }, select: { judgeBackend: true } }),
        prisma.user.findFirst({ where: { submissions: { some: { id } } }, select: { username: true } }),
    ]);
    if (!submission || !problem || !user) return;
    const backend: Backend = problem.kind !== 'CODE' ? judgeBackend
        : isBackend(contest?.judgeBackend) ? contest.judgeBackend
        : await contestJudgeBackend(contestId);

    // The submitter's page and the organizer's monitor follow the submission as it moves
    const announce = (status: string, finished?: object) => {
        notifyUser(submission.userId, { type: 'submission', contestId: submission.contestId, id, status, submission: finished });
        contestAdminChanged(submission.contestId, 'submissions');
    };
    announce('RUNNING');

    // Only write while we still own the claim (a rejudge or stale recovery may have taken it back)
    const save = async (data: Prisma.SubmissionUpdateInput) => {
        if (signal.aborted) return false;
        // (update, not updateMany: that one is three trips to the database, BEGIN and COMMIT included)
        const saved = await prisma.submission.update({ where: { id, status: 'RUNNING', startedAt: claimedAt }, data, select: { id: true } })
            .catch(err => {
                if (err?.code === 'P2025') return null; // no such row any more: the claim is gone
                throw err;
            });
        if (saved) {
            const status = typeof data.status === 'string' ? data.status : 'RUNNING';
            // A final save carries what GET /contests/:id/submissions/:sid would answer
            announce(status, status === 'DONE' || status === 'ERROR' ? {
                ...submission,
                ...data,
                user,
                problem: { index: problem.index, title: problem.title },
                queuePosition: null,
            } : undefined);
        }
        return saved !== null;
    };
    // Back in the queue, keeping its place: its backend is offline, and claims skip it until it's back
    const requeue = () => save({ status: 'QUEUED', startedAt: null, results: [], passed: 0 });
    if (problem.kind === 'CODE' && !isBackendAvailable(backend)) {
        await requeue();
        return;
    }

    const results: TestResult[] = [];
    let passed = 0;
    let compileOutput: string | null = null;
    let skipRest: Verdict | null = null;
    let backendFailure: string | null = null;
    let lastSave = Date.now();

    // Tests judged in batches (several in one request to the runner), filled in a group at a time; null means the
    // batch couldn't report that test, which then runs on its own
    const batched = new Map<string, JudgeRun | null>();
    let batching = problem.kind === 'CODE' && canBatch(submission.language, backend);
    const stopOnTle = stopAfterTle(backend);

    for (const [index, test] of tests.entries()) {
        if (signal.aborted) return; // the claim is gone: whoever holds it now writes the result
        if (skipRest) {
            results.push({ verdict: skipRest, timeMs: null, timeExact: false, sample: test.isSample });
            continue;
        }
        if (batching && !batched.has(test.id)) {
            batching = await judgeNextBatch(submission, problem, tests, index, batched, backend, signal);
        }
        const outcome = problem.kind === 'SQL'
            ? await judgeSqlTest(submission, problem, test)
            : await judgeCodeTest(submission, problem, test, backend, signal, batched.get(test.id) ?? undefined);
        if (outcome.requeue) {
            await requeue();
            return;
        }
        const { verdict } = outcome.result;
        if (verdict === 'AC') passed++;
        results.push(outcome.result);

        if (verdict === 'CE') {
            compileOutput = outcome.compileOutput ?? '';
            skipRest = 'CE'; // the same code won't compile for the other tests either
        } else if (verdict === 'TLE' && stopOnTle) {
            skipRest = 'SKIPPED';
        } else if (verdict === 'IE') {
            backendFailure = outcome.failure ?? 'The code runner is unavailable';
            skipRest = 'SKIPPED';
        }

        if (Date.now() - lastSave >= PROGRESS_SAVE_MS) {
            if (!(await save({ results: results as unknown as Prisma.InputJsonValue, passed }))) return;
            lastSave = Date.now();
        }
    }

    const failed = backendFailure !== null;
    const now = new Date();
    const finished = await save({
        status: failed ? 'ERROR' : 'DONE',
        verdict: failed ? 'IE' : overallVerdict(results.map(r => r.verdict)),
        passed,
        total: tests.length,
        score: failed ? 0 : scoreFor(problem.points, passed, tests.length),
        results: results as unknown as Prisma.InputJsonValue,
        compileOutput: compileOutput ?? (failed ? backendFailure : null),
        backend: problem.kind === 'CODE' ? backend : null,
        finishedAt: now,
        updatedAt: now, // set here so the event shows what the row holds
    });
    if (finished) invalidateLeaderboard(submission.contestId);
}

// Puts RUNNING submissions whose heartbeat stopped back in the queue. On boot, everything RUNNING
// belongs to a previous process (any instance still working on one loses its claim and stops).
export async function recoverStaleSubmissions(olderThan = new Date(Date.now() - STALE_AFTER_MS)) {
    lastRecovery = Date.now();
    const { count } = await prisma.submission.updateMany({
        where: { status: 'RUNNING', updatedAt: { lt: olderThan } },
        data: { status: 'QUEUED', startedAt: null, results: [], passed: 0 },
    });
    if (count > 0) console.log(`[Judge] Requeued ${count} interrupted submission(s)`);
    return count;
}

let listeningForRunners = false;

export function startJudge() {
    accepting = true;
    const bootTime = new Date();
    recoverStaleSubmissions(bootTime)
        .catch(err => console.error('[Judge] Recovery failed:', err))
        .finally(pumpJudge);
    // During a deploy the previous instance may still be judging (and heart-beating) when this one boots.
    // Once its heartbeats have had time to go stale, recover what it left behind, and pick up anything it
    // queued after this instance's boot. This is the only timer the judge sets while idle, and it runs once.
    setTimeout(() => {
        recoverStaleSubmissions()
            .catch(err => console.error('[Judge] Recovery failed:', err))
            .finally(pumpJudge);
    }, STALE_AFTER_MS + 30_000).unref();
    // Submissions waiting for a runner start as soon as one connects
    if (!listeningForRunners) {
        listeningForRunners = true;
        runnerHub.on('change', () => pumpJudge());
    }
    console.log(`[Judge] Ready (${preferredJudgeBackend()} for new contests, ${concurrency()} at a time)`);
}

// On shutdown: stop claiming work and put this process's submissions back in the queue right away,
// so the next instance doesn't wait for them to go stale.
export async function stopJudge() {
    accepting = false;
    if (safetyTimer) clearTimeout(safetyTimer);
    safetyTimer = null;
    const mine = [...inFlight.entries()];
    for (const [, { lost }] of mine) lost.abort();
    await Promise.all(mine.map(([id, { claimedAt }]) =>
        prisma.submission
            .updateMany({
                where: { id, status: 'RUNNING', startedAt: claimedAt },
                data: { status: 'QUEUED', startedAt: null, results: [], passed: 0 },
            })
            .catch(err => console.error(`[Judge] Could not requeue ${id}:`, err))
    ));
    if (mine.length) console.log(`[Judge] Requeued ${mine.length} submission(s) for the next instance`);
}

// For tests: how many submissions this process is judging
export const judgeActivity = () => ({ judging, inFlight: inFlight.size, pumping, safetyArmed: safetyTimer !== null });

// Position in the queue (1 = next), or null when not queued
export async function queuePosition(submission: { status: string; createdAt: Date }): Promise<number | null> {
    if (submission.status !== 'QUEUED') return null;
    const ahead = await prisma.submission.count({ where: { status: 'QUEUED', createdAt: { lt: submission.createdAt } } });
    return ahead + 1;
}

export const judgeSettings = (backend: Backend) => ({ concurrency: concurrency(), stopAfterTle: stopAfterTle(backend) });
