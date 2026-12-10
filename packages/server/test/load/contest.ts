// The contest scenario: P people in one contest, S of them submit at the same moment, and everyone is
// subscribed to the contest's events topic. Measures
//   - how long submissions take to come back with a verdict (queue, judge, runner and database together)
//   - whether every verdict is right (the solution is correct, so every test should pass)
//   - how fast the organizer ending the contest reaches P subscribers (push latency, this machine's clock)
//
// Judging needs a runner: Wandbox allows about 10 runs a minute, which would measure Wandbox, not this
// server. On production the contest is pinned to the runner connected to it; locally there is none, so run this
// against a server with a runner (docs/runner.md) or against production.

import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { http } from './api.ts';
import type { TestUser } from './db.ts';
import type { RunContext } from './steps.ts';
import { fmt, log, pool, sleep, summarize } from './util.ts';
import type { Summary } from './util.ts';

const SOLUTION = 'a, b = map(int, input().split())\nprint(a + b)\n';
const TESTS: { input: string; output: string }[] = [
    { input: '1 2\n', output: '3\n' },
    { input: '10 20\n', output: '30\n' },
    { input: '-5 5\n', output: '0\n' },
    { input: '100000 200000\n', output: '300000\n' },
    { input: '0 0\n', output: '0\n' },
    { input: '7 8\n', output: '15\n' },
];

export interface ContestResult {
    profile: string;
    participants: number;
    submitters: number;
    judgeBackend: string | null;
    judgeInfo: unknown;
    joinFailures: number;
    subscribers: { requested: number; subscribed: number };
    submit: { accepted: number; rejected: { status: number; error: string }[]; httpMs: Summary };
    verdicts: Record<string, number>;
    allCorrect: boolean;
    timeToVerdictMs: Summary;
    timedOut: number;
    pushesDuringJudging: number;
    endPush: { received: number; expected: number; latencyMs: Summary };
    notes: string[];
}

interface Subscriber {
    user: TestUser;
    ws: WebSocket;
    subscribed: boolean;
    messages: number[]; // performance.now() of every contest-wide message
    progress: Map<string, number>; // submission id -> how many updates arrived for it (the personal topic)
}

export async function runContest(ctx: RunContext, opts: { participants: number; submitters: number }): Promise<ContestResult> {
    const { cfg, prisma } = ctx;
    const people = ctx.users.slice(0, opts.participants);
    if (people.length < opts.participants) throw new Error(`the contest needs ${opts.participants} users, ${ctx.users.length} were seeded`);
    const submitters = people.slice(0, Math.min(opts.submitters, people.length));
    const owner = people[0];
    const notes: string[] = [];
    log(`── contest: ${opts.participants} participants, ${submitters.length} submit at once, on ${ctx.profile}`);

    // Seed the contest directly (as the organizer's UI would through many calls), already running
    const now = Date.now();
    const contest = await prisma.contest.create({
        data: {
            code: `CT-LT${ctx.runId.toUpperCase()}`,
            title: `load test ${ctx.runId}`,
            ownerId: owner.id,
            startsAt: new Date(now - 60_000),
            endsAt: new Date(now + 40 * 60_000),
            durationMinutes: 40,
            judgeBackend: cfg.target === 'prod' ? 'runner' : null,
            problems: {
                create: {
                    index: 'A', title: 'A + B', statement: 'Print a + b.', points: 100, timeLimitMs: 2000,
                    tests: { create: TESTS.map((t, i) => ({ input: t.input, expectedOutput: t.output, isSample: i < 2, order: i })) },
                },
            },
        },
        include: { problems: true },
    });
    const problemId = contest.problems[0].id;
    const judge = await http(cfg, owner.token, 'GET', `/contests/${contest.id}/judge-info`);
    log(`   judge info: ${JSON.stringify(judge.json).slice(0, 300)}`);

    // Everyone joins through the real endpoint
    const joins = await pool(people.slice(1), 10, p => http(cfg, p.token, 'POST', `/contests/${contest.id}/join`));
    const joinFailures = joins.filter(r => r.status !== 201 && r.status !== 200).length;
    if (joinFailures) notes.push(`${joinFailures} participants could not join`);

    // Everyone subscribes to the contest's events topic, as an open contest page does
    const subs: Subscriber[] = await pool(people, 20, async user => {
        const ws = new WebSocket(`${cfg.wsUrl}/_/events?mode=events&token=${user.token}`);
        const sub: Subscriber = { user, ws, subscribed: false, messages: [], progress: new Map() };
        ws.on('message', raw => {
            let frame: any;
            try {
                frame = JSON.parse(String(raw));
            } catch {
                return;
            }
            if (frame.op === 'ok' && frame.ref === 1) sub.subscribed = true;
            if (frame.op !== 'msg') return;
            if (frame.topic !== 'user') sub.messages.push(performance.now());
            else if (frame.data?.type === 'submission') sub.progress.set(frame.data.id, (sub.progress.get(frame.data.id) ?? 0) + 1);
        });
        ws.on('error', () => undefined);
        await new Promise<void>(resolve => {
            ws.once('open', () => {
                ws.send(JSON.stringify({ op: 'sub', topic: 'user', ref: 2 }));
                ws.send(JSON.stringify({ op: 'sub', topic: `contest:${contest.id}`, ref: 1 }));
                resolve();
            });
            ws.once('close', () => resolve());
            setTimeout(resolve, 20_000);
        });
        return sub;
    });
    for (let waited = 0; waited < 20_000 && subs.some(s => !s.subscribed && s.ws.readyState === WebSocket.OPEN); waited += 200) await sleep(200);
    const subscribed = subs.filter(s => s.subscribed).length;
    log(`   ${subscribed}/${subs.length} subscribed to the events topic`);
    if (subscribed < subs.length) notes.push(`${subs.length - subscribed} events subscriptions failed`);

    // Everyone presses Submit at the same moment
    const t0 = performance.now();
    const messagesBefore = subs.reduce((n, s) => n + s.messages.length, 0);
    const outcomes = await Promise.all(
        submitters.map(async user => {
            const started = performance.now();
            const r = await http(cfg, user.token, 'POST', `/contests/${contest.id}/submit`, { problemId, language: 'python', code: SOLUTION });
            return { user, r, httpMs: performance.now() - started };
        }),
    );
    const accepted = outcomes.filter(o => o.r.status === 201);
    const rejected = outcomes.filter(o => o.r.status !== 201).map(o => ({ status: o.r.status, error: String(o.r.json?.error ?? '') }));
    log(`   ${accepted.length}/${submitters.length} submissions accepted${rejected.length ? ` (${rejected[0].status}: ${rejected[0].error})` : ''}`);

    // Like the contest page: refetch the submission when the personal topic says it changed, and every 3 s as a fallback
    const done = new Map<string, { ms: number; verdict: string; passed: number; total: number; status: string }>();
    const deadline = t0 + 180_000;
    await Promise.all(
        accepted.map(async ({ user, r }) => {
            const sid = r.json.id as string;
            const sub = subs.find(s => s.user.id === user.id)!;
            let seen = 0;
            let lastFetch = 0;
            while (performance.now() < deadline && !ctx.abort.reason) {
                const updates = sub.progress.get(sid) ?? 0;
                if (updates > seen || performance.now() - lastFetch > 3000) {
                    seen = updates;
                    lastFetch = performance.now();
                    const got = await http(cfg, user.token, 'GET', `/contests/${contest.id}/submissions/${sid}`);
                    if (got.status === 200 && (got.json.status === 'DONE' || got.json.status === 'ERROR')) {
                        done.set(sid, { ms: performance.now() - t0, verdict: String(got.json.verdict ?? got.json.status), passed: got.json.passed, total: got.json.total, status: got.json.status });
                        return;
                    }
                }
                await sleep(150);
            }
        }),
    );
    const pushesDuringJudging = subs.reduce((n, s) => n + s.messages.length, 0) - messagesBefore;
    const verdicts: Record<string, number> = {};
    for (const v of done.values()) verdicts[v.verdict] = (verdicts[v.verdict] ?? 0) + 1;
    const timedOut = accepted.length - done.size;
    const allCorrect = done.size > 0 && [...done.values()].every(v => v.status === 'DONE' && v.verdict === 'AC' && v.passed === v.total);
    if (timedOut) notes.push(`${timedOut} submissions had no verdict after 180 s (is a runner connected to this server?)`);
    if (done.size && !allCorrect) notes.push(`wrong verdicts for a correct solution: ${JSON.stringify(verdicts)}`);
    log(`   ${done.size}/${accepted.length} judged, verdicts ${JSON.stringify(verdicts)}; time to verdict p50 ${fmt(summarize([...done.values()].map(v => v.ms)).p50)} ms, max ${fmt(summarize([...done.values()].map(v => v.ms)).max)} ms`);

    // The organizer ends the contest: every open page hears about it
    await sleep(2000);
    const tEnd = performance.now();
    const end = await http(cfg, owner.token, 'POST', `/contests/${contest.id}/end`);
    if (end.status !== 200) notes.push(`ending the contest failed: ${end.status} ${JSON.stringify(end.json)}`);
    await sleep(8000);
    const pushLatencies = subs.flatMap(s => {
        const first = s.messages.find(t => t >= tEnd);
        return first === undefined ? [] : [first - tEnd];
    });
    if (pushLatencies.length < subscribed) notes.push(`${subscribed - pushLatencies.length} of ${subscribed} subscribers did not hear that the contest ended`);
    for (const s of subs) s.ws.close();

    const result: ContestResult = {
        profile: ctx.profile,
        participants: opts.participants,
        submitters: submitters.length,
        judgeBackend: cfg.target === 'prod' ? 'runner' : null,
        judgeInfo: judge.json,
        joinFailures,
        subscribers: { requested: subs.length, subscribed },
        submit: { accepted: accepted.length, rejected, httpMs: summarize(outcomes.map(o => o.httpMs)) },
        verdicts,
        allCorrect,
        timeToVerdictMs: summarize([...done.values()].map(v => v.ms)),
        timedOut,
        pushesDuringJudging,
        endPush: { received: pushLatencies.length, expected: subscribed, latencyMs: summarize(pushLatencies) },
        notes,
    };
    const l = result.endPush.latencyMs;
    log(`   ending the contest reached ${result.endPush.received}/${subscribed} subscribers: p50 ${fmt(l.p50)} ms, p95 ${fmt(l.p95)} ms, max ${fmt(l.max)} ms (includes the end request itself)`);
    fs.mkdirSync(ctx.outDir, { recursive: true });
    fs.writeFileSync(path.join(ctx.outDir, `contest-${opts.participants}.json`), JSON.stringify(result, null, 2));
    return result;
}
