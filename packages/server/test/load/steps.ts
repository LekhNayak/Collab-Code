// One step of a scenario: R rooms of N people typing for a while, then the checks.
//
//   1. seed the rooms in the database, put a realistic file in each (the app's own REST calls)
//   2. start worker threads, connect everyone (staggered, as people arrive), type for the step's duration
//      (optionally: drop some sockets, or restart the server container)
//   3. stop typing, wait for everyone to be back online and for autosave
//   4. integrity, per room: every client's text identical, a brand-new client sees the same text (that is the
//      server's live document), Postgres holds the same text after a flush, the container's disk too when it is
//      local; every marker typed is in the text exactly once; the length equals what was inserted minus deleted
//   5. close everyone, wait, and read Postgres again: the "last person left" save
//   6. latency, connection and server numbers

import fs from 'node:fs';
import path from 'node:path';
import { Cluster } from './cluster.ts';
import type { Config } from './config.ts';
import { http } from './api.ts';
import { readStoredFile, roomPrefix, seedRoom } from './db.ts';
import type { Prisma, TestUser } from './db.ts';
import { cpuUsageUs, readContainerFile } from './docker.ts';
import type { Sampler, ServerSummary } from './sampler.ts';
import { DEFAULT_MODEL, FILE_LINES, fillerLine, VUser } from './vuser.ts';
import type { Counters, Model, Snapshot, UserSpec } from './vuser.ts';
import { fmt, log, pool, sha1, sleep, summarize } from './util.ts';
import type { Summary } from './util.ts';

export interface RunContext {
    cfg: Config;
    prisma: Prisma;
    runId: string;
    users: TestUser[];
    sampler: Sampler;
    outDir: string;
    /** Most worker threads to use */
    workers: number;
    /** The server is the local container: its disk can be read for the integrity check */
    localContainer: boolean;
    /** Name of the server profile, for the results ("render-free (production)", "0.1 CPU container", ...) */
    profile: string;
    abort: { reason: string | null };
    stepNo: number;
}

export interface StepSpec {
    label: string;
    rooms: number;
    perRoom: number;
    durationS: number;
    settleS?: number;
    connectStaggerMs?: number;
    /** `never`: the negative control, where the connection is cut for good and the integrity check must report the loss */
    drop?: { fraction: number; offlineMinMs: number; offlineMaxMs: number; never?: boolean };
    /** Something that happens to the server during typing (the restart test) */
    event?: { atS: number; name: string; run: () => Promise<Record<string, unknown>> };
}

export interface RoomIntegrity {
    room: string;
    clients: number;
    distinctClientTexts: number;
    freshClientMatches: boolean | null;
    postgresMatches: boolean | null;
    postgresAfterCloseMatches: boolean | null;
    diskMatches: boolean | null;
    markersExpected: number;
    markersMissing: number;
    missingKeys?: string[];
    markersDuplicated: number;
    charsExpected: number;
    charsActual: number;
    flushSaved: boolean | null;
    notes: string[];
}

export interface StepResult {
    label: string;
    profile: string;
    target: string;
    startedAt: string;
    spec: Omit<StepSpec, 'event'> & { event?: string };
    users: number;
    rooms: number;
    workers: number;
    connect: { ok: number; failed: number; totalMs: number; perUserMs: Summary; errors: string[] };
    typingSeconds: number;
    latency: Summary;
    /** Samples taken after the first quarter of the typing window: what the room does once it is warm */
    latencyAfterWarmup: Summary;
    latencyByQuarter: Summary[];
    latencyTrend: number | null;
    generator: { loopP99MaxMs: number; loopMaxMs: number; saturated: boolean };
    edits: { keystrokes: number; markers: number; deletes: number; charsInserted: number; charsDeleted: number };
    connections: { closes: number; refusals: number; errors: number; reconnects: number; drops: number; rebinds: number; usersOffline: number };
    recoveryMs: number | null;
    /** After everyone is back online: how long until every client holds the same text */
    convergence: { ms: number; converged: boolean; distinctTexts: number };
    event: Record<string, unknown> | null;
    integrity: {
        ok: boolean;
        roomsChecked: number;
        roomsClean: number;
        markersSent: number;
        markersMissing: number;
        markersDuplicated: number;
        charsMissing: number;
        rooms: RoomIntegrity[];
    };
    server: ServerSummary;
    /** Local container only: CPU time used while people typed, and per keystroke */
    serverCpu: { seconds: number; msPerKeystroke: number } | null;
    verdict: { ok: boolean; stopRamp: boolean; notes: string[] };
}

export const FILE = DEFAULT_MODEL.file;

/** A realistic starting file: 120 numbered lines of Python */
export const initialContent = () => Array.from({ length: FILE_LINES }, (_, i) => fillerLine(i)).join('\n') + '\n';

const workersFor = (ctx: RunContext, users: number) => Math.max(1, Math.min(ctx.workers, Math.ceil(users / 15)));

const concat = (parts: Float64Array[]) => {
    const out = new Float64Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
        out.set(p, at);
        at += p.length;
    }
    return out;
};

export async function runStep(ctx: RunContext, spec: StepSpec, model: Model = DEFAULT_MODEL): Promise<StepResult> {
    ctx.stepNo++;
    const total = spec.rooms * spec.perRoom;
    if (total > ctx.users.length) throw new Error(`${spec.label} needs ${total} users but only ${ctx.users.length} were seeded`);
    const urls = { apiUrl: ctx.cfg.apiUrl, wsUrl: ctx.cfg.wsUrl };
    const startedAt = new Date().toISOString();
    log(`── ${spec.label}: ${spec.rooms} room(s) x ${spec.perRoom} = ${total} users, typing ${spec.durationS} s on ${ctx.profile}`);

    // 1. rooms and users
    const L0 = initialContent().length;
    const roomIds: string[] = [];
    const specs: UserSpec[] = [];
    const roomMembers = new Map<string, TestUser[]>();
    let at = 0;
    for (let r = 0; r < spec.rooms; r++) {
        const room = `${roomPrefix(ctx.runId)}S${String(ctx.stepNo).padStart(2, '0')}R${String(r).padStart(3, '0')}`;
        const members = ctx.users.slice(at, at + spec.perRoom);
        at += spec.perRoom;
        roomIds.push(room);
        roomMembers.set(room, members);
        members.forEach((u, i) => {
            const global = specs.length;
            specs.push({
                id: u.id, username: u.username, token: u.token, room, index: i, global,
                shared: i % 5 === 4, // one in five types at a spot shared with the others: real concurrent editing
                seed: parseInt(sha1(`${ctx.runId}/${ctx.stepNo}/${global}`).slice(0, 8), 16),
            });
        });
    }
    await pool(roomIds, 6, async room => {
        const members = roomMembers.get(room)!;
        await seedRoom(ctx.prisma, room, members);
        const put = await http(ctx.cfg, members[0].token, 'PUT', `/git/file/${room}/${FILE}`, { content: initialContent() });
        if (put.status !== 200) throw new Error(`could not create ${FILE} in ${room}: ${put.status} ${JSON.stringify(put.json)}`);
    });

    const cluster = new Cluster(specs, model, urls, workersFor(ctx, total));
    const windowStart = Date.now();
    let typingStart = 0;
    let typingEnd = 0;
    let eventDone: Promise<Record<string, unknown>> | null = null;
    let eventTimer: ReturnType<typeof setTimeout> | null = null;
    let eventActive = false; // while the server is being restarted, its health check is expected to fail
    const notes: string[] = [];

    try {
        // 2. connect and type
        const connectReplies = await cluster.request('connect', { staggerMs: spec.connectStaggerMs ?? 40, timeoutMs: 90_000 }, 10 * 60_000);
        const connected = connectReplies.reduce((n, r) => n + r.connected, 0);
        const connectErrors: string[] = connectReplies.flatMap(r => r.errors.map((e: any) => e.error));
        const connectMs = Math.max(...connectReplies.map(r => r.ms));
        log(`   connected ${connected}/${total} in ${fmt(connectMs / 1000)} s${connectErrors.length ? ` (${connectErrors.length} failed: ${[...new Set(connectErrors)].slice(0, 2).join('; ')})` : ''}`);

        const cpuBefore = ctx.localContainer ? await cpuUsageUs() : null;
        let cpuAfter: number | null = null;
        if (connected >= total * 0.5) {
            typingStart = Date.now();
            await cluster.request('start');
            if (spec.drop) await cluster.request('drop', { ...spec.drop, windowMs: spec.durationS * 1000, seed: ctx.stepNo * 7919 });
            if (spec.event) {
                const { event } = spec;
                eventDone = new Promise(resolve => {
                    eventTimer = setTimeout(() => {
                        log(`   >> ${event.name}`);
                        eventActive = true;
                        const finish = (value: Record<string, unknown>) => {
                            ctx.sampler.resetHealth(); // before the typing loop can see the outage as a failure
                            eventActive = false;
                            resolve(value);
                        };
                        event.run().then(finish, err => finish({ error: String(err?.message ?? err) }));
                    }, event.atS * 1000);
                });
            }
            while (Date.now() - typingStart < spec.durationS * 1000) {
                if (ctx.abort.reason) {
                    notes.push(`ended early: ${ctx.abort.reason}`);
                    break;
                }
                if (!eventActive && ctx.sampler.unhealthy) {
                    notes.push(`ended early: ${ctx.sampler.unhealthy}`);
                    break;
                }
                await sleep(250);
            }
            await cluster.request('stop');
            typingEnd = Date.now();
            cpuAfter = ctx.localContainer ? await cpuUsageUs() : null;
        } else {
            notes.push(`only ${connected} of ${total} users could connect: not typing`);
            typingStart = typingEnd = Date.now();
        }

        // The server event (a restart) may outlast the typing
        let eventResult: Record<string, unknown> | null = null;
        if (eventTimer && eventDone) eventResult = await eventDone;

        // 3. everyone back online, autosave done
        const recoveryStart = Date.now();
        const online = await cluster.request('waitOnline', { timeoutMs: 180_000 }, 200_000);
        const stragglers = online.flatMap(r => r.offline as string[]);
        const recoveryMs = Date.now() - recoveryStart;
        if (stragglers.length) notes.push(`${stragglers.length} users never came back online`);
        log(`   all online again after ${fmt(recoveryMs / 1000)} s${stragglers.length ? ` (${stragglers.length} still offline)` : ''}`);

        // Online is not the same as up to date: wait until every client in a room holds the same text
        const convergeStart = Date.now();
        const convergeDeadline = convergeStart + 90_000;
        let distinctTexts = 0;
        for (;;) {
            const replies = await cluster.request('hashes', {}, 30_000);
            const perRoom = new Map<string, Set<string>>();
            for (const h of replies.flatMap(r => r.hashes as { room: string; hash: string }[])) {
                if (!perRoom.has(h.room)) perRoom.set(h.room, new Set());
                perRoom.get(h.room)!.add(h.hash);
            }
            distinctTexts = Math.max(0, ...[...perRoom.values()].map(set => set.size));
            if (distinctTexts <= 1 || Date.now() > convergeDeadline) break;
            await sleep(1000);
        }
        const convergence = { ms: Date.now() - convergeStart, converged: distinctTexts <= 1, distinctTexts };
        if (!convergence.converged) notes.push(`clients still held ${distinctTexts} different texts ${fmt(convergence.ms / 1000)} s after everyone was back online`);
        else if (convergence.ms > 2000) log(`   all clients converged ${fmt(convergence.ms / 1000)} s after coming back online`);
        await sleep((spec.settleS ?? 8) * 1000);

        // 4. report and integrity
        const textFor = specs.filter(s => s.index < 2).map(s => s.id);
        const reports = await cluster.request('report', { textFor }, 180_000);
        const snaps: Snapshot[] = reports.flatMap(r => r.users as Snapshot[]);
        const latencies = concat(reports.map(r => r.latencies as Float64Array));
        const latencyAt = concat(reports.map(r => r.latencyAt as Float64Array));
        const dropErrors = reports.flatMap(r => r.dropErrors as { id: string; error: string }[]);
        if (dropErrors.length) notes.push(`${dropErrors.length} reconnects failed: ${dropErrors[0].error}`);

        const rooms: RoomIntegrity[] = await pool(roomIds, 6, room =>
            verifyRoom(ctx, room, snaps.filter(s => s.room === room), specs.find(s => s.room === room && s.index === 0)!, urls, model, L0),
        );

        // 5. everyone leaves: the last-person-leaves save
        await cluster.close();
        await sleep(6000);
        await pool(rooms, 6, async result => {
            const ref = snaps.find(s => s.room === result.room && s.text !== undefined);
            if (!ref) return;
            const stored = await readStoredFile(ctx.prisma, result.room, FILE);
            result.postgresAfterCloseMatches = stored === ref.text;
            if (!result.postgresAfterCloseMatches) result.notes.push('Postgres differs from the final text after everyone left');
        });

        // 6. numbers
        const sum = (f: (c: Counters) => number) => snaps.reduce((n, s) => n + f(s.counters), 0);
        const edits = {
            keystrokes: sum(c => c.plainKeys),
            markers: sum(c => c.markersSent),
            deletes: sum(c => c.deletedChars),
            charsInserted: sum(c => c.insertedChars),
            charsDeleted: sum(c => c.deletedChars),
        };
        const connections = {
            closes: sum(c => c.closes), refusals: sum(c => c.refusals), errors: sum(c => c.errors),
            reconnects: sum(c => c.reconnects), drops: sum(c => c.drops), rebinds: sum(c => c.rebinds), usersOffline: stragglers.length,
        };

        const sec = Math.max(1, (typingEnd - typingStart) / 1000);
        const quarter = (typingEnd - typingStart) / 4;
        const byQuarter: Summary[] = [0, 1, 2, 3].map(q => {
            const lo = typingStart + q * quarter;
            const hi = q === 3 ? Infinity : lo + quarter;
            const picked: number[] = [];
            for (let i = 0; i < latencies.length; i++) if (latencyAt[i] >= lo && latencyAt[i] < hi) picked.push(latencies[i]);
            return summarize(picked);
        });
        const afterWarmup: number[] = [];
        for (let i = 0; i < latencies.length; i++) if (latencyAt[i] >= typingStart + quarter) afterWarmup.push(latencies[i]);
        const trend = byQuarter[0].n >= 20 && byQuarter[3].n >= 20 && byQuarter[0].p95 > 0 ? Math.round((byQuarter[3].p95 / byQuarter[0].p95) * 100) / 100 : null;
        const loopP99 = Math.max(0, ...reports.map(r => r.loop.p99));
        const loopMax = Math.max(0, ...reports.map(r => r.loop.max));
        const generator = { loopP99MaxMs: Math.round(loopP99 * 10) / 10, loopMaxMs: Math.round(loopMax * 10) / 10, saturated: loopP99 > 50 };
        const server = ctx.sampler.summarize(windowStart, Date.now());

        const integrity = {
            roomsChecked: rooms.length,
            roomsClean: rooms.filter(r => r.notes.length === 0).length,
            markersSent: rooms.reduce((n, r) => n + r.markersExpected, 0),
            markersMissing: rooms.reduce((n, r) => n + r.markersMissing, 0),
            markersDuplicated: rooms.reduce((n, r) => n + r.markersDuplicated, 0),
            charsMissing: rooms.reduce((n, r) => n + Math.max(0, r.charsExpected - r.charsActual), 0),
            ok: false,
            rooms,
        };
        integrity.ok = integrity.roomsClean === integrity.roomsChecked && stragglers.length === 0;

        // The limits the plan set: the error rate, p95, health, the server's event loop
        const latency = summarize(latencies);
        const failedConnects = connectErrors.length + connections.refusals;
        let stopRamp = false;
        if (failedConnects / total > 0.05) { notes.push(`${failedConnects} of ${total} connections failed or were refused (over 5%)`); stopRamp = true; }
        if (latency.n > 0 && latency.p95 > 5000) { notes.push(`p95 sync latency ${fmt(latency.p95)} ms is over 5 s`); stopRamp = true; }
        if (server.healthFailures >= 3 && ctx.sampler.unhealthy) { notes.push(`health check failed: ${ctx.sampler.unhealthy}`); stopRamp = true; }
        if (server.loopP99MaxMs !== null && server.loopP99MaxMs > 1000) { notes.push(`server event-loop delay p99 reached ${fmt(server.loopP99MaxMs)} ms (over 1 s)`); stopRamp = true; }
        if (generator.saturated) notes.push(`the load generator itself lagged (event-loop p99 ${generator.loopP99MaxMs} ms): latency includes client-side delay`);
        if (!integrity.ok) notes.push(`integrity: ${integrity.roomsChecked - integrity.roomsClean} of ${integrity.roomsChecked} rooms had a problem`);
        if (ctx.abort.reason) stopRamp = true;

        const keys = edits.keystrokes + edits.markers + edits.deletes;
        const cpuSeconds = cpuBefore !== null && cpuAfter !== null ? (cpuAfter - cpuBefore) / 1e6 : null;
        const serverCpu = cpuSeconds === null || !keys ? null : { seconds: Math.round(cpuSeconds * 100) / 100, msPerKeystroke: Math.round((cpuSeconds / keys) * 100000) / 100 };

        const result: StepResult = {
            label: spec.label, profile: ctx.profile, target: ctx.cfg.label, startedAt,
            spec: { ...spec, event: spec.event?.name, drop: spec.drop }, users: total, rooms: spec.rooms, workers: cluster.size,
            connect: { ok: connected, failed: connectErrors.length, totalMs: connectMs, perUserMs: summarize(snaps.filter(s => s.connectMs > 0).map(s => s.connectMs)), errors: [...new Set(connectErrors)].slice(0, 5) },
            typingSeconds: sec,
            latency,
            latencyAfterWarmup: summarize(afterWarmup),
            latencyByQuarter: byQuarter,
            latencyTrend: trend,
            generator,
            edits,
            connections,
            recoveryMs,
            convergence,
            event: eventResult,
            integrity,
            server,
            serverCpu,
            verdict: { ok: notes.length === 0, stopRamp, notes },
        };
        printStep(result);
        fs.mkdirSync(ctx.outDir, { recursive: true });
        fs.writeFileSync(path.join(ctx.outDir, `${String(ctx.stepNo).padStart(2, '0')}-${spec.label}.json`), JSON.stringify(result, null, 2));
        return result;
    } finally {
        if (eventTimer) clearTimeout(eventTimer);
        await cluster.close().catch(() => undefined);
    }
}

async function verifyRoom(
    ctx: RunContext,
    room: string,
    snaps: Snapshot[],
    ownerSpec: UserSpec,
    urls: { apiUrl: string; wsUrl: string },
    model: Model,
    L0: number,
): Promise<RoomIntegrity> {
    const notes: string[] = [];
    const live = snaps.filter(s => !s.fatal);
    const ref = live.find(s => s.text !== undefined);
    const out: RoomIntegrity = {
        room, clients: live.length, distinctClientTexts: new Set(live.map(s => s.textHash)).size,
        freshClientMatches: null, postgresMatches: null, postgresAfterCloseMatches: null, diskMatches: null,
        markersExpected: 0, markersMissing: 0, markersDuplicated: 0, charsExpected: 0, charsActual: 0, flushSaved: null, notes,
    };
    if (!ref || !ref.text) {
        notes.push('no client could report its text');
        return out;
    }
    if (out.distinctClientTexts !== 1) notes.push(`${out.distinctClientTexts} different texts among ${live.length} clients`);

    // Every marker typed is in the final text exactly once
    const found = new Map<string, number>();
    for (const key of ref.markerKeys ?? []) found.set(key, (found.get(key) ?? 0) + 1);
    const expected = snaps.flatMap(s => s.sentKeys);
    out.markersExpected = expected.length;
    const missingKeys = expected.filter(k => !found.has(k));
    out.markersMissing = missingKeys.length;
    out.missingKeys = missingKeys.slice(0, 20);
    out.markersDuplicated = [...found.values()].filter(n => n > 1).length;
    if (out.markersMissing) notes.push(`${out.markersMissing} of ${expected.length} markers missing`);
    if (out.markersDuplicated) notes.push(`${out.markersDuplicated} markers duplicated`);

    // Characters in = characters out
    const inserted = snaps.reduce((n, s) => n + s.counters.insertedChars, 0);
    const deleted = snaps.reduce((n, s) => n + s.counters.deletedChars, 0);
    out.charsExpected = L0 + inserted - deleted;
    out.charsActual = ref.textLen;
    if (out.charsExpected !== out.charsActual) notes.push(`length ${out.charsActual}, expected ${out.charsExpected} (${out.charsExpected - out.charsActual} characters unaccounted for)`);

    // A brand-new client gets whatever the server's live document holds
    const probe = new VUser({ ...ownerSpec, seed: 1, shared: false }, model, urls);
    try {
        await probe.connect(60_000);
        await sleep(500);
        out.freshClientMatches = probe.text() === ref.text;
        if (!out.freshClientMatches) notes.push('a fresh client sees different text than the connected clients');
    } catch (err: any) {
        notes.push(`fresh client could not connect: ${err?.message ?? err}`);
    } finally {
        probe.close();
    }

    // Flush (Ctrl+S) then read Postgres
    let flush = await http(ctx.cfg, ownerSpec.token, 'POST', `/git/flush/${room}`);
    if (flush.status === 200 && flush.json?.saved === false) {
        await sleep(3000);
        flush = await http(ctx.cfg, ownerSpec.token, 'POST', `/git/flush/${room}`);
    }
    out.flushSaved = flush.status === 200 ? flush.json?.saved === true : null;
    if (out.flushSaved !== true) notes.push(`flush did not confirm a save (status ${flush.status})`);
    const stored = await readStoredFile(ctx.prisma, room, FILE);
    out.postgresMatches = stored === ref.text;
    if (!out.postgresMatches) notes.push(stored === null ? 'Postgres has no such file' : `Postgres holds ${stored.length} characters, the clients ${ref.textLen}`);

    if (ctx.localContainer) {
        const disk = await readContainerFile(room, FILE);
        out.diskMatches = disk === ref.text;
        if (!out.diskMatches) notes.push('the file on the container disk differs');
    }
    // Keep the evidence of a failing room: its final text, to see what happened to the missing markers
    if (notes.length) {
        fs.mkdirSync(ctx.outDir, { recursive: true });
        fs.writeFileSync(path.join(ctx.outDir, `failed-${room}.txt`), ref.text);
    }
    return out;
}

export function printStep(r: StepResult) {
    const l = r.latency;
    const lines = [
        `   latency ms   p50 ${fmt(l.p50)}  p95 ${fmt(l.p95)}  p99 ${fmt(l.p99)}  max ${fmt(l.max)}  | after warm-up p50 ${fmt(r.latencyAfterWarmup.p50)} p95 ${fmt(r.latencyAfterWarmup.p95)} p99 ${fmt(r.latencyAfterWarmup.p99)}  (${l.n} samples${r.latencyTrend ? `, p95 last quarter / first = ${r.latencyTrend}` : ''})`,
        `   edits        ${r.edits.keystrokes} keystrokes, ${r.edits.markers} markers, ${r.edits.deletes} deletes  | markers missing ${r.integrity.markersMissing}, chars missing ${r.integrity.charsMissing}`,
        `   integrity    ${r.integrity.roomsClean}/${r.integrity.roomsChecked} rooms clean${r.integrity.ok ? '' : '  <-- PROBLEM'}`,
        `   connections  ${r.connections.closes} closes, ${r.connections.refusals} refused, ${r.connections.errors} errors, ${r.connections.reconnects} reconnects, ${r.connections.drops} drops, ${r.connections.rebinds} rebinds`,
        `   server       loop p99 max ${fmt(r.server.loopP99MaxMs ?? NaN)} ms, rss max ${fmt(r.server.rssMaxMb ?? NaN)} MB, health p50 ${fmt(r.server.health.p50)} ms${r.server.dockerCpuMaxPct !== null ? `, container cpu max ${fmt(r.server.dockerCpuMaxPct)}%` : ''}`,
        ...(r.serverCpu ? [`   cpu          ${r.serverCpu.seconds} s of server CPU while typing, ${r.serverCpu.msPerKeystroke} ms per keystroke`] : []),
        `   generator    loop p99 ${r.generator.loopP99MaxMs} ms${r.generator.saturated ? '  (saturated)' : ''}`,
        `   verdict      ${r.verdict.ok ? 'clean' : r.verdict.notes.join(' | ')}${r.verdict.stopRamp ? '  [STOP RAMP]' : ''}`,
    ];
    for (const line of lines) console.log(line);
}
