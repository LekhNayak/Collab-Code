import { Router, type Request } from 'express';
import fs from 'fs';
import multer from 'multer';
import { Prisma } from '@prisma/client';
import type { Contest, Problem, ProblemKind, TestCase } from '@prisma/client';
import prisma from '../db';
import { gitService } from '../services/GitService';
import * as store from '../services/WorkspaceStore';
import { inWorkspace, persist } from '../collab/workspace';
import { openFile, whenLive } from '../collab/persistence';
import { contestRunLimiter, contestSubmitLimiter, contestEventLimiter } from '../middleware/rateLimiter';
import {
    runForJudge, runBatchForJudge, canBatch, judgeBackend, PISTON_MAX_RUN_MS, executionBacklog, type JudgeRun,
    availableBackends, isBackend, isBackendAvailable, preferredJudgeBackend, type Backend,
} from '../services/executionService';
import { runnerHub } from '../services/execution/runnerHub';
import {
    HttpError, handle, requireAccount, loadOwned, loadAccess, assertCanCompete, assertCanSeeProblems,
    problemsDenial, phaseOf, contestWorkspaceId, withUniqueCode,
} from '../services/contest/access';
import { CONTEST_LANGUAGES, allowedLanguages, problemLanguage, solutionPath } from '../services/contest/languages';
import {
    pumpJudge, queuePosition, judgeSettings, verdictForRun, verdictForSql, sqlRunMessage, PRIORITY_INTERACTIVE,
} from '../services/contest/judge';
import { getLeaderboard, invalidateLeaderboard } from '../services/contest/leaderboard';
import { expandUpload, pairTests, sqlDatasets, MAX_TESTS_PER_PROBLEM, MAX_TEST_FILE_BYTES } from '../services/contest/testUpload';
import { clip, clipTable, parseSqlTable, MAX_SHOWN_ROWS } from '../services/contest/verdict';
import {
    runSql, dumpSqlTables, SQL_MAX_TIME_LIMIT_MS, SQL_MEMORY_LIMIT_MB, type NamedSqlTable,
} from '../services/contest/sqlRunner';
import { armContestEnd, closeSockets, contestKey, setReadOnly } from '../socket/registry';
import { clientGone } from './execution';
import { contestAdminChanged, contestChanged, notifyUser } from '../events/notify';

const router = Router();

const MAX_CODE_BYTES = 64 * 1024;
const MAX_CUSTOM_INPUT_BYTES = 256 * 1024;
const MAX_SAMPLE_RUNS = 5;
const MAX_PROBLEMS = 26;
// Wandbox has no hard limit, but every test already includes compile and network time there
const MAX_TIME_LIMIT_MS = judgeBackend === 'piston' ? PISTON_MAX_RUN_MS : 10_000;

// What a contest is (or will be) judged on: its pinned backend, or what its first submission would pin
const contestBackend = (contest: Contest): Backend => (isBackend(contest.judgeBackend) ? contest.judgeBackend : preferredJudgeBackend());

// Sample runs aren't scored: the contest's backend when it's up, otherwise whatever is
function sampleBackend(contest: Contest): Backend {
    const backend = contestBackend(contest);
    if (isBackendAvailable(backend)) return backend;
    return judgeBackend;
}

const runnersSummary = () => runnerHub.status().runners.map(r => ({
    name: r.name, capacity: r.capacity, busy: r.busy, sandbox: r.sandbox, languages: r.languages.map(l => l.language),
}));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024, files: 250 } });

// ─── Helpers ────────────────────────────────────────────────────────────────

const serverNow = () => new Date().toISOString();
const normalizeNewlines = (text: string) => text.replace(/\r\n?/g, '\n');
const byteLength = (text: string) => Buffer.byteLength(text, 'utf-8');

function contestSummary(contest: Contest) {
    return {
        id: contest.id,
        code: contest.code,
        title: contest.title,
        description: contest.description,
        startsAt: contest.startsAt,
        endsAt: contest.endsAt,
        durationMinutes: contest.durationMinutes,
        phase: phaseOf(contest),
        proctoring: contest.proctoring,
        maxTabSwitches: contest.maxTabSwitches,
        leaderboard: contest.leaderboard,
        languages: allowedLanguages(contest).map(l => ({ id: l.id, label: l.label, ext: l.ext })),
        allowedLanguageIds: contest.languages,
    };
}

function intInRange(value: unknown, field: string, min: number, max: number): number {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${field} must be a whole number from ${min} to ${max}`);
    return n;
}

function text(value: unknown, field: string, max: number, required = false): string {
    const s = typeof value === 'string' ? value : value == null ? '' : String(value);
    if (required && !s.trim()) throw new HttpError(400, `${field} is required`);
    if (s.length > max) throw new HttpError(400, `${field} is too long (max ${max} characters)`);
    return s;
}

function dateValue(value: unknown, field: string): Date {
    const date = new Date(String(value));
    if (Number.isNaN(date.getTime())) throw new HttpError(400, `${field} is not a valid date`);
    return date;
}

// Settings shared by create and update
function parseSettings(body: any) {
    const data: Prisma.ContestUncheckedUpdateInput = {};
    if (body.title !== undefined) data.title = text(body.title, 'Title', 120, true).trim();
    if (body.description !== undefined) data.description = text(body.description, 'Description', 20_000);
    if (body.durationMinutes !== undefined) data.durationMinutes = intInRange(body.durationMinutes, 'Duration (minutes)', 5, 7 * 24 * 60);
    if (body.proctoring !== undefined) data.proctoring = !!body.proctoring;
    if (body.maxTabSwitches !== undefined) data.maxTabSwitches = intInRange(body.maxTabSwitches, 'Max tab switches', 1, 50);
    if (body.leaderboard !== undefined) {
        if (body.leaderboard !== 'LIVE' && body.leaderboard !== 'AFTER_END') throw new HttpError(400, 'leaderboard must be LIVE or AFTER_END');
        data.leaderboard = body.leaderboard;
    }
    if (body.languages !== undefined) {
        if (!Array.isArray(body.languages)) throw new HttpError(400, 'languages must be a list');
        const ids = CONTEST_LANGUAGES.map(l => l.id);
        data.languages = (body.languages as unknown[]).map(String).filter(id => ids.includes(id));
    }
    return data;
}

function parseProblem(body: any, partial: boolean, currentKind: ProblemKind) {
    const data: Prisma.ProblemUncheckedUpdateInput = {};
    if (body.kind !== undefined) {
        if (body.kind !== 'CODE' && body.kind !== 'SQL') throw new HttpError(400, 'kind must be CODE or SQL');
        data.kind = body.kind;
    }
    const kind = (data.kind as ProblemKind | undefined) ?? currentKind;
    if (body.title !== undefined || !partial) data.title = text(body.title, 'Title', 120, true).trim();
    if (body.statement !== undefined) data.statement = text(body.statement, 'Statement', 50_000);
    if (body.points !== undefined) data.points = intInRange(body.points, 'Points', 1, 10_000);
    if (body.timeLimitMs !== undefined) {
        data.timeLimitMs = intInRange(body.timeLimitMs, 'Time limit (ms)', 250, kind === 'SQL' ? SQL_MAX_TIME_LIMIT_MS : MAX_TIME_LIMIT_MS);
    }
    if (body.memoryLimitMb !== undefined) {
        data.memoryLimitMb = body.memoryLimitMb === null || body.memoryLimitMb === '' ? null : intInRange(body.memoryLimitMb, 'Memory limit (MB)', 16, 2048);
    }
    if (body.sqlSchema !== undefined) data.sqlSchema = normalizeNewlines(text(body.sqlSchema, 'Schema', MAX_CODE_BYTES));
    if (body.sqlSolution !== undefined) data.sqlSolution = normalizeNewlines(text(body.sqlSolution, 'Reference query', MAX_CODE_BYTES));
    if (body.sqlOrderMatters !== undefined) data.sqlOrderMatters = !!body.sqlOrderMatters;
    return data;
}

type SqlSetup = Pick<Problem, 'sqlSchema' | 'sqlSolution' | 'timeLimitMs'>;

// SQL problems: runs the reference query on a dataset; its result is the test's expected output.
// `label` names the test in error messages ("Test 3 · ").
async function expectedFor(problem: SqlSetup, data: string, label = ''): Promise<string> {
    if (!problem.sqlSolution.trim()) throw new HttpError(400, 'Write the reference query first');
    const run = await runSql({ schema: problem.sqlSchema, data, query: problem.sqlSolution, timeLimitMs: problem.timeLimitMs });
    if (run.kind === 'ok' && run.table) return JSON.stringify(run.table);
    const reason = run.kind === 'ok' ? "Reference query: it didn't return a result (no SELECT)"
        : run.kind === 'setup-error' ? run.message
        : run.kind === 'tle' ? 'Reference query: it took longer than the time limit'
        : `Reference query: ${run.message ?? 'it failed'}`;
    throw new HttpError(400, `${label}${reason}`);
}

// Checks that a schema (and reference query, once written) still run, before any test exists
async function checkSqlSetup(problem: SqlSetup) {
    if (problem.sqlSolution.trim()) {
        await expectedFor(problem, '', 'With no data · ');
        return;
    }
    const run = await runSql({ schema: problem.sqlSchema, data: '', query: 'SELECT 1', timeLimitMs: problem.timeLimitMs });
    if (run.kind === 'setup-error') throw new HttpError(400, run.message ?? 'The schema failed to load');
}

// Sample datasets as tables for participants; cached until the problem or its tests change
const sampleTableCache = new Map<string, NamedSqlTable[] | { error: string }>();
async function sampleTables(problem: Problem, test: Pick<TestCase, 'id' | 'input'>) {
    const key = `${test.id}:${problem.updatedAt.getTime()}`;
    let tables = sampleTableCache.get(key);
    if (!tables) {
        tables = await dumpSqlTables({ schema: problem.sqlSchema, data: test.input, maxRows: MAX_SHOWN_ROWS });
        sampleTableCache.set(key, tables);
        if (sampleTableCache.size > 500) sampleTableCache.delete(sampleTableCache.keys().next().value!);
    }
    return tables;
}

function parseTest(body: any, partial: boolean) {
    const data: { input?: string; expectedOutput?: string; isSample?: boolean } = {};
    if (body.input !== undefined || !partial) data.input = normalizeNewlines(text(body.input, 'Input', MAX_TEST_FILE_BYTES));
    if (body.expectedOutput !== undefined || !partial) {
        data.expectedOutput = normalizeNewlines(text(body.expectedOutput, 'Expected output', MAX_TEST_FILE_BYTES));
    }
    if (body.isSample !== undefined) data.isSample = !!body.isSample;
    for (const [field, value] of Object.entries(data)) {
        if (typeof value === 'string' && byteLength(value) > MAX_TEST_FILE_BYTES) throw new HttpError(400, `${field} is larger than 1 MB`);
    }
    return data;
}

const findProblem = (contestId: string, problemId: unknown) =>
    prisma.problem.findFirst({ where: { id: String(problemId ?? ''), contestId } });

function found(problem: Problem | null): Problem {
    if (!problem) throw new HttpError(404, 'Problem not found');
    return problem;
}

const problemOf = async (contest: Contest, problemId: unknown) => found(await findProblem(contest.id, problemId));

// What a submission looks like in a list, and as the answer to submitting
const SUBMISSION_SUMMARY = {
    id: true, problemId: true, language: true, status: true, verdict: true,
    passed: true, total: true, score: true, createdAt: true, finishedAt: true,
} satisfies Prisma.SubmissionSelect;

const ownSubmissions = (contestId: string, userId: string, problemId?: string) =>
    prisma.submission.findMany({
        where: { contestId, userId, ...(problemId ? { problemId } : {}) },
        orderBy: { createdAt: 'desc' },
        take: 50,
        select: SUBMISSION_SUMMARY,
    });

// Marks a problem's tests as changed (the judge reads tests fresh for every submission)
const touchProblem = (problemId: string) => prisma.problem.update({ where: { id: problemId }, data: { updatedAt: new Date() } });

function nextProblemIndex(used: string[]): string {
    for (let i = 0; i < MAX_PROBLEMS; i++) {
        const letter = String.fromCharCode(65 + i);
        if (!used.includes(letter)) return letter;
    }
    throw new HttpError(400, `A contest can have at most ${MAX_PROBLEMS} problems`);
}

function languageFor(contest: Contest, problem: Problem, id: unknown) {
    const language = problemLanguage(contest, problem, String(id ?? ''));
    if (!language) {
        throw new HttpError(400, problem.kind === 'SQL' ? 'This problem is answered with an SQL query' : 'This language is not allowed in this contest');
    }
    return language;
}

function validateSubmission(contest: Contest, problem: Problem, body: any) {
    const code = typeof body.code === 'string' ? body.code : '';
    if (!code.trim()) throw new HttpError(400, problem.kind === 'SQL' ? 'Write a query first' : 'Write some code first');
    if (byteLength(code) > MAX_CODE_BYTES) throw new HttpError(400, 'Code is larger than 64 KB');
    return { code, language: languageFor(contest, problem, body.language) };
}

const logEvent = (contestId: string, userId: string | null, type: Prisma.ContestEventCreateManyInput['type'], details?: object) =>
    prisma.contestEvent.create({ data: { contestId, userId, type, details: details as Prisma.InputJsonValue } })
        .then(() => contestAdminChanged(contestId, 'events'))
        .catch(err => console.error('[Contests] Could not record event:', err));

// ─── Contests: create, list, look up ─────────────────────────────────────────

router.post('/', handle(async (req, res) => {
    const user = requireAccount(req);
    const settings = parseSettings(req.body);
    if (!settings.title) throw new HttpError(400, 'Title is required');
    const contest = await withUniqueCode(code => prisma.contest.create({
        data: {
            ...(settings as Prisma.ContestUncheckedCreateInput),
            title: settings.title as string,
            code,
            ownerId: user.id,
        },
    }));
    res.status(201).json(contestSummary(contest));
}));

router.get('/mine', handle(async (req, res) => {
    const user = requireAccount(req);
    const [owned, joined] = await Promise.all([
        prisma.contest.findMany({
            where: { ownerId: user.id },
            orderBy: { createdAt: 'desc' },
            include: { _count: { select: { problems: true, participants: true } } },
        }),
        prisma.contestParticipant.findMany({
            where: { userId: user.id },
            orderBy: { joinedAt: 'desc' },
            include: { contest: { include: { owner: { select: { username: true } } } } },
        }),
    ]);
    res.json({
        owned: owned.map(c => ({ ...contestSummary(c), problemCount: c._count.problems, participantCount: c._count.participants })),
        joined: joined.map(p => ({ ...contestSummary(p.contest), organizer: p.contest.owner.username, status: p.status })),
        serverNow: serverNow(),
    });
}));

// The lobby's view of a contest found by its code, and what the caller is to it
async function resolveContest(req: Request, rawCode: unknown) {
    const user = (req as any).user;
    const code = String(rawCode ?? '').trim().toUpperCase();
    const isGuest = !user?.id || String(user.id).startsWith('guest-');
    const [contest, organizer, participant] = await Promise.all([
        prisma.contest.findUnique({ where: { code }, include: { _count: { select: { problems: true, participants: true } } } }),
        prisma.user.findFirst({ where: { ownedContests: { some: { code } } }, select: { username: true } }),
        isGuest ? null : prisma.contestParticipant.findFirst({ where: { userId: user.id, contest: { code } } }),
    ]);
    if (!contest) throw new HttpError(404, 'No contest with this code');
    const isOwner = !isGuest && contest.ownerId === user.id;
    const answer = {
        contest: {
            ...contestSummary(contest),
            organizer: organizer?.username,
            problemCount: contest._count.problems,
            participantCount: contest._count.participants,
        },
        isOwner,
        isGuest,
        participant: participant && {
            status: participant.status,
            tabSwitchCount: participant.tabSwitchCount,
            blockedReason: participant.blockedReason,
        },
        serverNow: serverNow(),
    };
    // userId is only meaningful when the caller isn't a guest
    return { contest, userId: user?.id as string, isOwner, isGuest, participant, answer };
}

// Contest landing info by code (lobby). Works for guests too, so they're told to log in.
router.get('/resolve/:code', handle(async (req, res) => {
    res.json((await resolveContest(req, req.params.code)).answer);
}));

// The lobby answer and, for whoever may see the problems, everything the contest page needs, in one request
router.post('/enter', handle(async (req, res) => {
    const { contest, userId, isOwner, isGuest, participant, answer } = await resolveContest(req, req.body?.code);
    const access = { isOwner, participant: isOwner ? null : participant, phase: phaseOf(contest) };
    if (isGuest || problemsDenial(access)) return res.json(answer);
    const [problems, submissions] = await Promise.all([problemList(contest), ownSubmissions(contest.id, userId)]);
    res.json({ ...answer, ...problems, submissions });
}));

// ─── Organizer: settings, schedule, problems, tests ──────────────────────────

router.get('/:id/admin', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const problems = await prisma.problem.findMany({ where: { contestId: contest.id }, orderBy: { index: 'asc' } });
    // Test metadata with short previews; full contents are fetched one test at a time
    // SQL problems: the expected output is the result as JSON, so its row count is the useful preview
    const tests = problems.length === 0 ? [] : await prisma.$queryRaw<Array<{
        id: string; problemId: string; isSample: boolean; order: number;
        inputPreview: string; inputSize: number; outputPreview: string; outputSize: number; expectedRows: number | null;
    }>>`
        SELECT t.id, t."problemId", t."isSample", t."order",
               left(t.input, 200) AS "inputPreview", octet_length(t.input) AS "inputSize",
               left(t."expectedOutput", 200) AS "outputPreview", octet_length(t."expectedOutput") AS "outputSize",
               CASE WHEN p.kind = 'SQL' THEN json_array_length((t."expectedOutput"::json)->'rows') END AS "expectedRows"
        FROM "TestCase" t JOIN "Problem" p ON p.id = t."problemId"
        WHERE t."problemId" IN (${Prisma.join(problems.map(p => p.id))})
        ORDER BY t."order" ASC`;
    const counts = await prisma.contest.findUnique({
        where: { id: contest.id },
        select: { _count: { select: { participants: true, submissions: true } } },
    });
    res.json({
        contest: contestSummary(contest),
        problems: problems.map(p => ({
            ...p,
            tests: tests.filter(t => t.problemId === p.id).map(t => ({
                ...t,
                inputSize: Number(t.inputSize),
                outputSize: Number(t.outputSize),
                expectedRows: t.expectedRows === null ? null : Number(t.expectedRows),
            })),
        })),
        participantCount: counts?._count.participants ?? 0,
        submissionCount: counts?._count.submissions ?? 0,
        serverNow: serverNow(),
    });
}));

router.patch('/:id', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const data = parseSettings(req.body);
    const phase = phaseOf(contest);
    // While live, a new duration moves the end time (extend or shorten)
    if (data.durationMinutes !== undefined && phase === 'LIVE' && contest.startsAt) {
        const endsAt = new Date(contest.startsAt.getTime() + (data.durationMinutes as number) * 60_000);
        if (endsAt <= new Date()) throw new HttpError(400, 'That duration would end the contest in the past. Use "End now" instead.');
        data.endsAt = endsAt;
    } else if (data.durationMinutes !== undefined && phase === 'SCHEDULED' && contest.startsAt) {
        data.endsAt = new Date(contest.startsAt.getTime() + (data.durationMinutes as number) * 60_000);
    } else if (data.durationMinutes !== undefined && phase === 'ENDED') {
        throw new HttpError(409, 'The contest has already ended');
    }
    const updated = await prisma.contest.update({ where: { id: contest.id }, data });
    if (data.leaderboard !== undefined) invalidateLeaderboard(contest.id);
    if (data.endsAt !== undefined && phaseOf(updated) === 'LIVE') armContestEnd(contest.id, updated.endsAt);
    contestChanged(contest.id);
    res.json(contestSummary(updated));
}));

// Start now, or schedule for a later time ({ at })
router.post('/:id/start', handle(async (req, res) => {
    const { contest, user } = await loadOwned(req, req.params.id);
    const phase = phaseOf(contest);
    if (phase === 'LIVE' || phase === 'ENDED') throw new HttpError(409, 'The contest has already started');

    const problems = await prisma.problem.findMany({ where: { contestId: contest.id }, include: { _count: { select: { tests: true } } } });
    if (problems.length === 0) throw new HttpError(400, 'Add at least one problem first');
    const untested = problems.filter(p => p._count.tests === 0).map(p => p.index);
    if (untested.length > 0) throw new HttpError(400, `Add test cases to problem ${untested.join(', ')} first`);

    const startsAt = req.body?.at ? dateValue(req.body.at, 'Start time') : new Date();
    if (req.body?.at && startsAt.getTime() < Date.now() - 60_000) throw new HttpError(400, 'Pick a start time in the future');
    const endsAt = new Date(startsAt.getTime() + contest.durationMinutes * 60_000);
    const updated = await prisma.contest.update({ where: { id: contest.id }, data: { startsAt, endsAt } });
    await logEvent(contest.id, user.id, 'START', req.body?.at ? { scheduledFor: startsAt } : undefined);
    contestChanged(contest.id);
    res.json(contestSummary(updated));
}));

// Cancel a scheduled start (back to draft)
router.post('/:id/unschedule', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    if (phaseOf(contest) !== 'SCHEDULED') throw new HttpError(409, 'Only a scheduled contest can be unscheduled');
    const updated = await prisma.contest.update({ where: { id: contest.id }, data: { startsAt: null, endsAt: null } });
    contestChanged(contest.id);
    res.json(contestSummary(updated));
}));

router.post('/:id/end', handle(async (req, res) => {
    const { contest, user } = await loadOwned(req, req.params.id);
    if (phaseOf(contest) !== 'LIVE') throw new HttpError(409, 'The contest is not running');
    const updated = await prisma.contest.update({ where: { id: contest.id }, data: { endsAt: new Date() } });
    armContestEnd(contest.id, updated.endsAt); // already passed: every open editor becomes read-only now
    await logEvent(contest.id, user.id, 'END');
    contestChanged(contest.id);
    invalidateLeaderboard(contest.id);
    res.json(contestSummary(updated));
}));

router.delete('/:id', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    // Participants' code lives in workspaces "<code>__<userId>"
    await store.deleteWorkspacesWithPrefix(`${contest.code}__`);
    await prisma.contest.delete({ where: { id: contest.id } });
    invalidateLeaderboard(contest.id);
    contestChanged(contest.id); // open pages reload and find it gone
    res.json({ message: 'Contest deleted' });
}));

// The organizer chooses what judges the contest. Verdicts already given stay; rejudge to apply the change to them.
router.put('/:id/judge-backend', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const backend = req.body?.backend;
    if (!isBackend(backend)) throw new HttpError(400, 'backend must be runner, piston or wandbox');
    if (backend === 'piston' && !process.env.PISTON_URL) throw new HttpError(400, 'This server has no Piston (PISTON_URL is not set)');
    if (backend === 'runner' && !runnerHub.enabled) throw new HttpError(400, 'This server accepts no runners (RUNNER_TOKENS is not set)');
    await prisma.contest.update({ where: { id: contest.id }, data: { judgeBackend: backend } });
    contestAdminChanged(contest.id, 'submissions');
    pumpJudge(); // submissions that were waiting for the old backend
    res.json({ backend });
}));

router.get('/:id/judge-info', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const backend = contestBackend(contest);
    const settings = judgeSettings(backend);
    res.json({
        backend,
        pinned: isBackend(contest.judgeBackend),
        online: isBackendAvailable(backend),
        available: availableBackends(),
        pistonConfigured: !!process.env.PISTON_URL,
        runners: runnersSummary(),
        concurrency: settings.concurrency,
        stopAfterTle: settings.stopAfterTle,
        maxTimeLimitMs: MAX_TIME_LIMIT_MS,
        maxTestsPerProblem: MAX_TESTS_PER_PROBLEM,
        languages: CONTEST_LANGUAGES.map(l => ({ id: l.id, label: l.label, ext: l.ext })),
        sql: { engine: 'SQLite', maxTimeLimitMs: SQL_MAX_TIME_LIMIT_MS, memoryLimitMb: SQL_MEMORY_LIMIT_MB },
    });
}));

router.post('/:id/problems', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const data = parseProblem(req.body, false, 'CODE');
    if (data.kind === 'SQL' && (data.sqlSchema !== undefined || data.sqlSolution !== undefined)) {
        await checkSqlSetup({ sqlSchema: (data.sqlSchema as string) ?? '', sqlSolution: (data.sqlSolution as string) ?? '', timeLimitMs: (data.timeLimitMs as number) ?? 2000 });
    }
    const used = (await prisma.problem.findMany({ where: { contestId: contest.id }, select: { index: true } })).map(p => p.index);
    const problem = await prisma.problem.create({
        data: { ...(data as Prisma.ProblemUncheckedCreateInput), title: data.title as string, contestId: contest.id, index: nextProblemIndex(used) },
    });
    res.status(201).json({ ...problem, tests: [] });
}));

router.patch('/:id/problems/:pid', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const problem = await problemOf(contest, req.params.pid);
    const data = parseProblem(req.body, true, problem.kind);
    const kind = (data.kind as ProblemKind | undefined) ?? problem.kind;
    if (kind !== problem.kind) {
        // Tests mean different things for the two types (stdin/stdout vs datasets)
        const [tests, submissions] = await Promise.all([
            prisma.testCase.count({ where: { problemId: problem.id } }),
            prisma.submission.count({ where: { problemId: problem.id } }),
        ]);
        if (tests > 0 || submissions > 0) throw new HttpError(409, 'Delete this problem\'s tests before changing its type');
    }

    // SQL: a new schema or reference query changes every expected result, and all of them must still run
    const recomputed: { id: string; expectedOutput: string }[] = [];
    if (kind === 'SQL') {
        const next: SqlSetup = {
            sqlSchema: (data.sqlSchema as string | undefined) ?? problem.sqlSchema,
            sqlSolution: (data.sqlSolution as string | undefined) ?? problem.sqlSolution,
            timeLimitMs: (data.timeLimitMs as number | undefined) ?? problem.timeLimitMs,
        };
        if (next.sqlSchema !== problem.sqlSchema || next.sqlSolution !== problem.sqlSolution || kind !== problem.kind) {
            const tests = await prisma.testCase.findMany({ where: { problemId: problem.id }, orderBy: { order: 'asc' }, select: { id: true, input: true } });
            if (tests.length === 0) await checkSqlSetup(next);
            for (const [i, test] of tests.entries()) {
                recomputed.push({ id: test.id, expectedOutput: await expectedFor(next, test.input, `Test ${i + 1} · `) });
            }
        }
    }
    const [updated] = await prisma.$transaction([
        prisma.problem.update({ where: { id: problem.id }, data }),
        ...recomputed.map(t => prisma.testCase.update({ where: { id: t.id }, data: { expectedOutput: t.expectedOutput } })),
    ]);
    // Points changed: rescale existing scores (each test stays worth an equal share)
    if (data.points !== undefined && data.points !== problem.points) {
        await prisma.$executeRaw`
            UPDATE "Submission"
            SET score = ROUND((${updated.points}::float8 * passed / NULLIF(total, 0))::numeric, 2)::float8
            WHERE "problemId" = ${problem.id} AND status = 'DONE'`;
        invalidateLeaderboard(contest.id);
    }
    res.json(updated);
}));

router.delete('/:id/problems/:pid', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const problem = await problemOf(contest, req.params.pid);
    // Problem letters name the participants' files and appear in standings
    const phase = phaseOf(contest);
    if (phase === 'LIVE' || phase === 'ENDED') throw new HttpError(409, 'Problems can\'t be deleted once the contest has started');
    await prisma.problem.delete({ where: { id: problem.id } });
    res.json({ message: 'Problem deleted' });
}));

// Judge every finished submission of a problem again (after fixing its tests)
router.post('/:id/problems/:pid/rejudge', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const problem = await problemOf(contest, req.params.pid);
    const { count } = await prisma.submission.updateMany({
        where: { problemId: problem.id, status: { in: ['DONE', 'ERROR'] } },
        data: { status: 'QUEUED', results: [], passed: 0, score: 0, verdict: null, startedAt: null, finishedAt: null, compileOutput: null },
    });
    invalidateLeaderboard(contest.id);
    pumpJudge();
    res.json({ requeued: count });
}));

router.get('/:id/problems/:pid/tests/:tid', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const problem = await problemOf(contest, req.params.pid);
    const test = await prisma.testCase.findFirst({ where: { id: req.params.tid, problemId: problem.id } });
    if (!test) throw new HttpError(404, 'Test not found');
    res.json(test);
}));

router.post('/:id/problems/:pid/tests', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const problem = await problemOf(contest, req.params.pid);
    const data = parseTest(req.body, false);
    const existing = await prisma.testCase.aggregate({ where: { problemId: problem.id }, _count: true, _max: { order: true } });
    if (existing._count >= MAX_TESTS_PER_PROBLEM) throw new HttpError(400, `At most ${MAX_TESTS_PER_PROBLEM} tests per problem`);
    if (problem.kind === 'SQL') data.expectedOutput = await expectedFor(problem, data.input ?? '');
    const test = await prisma.testCase.create({
        data: {
            problemId: problem.id,
            input: data.input ?? '',
            expectedOutput: data.expectedOutput ?? '',
            isSample: data.isSample ?? false,
            order: (existing._max.order ?? 0) + 1,
        },
    });
    await touchProblem(problem.id);
    res.status(201).json(test);
}));

router.patch('/:id/problems/:pid/tests/:tid', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const problem = await problemOf(contest, req.params.pid);
    const test = await prisma.testCase.findFirst({ where: { id: req.params.tid, problemId: problem.id } });
    if (!test) throw new HttpError(404, 'Test not found');
    const data = parseTest(req.body, true);
    if (problem.kind === 'SQL') {
        delete data.expectedOutput; // always computed
        if (data.input !== undefined) data.expectedOutput = await expectedFor(problem, data.input);
    }
    const updated = await prisma.testCase.update({ where: { id: test.id }, data });
    await touchProblem(problem.id);
    res.json(updated);
}));

router.delete('/:id/problems/:pid/tests/:tid', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const problem = await problemOf(contest, req.params.pid);
    const { count } = await prisma.testCase.deleteMany({ where: { id: req.params.tid, problemId: problem.id } });
    if (count === 0) throw new HttpError(404, 'Test not found');
    await touchProblem(problem.id);
    res.json({ message: 'Test deleted' });
}));

// Bulk upload: a zip or loose files (1.in/1.out, input/1.txt + output/1.txt, ...).
// Fields: mode = append | replace, sampleCount = mark the first N tests as samples (optional).
router.post('/:id/problems/:pid/tests/upload', upload.any(), handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const problem = await problemOf(contest, req.params.pid);
    const files = ((req as any).files || []) as Array<{ originalname: string; buffer: Buffer }>;
    // Folder uploads send each file's relative path in `paths[]`, in the same order
    const rawPaths = req.body.paths;
    const paths: string[] = Array.isArray(rawPaths) ? rawPaths : rawPaths ? [rawPaths] : [];
    const uploaded = expandUpload(files.map((f, i) => ({ name: paths[i] || f.originalname, data: f.buffer })));
    const parsed = problem.kind === 'SQL' ? sqlDatasets(uploaded) : pairTests(uploaded);
    if (problem.kind === 'SQL') {
        for (const test of parsed) test.expectedOutput = await expectedFor(problem, test.input, `${test.name} · `);
    }

    const replace = req.body.mode === 'replace';
    const sampleCount = req.body.sampleCount !== undefined && req.body.sampleCount !== ''
        ? intInRange(req.body.sampleCount, 'Sample count', 0, parsed.length)
        : null;
    const existing = await prisma.testCase.aggregate({ where: { problemId: problem.id }, _count: true, _max: { order: true } });
    if ((replace ? 0 : existing._count) + parsed.length > MAX_TESTS_PER_PROBLEM) {
        throw new HttpError(400, `At most ${MAX_TESTS_PER_PROBLEM} tests per problem`);
    }

    const start = replace ? 0 : existing._max.order ?? 0;
    await prisma.$transaction([
        ...(replace ? [prisma.testCase.deleteMany({ where: { problemId: problem.id } })] : []),
        prisma.testCase.createMany({
            data: parsed.map((t, i) => ({
                problemId: problem.id,
                input: normalizeNewlines(t.input),
                expectedOutput: normalizeNewlines(t.expectedOutput),
                isSample: sampleCount !== null ? i < sampleCount : t.isSample,
                order: start + i + 1,
            })),
        }),
    ]);
    await touchProblem(problem.id);
    res.status(201).json({ added: parsed.length, samples: parsed.filter((t, i) => (sampleCount !== null ? i < sampleCount : t.isSample)).length, names: parsed.map(t => t.name) });
}));

// ─── Participants: join, problems, code, run, submit ─────────────────────────

router.post('/:id/join', handle(async (req, res) => {
    const access = await loadAccess(req, req.params.id);
    if (access.isOwner) return res.json({ isOwner: true });
    if (access.participant) {
        if (access.participant.status === 'REMOVED') throw new HttpError(403, 'You have been removed from this contest');
        return res.json({ status: access.participant.status });
    }
    if (access.phase === 'ENDED') throw new HttpError(403, 'The contest has ended');
    const participant = await prisma.contestParticipant.create({ data: { contestId: access.contest.id, userId: access.user.id } });
    await logEvent(access.contest.id, access.user.id, 'JOIN');
    contestAdminChanged(access.contest.id, 'participants');
    invalidateLeaderboard(access.contest.id);
    res.status(201).json({ status: participant.status });
}));

// Problems with their sample tests only; hidden tests never leave the server
async function problemList(contest: Contest) {
    const [problems, samples] = await Promise.all([
        prisma.problem.findMany({
            where: { contestId: contest.id },
            orderBy: { index: 'asc' },
            include: { _count: { select: { tests: true } } },
        }),
        prisma.testCase.findMany({
            where: { isSample: true, problem: { contestId: contest.id } },
            orderBy: { order: 'asc' },
            select: { id: true, problemId: true, input: true, expectedOutput: true },
        }),
    ]);
    // The reference query (sqlSolution) never leaves the server
    return {
        problems: await Promise.all(problems.map(async p => ({
            id: p.id,
            index: p.index,
            title: p.title,
            statement: p.statement,
            points: p.points,
            timeLimitMs: p.timeLimitMs,
            memoryLimitMb: p.memoryLimitMb,
            kind: p.kind,
            ...(p.kind === 'SQL' ? { sqlSchema: p.sqlSchema, orderMatters: p.sqlOrderMatters } : {}),
            samples: p.kind === 'SQL'
                ? await Promise.all(samples.filter(t => t.problemId === p.id).map(async t => {
                    const tables = await sampleTables(p, t);
                    return {
                        input: t.input,
                        expectedOutput: '',
                        tables: Array.isArray(tables) ? tables : [],
                        tablesError: Array.isArray(tables) ? undefined : tables.error,
                        expected: clipTable(parseSqlTable(t.expectedOutput)),
                    };
                }))
                : samples.filter(t => t.problemId === p.id).map(t => ({ input: t.input, expectedOutput: t.expectedOutput })),
            testCount: p._count.tests,
        }))),
        judge: { backend: contestBackend(contest) },
    };
}

router.get('/:id/problems', handle(async (req, res) => {
    const access = await loadAccess(req, req.params.id);
    assertCanSeeProblems(access);
    res.json({ ...await problemList(access.contest), serverNow: serverNow() });
}));

// Loads the caller's file for a problem into their live editor doc, creating it from the language
// template the first time. After the contest ends, existing files can still be opened (read-only).
router.post('/:id/open', handle(async (req, res) => {
    const [access, row] = await Promise.all([loadAccess(req, req.params.id), findProblem(req.params.id, req.body?.problemId)]);
    const problem = found(row);
    const language = languageFor(access.contest, problem, req.body?.language);
    let canCreate = true;
    if (!access.isOwner) {
        if (access.phase === 'ENDED' && access.participant && access.participant.status !== 'REMOVED') canCreate = false;
        else assertCanCompete(access);
    }

    const workspaceId = contestWorkspaceId(access.contest, access.user.id);
    const filePath = solutionPath(problem.index, language);
    await whenLive(workspaceId); // the page calls this while its editor is still connecting
    const result = await inWorkspace(workspaceId, async () => {
        const abs = gitService.resolveFilePath(workspaceId, filePath);
        if (!fs.existsSync(abs)) {
            if (!canCreate) throw new HttpError(404, 'No code was written for this problem in this language');
            gitService.writeFile(workspaceId, filePath, language.template);
            // Into the editor first, so it isn't waiting for the database
            const opened = openFile(workspaceId, filePath, access.user.id);
            await persist(workspaceId, () => store.upsertFile(workspaceId, filePath, Buffer.from(language.template, 'utf-8')));
            return opened;
        }
        return openFile(workspaceId, filePath, access.user.id);
    });
    if (!result.ok) throw new HttpError(result.status, result.error);
    res.json({ path: filePath, readOnly: !canCreate });
}));

// Run against the sample tests, or with custom input. Not stored and not scored.
router.post('/:id/run', contestRunLimiter, handle(async (req, res) => {
    const [access, row] = await Promise.all([loadAccess(req, req.params.id), findProblem(req.params.id, req.body?.problemId)]);
    assertCanCompete(access);
    const problem = found(row);
    const { code, language } = validateSubmission(access.contest, problem, req.body);
    if (problem.kind === 'SQL') return res.json(await runSqlForParticipant(problem, code, req.body));
    const backend = sampleBackend(access.contest);
    const limits = {
        timeLimitMs: problem.timeLimitMs,
        memoryLimitMb: problem.memoryLimitMb,
        priority: PRIORITY_INTERACTIVE,
        signal: clientGone(res), // the participant closed the tab: give the Wandbox slot back
        backend,
    };

    if (req.body?.mode === 'custom') {
        const stdin = normalizeNewlines(typeof req.body.stdin === 'string' ? req.body.stdin : '');
        if (byteLength(stdin) > MAX_CUSTOM_INPUT_BYTES) throw new HttpError(400, 'Custom input is larger than 256 KB');
        const run = await runForJudge({ code, language: language.id, stdin, ...limits });
        return res.json({
            mode: 'custom',
            kind: run.kind,
            stdout: clip(run.stdout),
            stderr: clip(run.stderr),
            compileOutput: clip(run.compileOutput),
            timeMs: run.timeMs,
            timeExact: run.timeExact,
            message: run.message,
        });
    }

    const samples = await prisma.testCase.findMany({
        where: { problemId: problem.id, isSample: true },
        orderBy: { order: 'asc' },
        take: MAX_SAMPLE_RUNS,
    });
    if (samples.length === 0) throw new HttpError(400, 'This problem has no sample tests. Use custom input instead.');
    // All samples in one request when the language allows it (instead of one per sample)
    let batched: Array<JudgeRun | null> = [];
    if (canBatch(language.id, backend)) {
        const batch = await runBatchForJudge({
            code, language: language.id, inputs: samples.map(s => s.input),
            timeLimitMs: limits.timeLimitMs, memoryLimitMb: limits.memoryLimitMb, stopAfterTle: true,
            priority: PRIORITY_INTERACTIVE, signal: limits.signal, backend,
        });
        if (batch.kind === 'runs') batched = batch.runs;
        else if (batch.kind === 'ce') {
            batched = [{ kind: 'ce', stdout: '', stderr: '', compileOutput: batch.compileOutput, timeMs: 0, timeExact: false }];
        }
    }
    const results = [];
    let compileOutput: string | null = null;
    for (const [i, sample] of samples.entries()) {
        const run = batched[i] ?? await runForJudge({ code, language: language.id, stdin: sample.input, ...limits });
        const verdict = verdictForRun(run, sample.expectedOutput);
        results.push({
            verdict,
            stdout: clip(run.stdout),
            stderr: clip(run.stderr),
            timeMs: run.timeMs,
            timeExact: run.timeExact,
            input: clip(sample.input),
            expected: clip(sample.expectedOutput),
            message: run.message,
        });
        if (verdict === 'CE') {
            compileOutput = clip(run.compileOutput);
            break;
        }
        if (verdict === 'TLE' || verdict === 'IE') break;
    }
    res.json({ mode: 'samples', results, compileOutput, totalSamples: samples.length });
}));

// SQL problems: run on the sample datasets (compared with their expected results), or on the schema
// plus the participant's own INSERTs (custom)
async function runSqlForParticipant(problem: Problem, code: string, body: any) {
    const timeLimitMs = problem.timeLimitMs;
    if (body?.mode === 'custom') {
        const data = typeof body.stdin === 'string' ? body.stdin : '';
        if (byteLength(data) > MAX_CUSTOM_INPUT_BYTES) throw new HttpError(400, 'Custom data is larger than 256 KB');
        const run = await runSql({ schema: problem.sqlSchema, data, query: code, timeLimitMs });
        const message = sqlRunMessage(run).replace(/^Data: /, 'Your extra data: ');
        return {
            mode: 'custom' as const,
            kind: run.kind === 'setup-error' ? 're' : run.kind,
            stdout: '',
            stderr: clip(message),
            compileOutput: '',
            timeMs: run.timeMs ?? 0,
            timeExact: true,
            table: clipTable(run.table),
            message: run.kind === 'ie' ? message : undefined,
        };
    }
    const samples = await prisma.testCase.findMany({
        where: { problemId: problem.id, isSample: true },
        orderBy: { order: 'asc' },
        take: MAX_SAMPLE_RUNS,
    });
    if (samples.length === 0) throw new HttpError(400, 'This problem has no sample tests. Use custom data instead.');
    const results = [];
    for (const sample of samples) {
        const run = await runSql({ schema: problem.sqlSchema, data: sample.input, query: code, timeLimitMs });
        const verdict = verdictForSql(run, sample.expectedOutput, problem.sqlOrderMatters);
        results.push({
            verdict,
            stdout: '',
            stderr: clip(sqlRunMessage(run)),
            timeMs: run.timeMs ?? 0,
            timeExact: true,
            input: clip(sample.input),
            expected: '',
            table: clipTable(run.table),
            expectedTable: clipTable(parseSqlTable(sample.expectedOutput)),
            message: verdict === 'IE' ? run.message : undefined,
        });
    }
    return { mode: 'samples' as const, results, compileOutput: null, totalSamples: samples.length };
}

router.post('/:id/submit', contestSubmitLimiter, handle(async (req, res) => {
    const user = requireAccount(req);
    const problemId = String(req.body?.problemId ?? '');
    const [access, row, testCount, inFlight] = await Promise.all([
        loadAccess(req, req.params.id),
        findProblem(req.params.id, problemId),
        prisma.testCase.count({ where: { problemId } }),
        prisma.submission.count({
            where: { contestId: req.params.id, userId: user.id, status: { in: ['QUEUED', 'RUNNING'] } },
        }),
    ]);
    assertCanCompete(access);
    const problem = found(row);
    const { code, language } = validateSubmission(access.contest, problem, req.body);
    if (testCount === 0) throw new HttpError(400, 'This problem has no test cases yet');
    // One submission at a time per person keeps the shared judge fair
    if (inFlight > 0) throw new HttpError(429, 'Your previous submission is still being judged');

    const submission = await prisma.submission.create({
        data: {
            contestId: access.contest.id,
            problemId: problem.id,
            userId: access.user.id,
            language: language.id,
            code,
            total: testCount,
        },
        select: SUBMISSION_SUMMARY,
    });
    pumpJudge();
    contestAdminChanged(access.contest.id, 'submissions');
    res.status(201).json(submission);
}));

// The caller's own submissions (newest first)
router.get('/:id/submissions', handle(async (req, res) => {
    const access = await loadAccess(req, req.params.id);
    if (!access.isOwner && !access.participant) throw new HttpError(403, 'Join the contest first');
    const submissions = await ownSubmissions(access.contest.id, access.user.id, req.query.problem ? String(req.query.problem) : undefined);
    res.json({ submissions, serverNow: serverNow() });
}));

router.get('/:id/submissions/:sid', handle(async (req, res) => {
    const access = await loadAccess(req, req.params.id);
    const submission = await prisma.submission.findFirst({
        where: { id: req.params.sid, contestId: access.contest.id },
        include: { user: { select: { username: true } }, problem: { select: { index: true, title: true } } },
    });
    if (!submission || (!access.isOwner && submission.userId !== access.user.id)) throw new HttpError(404, 'Submission not found');
    res.json({
        ...submission,
        queuePosition: await queuePosition(submission),
        serverNow: serverNow(),
    });
}));

router.post('/:id/submissions/:sid/rejudge', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const { count } = await prisma.submission.updateMany({
        where: { id: req.params.sid, contestId: contest.id, status: { in: ['DONE', 'ERROR'] } },
        data: { status: 'QUEUED', results: [], passed: 0, score: 0, verdict: null, startedAt: null, finishedAt: null, compileOutput: null },
    });
    if (count === 0) throw new HttpError(409, 'Only a finished submission can be rejudged');
    invalidateLeaderboard(contest.id);
    pumpJudge();
    res.json({ requeued: count });
}));

router.get('/:id/leaderboard', handle(async (req, res) => {
    const [access, problems] = await Promise.all([
        loadAccess(req, req.params.id),
        prisma.problem.findMany({
            where: { contestId: req.params.id },
            orderBy: { index: 'asc' },
            select: { id: true, index: true, title: true, points: true },
        }),
    ]);
    if (!access.isOwner && !access.participant) throw new HttpError(403, 'Join the contest first');
    const hidden = !access.isOwner && access.contest.leaderboard === 'AFTER_END' && access.phase !== 'ENDED';
    if (hidden) return res.json({ hidden: true, problems, rows: [], serverNow: serverNow() });
    res.json({ hidden: false, problems, rows: await getLeaderboard(access.contest), serverNow: serverNow() });
}));

// Proctoring events from the participant's browser (only when the contest has proctoring on)
router.post('/:id/proctor', contestEventLimiter, handle(async (req, res) => {
    const access = await loadAccess(req, req.params.id);
    const participant = access.participant;
    if (!participant || access.phase !== 'LIVE' || !access.contest.proctoring) return res.json({ blocked: false, ignored: true });

    const type = String(req.body?.type ?? '');
    if (type === 'TAB_SWITCH') {
        const reason = 'Blocked automatically: too many tab switches';
        const max = access.contest.maxTabSwitches;
        // Count and decide the block in one statement, so two quick switches can't both read the old count
        // The locking subquery in FROM runs before the update and captures the status it replaces, so exactly
        // one request (the one that crosses the limit) sees the ACTIVE -> BLOCKED change and logs it
        const [updated] = await prisma.$queryRaw<Array<{ status: string; blockedReason: string | null; tabSwitchCount: number; wasActive: boolean }>>`
            UPDATE "ContestParticipant" p
            SET "tabSwitchCount" = p."tabSwitchCount" + 1,
                "status" = CASE WHEN p."status" = 'ACTIVE' AND p."tabSwitchCount" + 1 >= ${max}::int
                                THEN 'BLOCKED'::"ContestParticipantStatus" ELSE p."status" END,
                "blockedReason" = CASE WHEN p."status" = 'ACTIVE' AND p."tabSwitchCount" + 1 >= ${max}::int
                                       THEN ${reason} ELSE p."blockedReason" END
            FROM (
                SELECT "id", "status" AS "oldStatus" FROM "ContestParticipant" WHERE "id" = ${participant.id} FOR UPDATE
            ) old
            WHERE p."id" = old."id"
            RETURNING p."status"::text AS "status", p."blockedReason", p."tabSwitchCount",
                      (old."oldStatus" = 'ACTIVE') AS "wasActive"`;
        if (!updated) throw new HttpError(404, 'Join the contest first');
        const blockedNow = updated.wasActive && updated.status === 'BLOCKED';
        if (blockedNow) {
            setReadOnly(contestKey(access.contest.id, access.user.id), true);
            notifyUser(access.user.id, { type: 'contest-status', contestId: access.contest.id, status: 'BLOCKED' });
        }
        contestAdminChanged(access.contest.id, 'participants'); // the monitor shows tab-switch counts
        await logEvent(access.contest.id, access.user.id, 'TAB_SWITCH', { count: updated.tabSwitchCount });
        if (blockedNow) await logEvent(access.contest.id, access.user.id, 'BLOCK', { reason, automatic: true });
        return res.json({
            blocked: updated.status === 'BLOCKED',
            reason: updated.blockedReason,
            tabSwitchCount: updated.tabSwitchCount,
            maxTabSwitches: max,
        });
    }
    if (type === 'FULLSCREEN_EXIT' || type === 'PASTE') {
        await logEvent(access.contest.id, access.user.id, type, type === 'PASTE' ? { length: Number(req.body?.length) || 0 } : undefined);
        return res.json({ blocked: participant.status === 'BLOCKED' });
    }
    throw new HttpError(400, 'Unknown event type');
}));

// ─── Organizer: live monitor ─────────────────────────────────────────────────

router.get('/:id/monitor', handle(async (req, res) => {
    const { contest } = await loadOwned(req, req.params.id);
    const [problems, participants, events, submissions, queued] = await Promise.all([
        prisma.problem.findMany({ where: { contestId: contest.id }, orderBy: { index: 'asc' }, select: { id: true, index: true, title: true, points: true } }),
        prisma.contestParticipant.findMany({
            where: { contestId: contest.id },
            orderBy: { joinedAt: 'asc' },
            include: { user: { select: { username: true } } },
        }),
        prisma.contestEvent.findMany({
            where: { contestId: contest.id },
            orderBy: { createdAt: 'desc' },
            take: 100,
            include: { user: { select: { username: true } } },
        }),
        prisma.submission.findMany({
            where: { contestId: contest.id },
            orderBy: { createdAt: 'desc' },
            take: 100,
            select: {
                id: true, userId: true, problemId: true, language: true, status: true, verdict: true,
                passed: true, total: true, score: true, createdAt: true, user: { select: { username: true } },
            },
        }),
        prisma.submission.count({ where: { contestId: contest.id, status: 'QUEUED' } }),
    ]);
    res.json({
        contest: contestSummary(contest),
        problems,
        participants: participants.map(p => ({
            userId: p.userId,
            username: p.user.username,
            status: p.status,
            tabSwitchCount: p.tabSwitchCount,
            blockedReason: p.blockedReason,
            joinedAt: p.joinedAt,
        })),
        leaderboard: await getLeaderboard(contest),
        events: events.map(e => ({ id: e.id, type: e.type, userId: e.userId, username: e.user?.username ?? null, details: e.details, createdAt: e.createdAt })),
        submissions: submissions.map(s => ({ ...s, username: s.user.username, user: undefined })),
        judge: {
            backend: contestBackend(contest),
            pinned: isBackend(contest.judgeBackend),
            online: isBackendAvailable(contestBackend(contest)),
            runners: runnersSummary().length,
            queued,
            backlog: executionBacklog(),
        },
        serverNow: serverNow(),
    });
}));

router.post('/:id/participants/:uid/:action', handle(async (req, res) => {
    const { contest, user } = await loadOwned(req, req.params.id);
    const participant = await prisma.contestParticipant.findUnique({
        where: { contestId_userId: { contestId: contest.id, userId: req.params.uid } },
    });
    if (!participant) throw new HttpError(404, 'Participant not found');

    const action = req.params.action;
    let data: Prisma.ContestParticipantUpdateInput;
    if (action === 'block') {
        data = { status: 'BLOCKED', blockedReason: text(req.body?.reason, 'Reason', 300) || 'Blocked by the organizer' };
    } else if (action === 'unblock') {
        data = { status: 'ACTIVE', blockedReason: null, tabSwitchCount: 0 };
    } else if (action === 'remove') {
        data = { status: 'REMOVED', blockedReason: 'Removed by the organizer' };
    } else {
        throw new HttpError(400, 'Unknown action');
    }
    const updated = await prisma.contestParticipant.update({ where: { id: participant.id }, data });
    // Apply to the participant's open editor too, not only to their next connection
    const key = contestKey(contest.id, participant.userId);
    if (action === 'remove') closeSockets(key, 4003, 'removed');
    else setReadOnly(key, action === 'block' || phaseOf(contest) !== 'LIVE');
    notifyUser(participant.userId, { type: 'contest-status', contestId: contest.id, status: updated.status });
    contestAdminChanged(contest.id, 'participants');
    await logEvent(contest.id, participant.userId, action.toUpperCase() as 'BLOCK' | 'UNBLOCK' | 'REMOVE', { by: user.username });
    invalidateLeaderboard(contest.id);
    res.json({ status: updated.status });
}));

export default router;
