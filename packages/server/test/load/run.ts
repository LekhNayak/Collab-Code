// The load test's command line. See README.md.
//
//   npm run load -- <command> [options]
//
//   smoke        3 people, 20 s: checks that the clients, markers and integrity checks work
//   selftest     negative control: a user is cut off for good, and the integrity check must report the loss
//   hot-room     one room, one file, rising numbers of editors            (--sizes 5,10,20,30,50,75,100)
//   many-rooms   many rooms of five                                       (--sizes 30,60,100,150,250 --per-room 5)
//   reconnect    a room where some sockets drop and type offline          (--users 30 --drop 0.2)
//   restart      the server container is stopped (SIGTERM) and restarted mid-typing (needs --container)
//   doc-cap      300 live documents fill the server; ten more must be turned away politely (needs --container)
//   contest      30 of 100 people submit at once, then the organizer ends it (needs a runner: production, or a local runner)
//   suite        hot-room, many-rooms and reconnect in one run
//   cleanup      list what a run left behind (--run <id> | --leftovers), and delete it with --yes
//
//   --target local|prod     local (default) or the deployed server; prod needs --yes-prod and test/load/.env.prod
//   --container <profile>   local only: run the production image limited like Render's free plan (render-free)
//                           or with one CPU (one-cpu), and remove it afterwards
//   --cpu-prof              with --container: write a CPU profile of the server into the results folder
//   --with-runner           with --container: also start a throwaway runner (for the contest command)
//   --duration <s>          typing time per step (default 60)     --workers <n>   worker threads (default 6)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { measureRtt, waitHealthy } from './api.ts';
import { dbHost, loadConfig, RESULTS_DIR } from './config.ts';
import type { Config, Target } from './config.ts';
import { cleanup, footprint, leftovers, makePrisma, newRunId, seedUsers } from './db.ts';
import { copyProfile, PROFILES, removeRunner, removeServer, RUNNER_TOKEN, serverLogs, startRunner, startServer, stopServer } from './docker.ts';
import { runDocCap } from './cap.ts';
import { runContest } from './contest.ts';
import { Sampler } from './sampler.ts';
import { runStep } from './steps.ts';
import type { RunContext, StepResult, StepSpec } from './steps.ts';
import { fmt, log, sleep, summarize } from './util.ts';

const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
        target: { type: 'string', default: 'local' },
        'yes-prod': { type: 'boolean', default: false },
        container: { type: 'string' },
        'with-runner': { type: 'boolean', default: false },
        'cpu-prof': { type: 'boolean', default: false },
        sizes: { type: 'string' },
        participants: { type: 'string', default: '100' },
        submitters: { type: 'string', default: '30' },
        duration: { type: 'string', default: '60' },
        users: { type: 'string' },
        'per-room': { type: 'string', default: '5' },
        drop: { type: 'string', default: '0.2' },
        workers: { type: 'string', default: '6' },
        run: { type: 'string' },
        leftovers: { type: 'boolean', default: false },
        yes: { type: 'boolean', default: false },
        label: { type: 'string' },
    },
});

const command = positionals[0] ?? 'help';
const numbers = (s: string | undefined, fallback: number[]) => (s ? s.split(',').map(Number).filter(Number.isFinite) : fallback);
const int = (s: string | undefined, fallback: number) => (s ? Math.round(Number(s)) : fallback);

function plan(): { steps: StepSpec[]; ramp: boolean }[] {
    const duration = int(values.duration, 60);
    const perRoom = int(values['per-room'], 5);
    const hot = (sizes: number[]) => ({ ramp: true, steps: sizes.map(n => ({ label: `hot-${n}`, rooms: 1, perRoom: n, durationS: duration })) });
    const many = (sizes: number[]) => ({ ramp: true, steps: sizes.map(n => ({ label: `rooms-${n}`, rooms: Math.max(1, Math.round(n / perRoom)), perRoom, durationS: duration })) });
    const reconnect = (n: number) => ({
        ramp: false,
        steps: [{
            label: `reconnect-${n}`, rooms: 1, perRoom: n, durationS: Math.max(duration, 75),
            drop: { fraction: Number(values.drop), offlineMinMs: 2000, offlineMaxMs: 10_000 },
        }],
    });
    switch (command) {
        case 'smoke':
            return [{ ramp: false, steps: [{ label: 'smoke', rooms: 1, perRoom: 3, durationS: 20, settleS: 6 }] }];
        case 'selftest':
            // One of ten people is cut off for good while typing: the integrity check has to notice
            return [{
                ramp: false,
                steps: [{ label: 'negative-control', rooms: 1, perRoom: 10, durationS: 25, settleS: 5, drop: { fraction: 0.1, offlineMinMs: 0, offlineMaxMs: 0, never: true } }],
            }];
        case 'hot-room':
            return [hot(numbers(values.sizes, [5, 10, 20, 30, 50, 75, 100]))];
        case 'many-rooms':
            return [many(numbers(values.sizes, [30, 60, 100, 150, 250]))];
        case 'reconnect':
            return [reconnect(int(values.users, 30))];
        case 'suite':
            return [hot([5, 10, 20, 30, 50, 75, 100]), many([30, 60, 100, 150, 250]), reconnect(int(values.users, 30))];
        default:
            return [];
    }
}

function machineInfo() {
    const cpus = os.cpus();
    return {
        cpu: cpus[0]?.model.trim(), logicalCores: cpus.length, ramGb: Math.round(os.totalmem() / 2 ** 30),
        os: `${os.platform()} ${os.release()}`, node: process.version,
    };
}

async function main() {
    if (command === 'help' || !['smoke', 'selftest', 'hot-room', 'many-rooms', 'reconnect', 'restart', 'contest', 'doc-cap', 'suite', 'cleanup'].includes(command)) {
        const header = fs.readFileSync(new URL(import.meta.url), 'utf8').split('\n');
        console.log(header.slice(0, header.findIndex(l => !l.startsWith('//'))).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
        return;
    }
    const target = values.target as Target;
    if (target !== 'local' && target !== 'prod') throw new Error('--target must be local or prod');
    if (target === 'prod' && !values['yes-prod'] && command !== 'cleanup') {
        throw new Error('This run sends load to the production server and writes test accounts into its database. Add --yes-prod to confirm.');
    }
    if (values.container && target !== 'local') throw new Error('--container is for local runs only');
    const cfg = loadConfig(target);
    const prisma = makePrisma(cfg.databaseUrl);

    if (command === 'cleanup') return runCleanup(cfg, prisma);

    const runId = newRunId();
    const outDir = path.join(RESULTS_DIR, runId);
    fs.mkdirSync(outDir, { recursive: true });
    const steps = command === 'restart' || command === 'contest' || command === 'doc-cap' ? [] : plan();
    const needed = command === 'restart' ? int(values.users, 20) : command === 'contest' ? int(values.participants, 100) : command === 'doc-cap' ? 310 : Math.max(...steps.flatMap(p => p.steps.map(s => s.rooms * s.perRoom)));

    log(`run ${runId}: ${command} on ${cfg.label} (${cfg.apiUrl}), database host ${dbHost(cfg)}, up to ${needed} test users`);
    const abort: { reason: string | null } = { reason: null };
    let sigints = 0;
    process.on('SIGINT', () => {
        if (++sigints > 1) process.exit(130);
        abort.reason = 'interrupted (Ctrl+C)';
        log('Ctrl+C: finishing the step, then cleaning up (press again to quit at once)');
    });

    const stale = await leftovers(prisma);
    if (stale.length) log(`note: earlier runs left test users in this database: ${stale.join(', ')} (npm run load -- cleanup --run <id> --yes)`);

    const profileName = values.container ? `${values.container} container (local, no internet)` : target === 'prod' ? 'production (Render free plan)' : 'local node, no limits';
    const results: StepResult[] = [];
    let contestResult: Awaited<ReturnType<typeof runContest>> | null = null;
    let capResult: Awaited<ReturnType<typeof runDocCap>> | null = null;
    const sampler = new Sampler(cfg, { container: values.container ? 'colab-load-server' : null });
    let ctx: RunContext | null = null;
    let rtt = summarize([]);
    let bootMs: number | null = null;
    try {
        if (values.container) {
            const profile = PROFILES[values.container];
            if (!profile) throw new Error(`--container must be one of ${Object.keys(PROFILES).join(', ')}`);
            await removeServer();
            log(`starting colab-server image: ${profile.cpus} CPU, ${profile.memory}`);
            bootMs = await startServer(cfg, profile, { runnerToken: values['with-runner'] ? RUNNER_TOKEN : undefined, cpuProf: values['cpu-prof'] });
            log(`   healthy after ${fmt(bootMs / 1000)} s`);
            if (values['with-runner']) {
                await removeRunner();
                await startRunner(cfg);
                log('   a local runner is connected to the server');
            }
        }
        const wakeMs = await waitHealthy(cfg);
        log(`server answers /healthz (${fmt(wakeMs / 1000)} s to first answer)`);
        rtt = summarize(await measureRtt(cfg, 25));
        log(`round trip to /healthz on a kept-alive connection: p50 ${fmt(rtt.p50)} ms, p95 ${fmt(rtt.p95)} ms, min ${fmt(rtt.min)} ms (network + the server's smallest job)`);

        const users = await seedUsers(prisma, runId, needed, cfg.jwtSecret);
        log(`seeded ${users.length} test users (${await footprint(prisma, runId).then(f => f.users)} in the database)`);
        sampler.start();
        ctx = { cfg, prisma, runId, users, sampler, outDir, workers: int(values.workers, 6), localContainer: !!values.container, profile: profileName, abort, stepNo: 0 };

        if (command === 'doc-cap') {
            if (!values.container) throw new Error('doc-cap needs --container: it fills a server with 300 rooms');
            capResult = await runDocCap(ctx);
        } else if (command === 'contest') {
            contestResult = await runContest(ctx, { participants: int(values.participants, 100), submitters: int(values.submitters, 30) });
        } else if (command === 'restart') {
            if (!values.container) throw new Error('restart needs --container: it stops and starts the server');
            const profile = PROFILES[values.container];
            results.push(await runStep(ctx, {
                label: `restart-${needed}`, rooms: 1, perRoom: needed, durationS: Math.max(int(values.duration, 60), 80),
                event: {
                    atS: 25,
                    name: 'docker stop (SIGTERM), 8 s down, then a fresh container',
                    run: async () => {
                        const stopped = await stopServer(30);
                        log(`   server stopped in ${fmt(stopped.ms / 1000)} s with exit code ${stopped.exitCode}`);
                        fs.writeFileSync(path.join(outDir, 'server-before-restart.log'), stopped.logsTail);
                        await sleep(8000);
                        await removeServer();
                        const boot = await startServer(cfg, profile);
                        log(`   new server healthy after ${fmt(boot / 1000)} s`);
                        return { stopMs: stopped.ms, exitCode: stopped.exitCode, downSeconds: 8, bootMs: boot, shutdownLog: stopped.logsTail.split('\n').slice(-12) };
                    },
                },
            }));
        } else {
            for (const group of steps) {
                for (const spec of group.steps) {
                    if (abort.reason) break;
                    const result = await runStep(ctx, spec);
                    results.push(result);
                    if (result.verdict.stopRamp && group.ramp) {
                        log(`   limit reached at ${spec.label}: not running the larger steps`);
                        break;
                    }
                    await sleep(10_000); // let the server settle between steps
                }
            }
        }
    } catch (err: any) {
        log(`FAILED: ${err?.stack ?? err}`);
        process.exitCode = 1;
    } finally {
        sampler.stop();
        // Always remove what this run created
        try {
            const removed = await cleanup(prisma, runId);
            const left = await footprint(prisma, runId);
            log(`cleanup: removed ${JSON.stringify(removed)}; left ${JSON.stringify(left)}`);
            if (Object.values(left).some(n => n > 0)) log(`WARNING: rows remain for run ${runId}; run: npm run load -- cleanup --run ${runId} --yes`);
        } catch (err: any) {
            log(`CLEANUP FAILED for run ${runId}: ${err?.message ?? err}. Run: npm run load -- cleanup --run ${runId} --target ${target} --yes`);
            process.exitCode = 1;
        }
        if (values.container) {
            fs.writeFileSync(path.join(outDir, 'server.log'), await serverLogs(800));
            if (values['cpu-prof']) {
                await stopServer(60);
                await copyProfile(path.join(outDir, 'prof'));
            }
            await removeServer();
            await removeRunner();
        }
        await prisma.$disconnect();
    }

    if (command === 'selftest') {
        const r = results[0];
        const caught = !!r && !r.integrity.ok && (r.integrity.markersMissing > 0 || r.integrity.charsMissing > 0);
        log(caught
            ? `selftest PASSED: the integrity check caught the cut-off user (${r.integrity.markersMissing} markers and ${r.integrity.charsMissing} characters reported lost)`
            : 'selftest FAILED: a user was cut off for good and the integrity check did not report any loss');
        if (!caught) process.exitCode = 1;
    }

    const summary = {
        runId, command, target: cfg.label, apiUrl: cfg.apiUrl, profile: profileName, machine: machineInfo(),
        finishedAt: new Date().toISOString(), containerBootMs: bootMs,
        httpsRoundTripMs: rtt,
        steps: results,
        contest: contestResult,
        docCap: capResult,
    };
    fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(outDir, 'summary.md'), markdownTable(results));
    console.log('\n' + markdownTable(results));
    log(`results in ${outDir}`);
}

function markdownTable(results: StepResult[]): string {
    const rows = results.map(r => {
        const l = r.latency;
        const w = r.latencyAfterWarmup;
        return `| ${r.label} | ${r.users} | ${fmt(l.p50)} | ${fmt(l.p95)} | ${fmt(l.p99)} | ${fmt(l.max)} | ${fmt(w.p50)} / ${fmt(w.p95)} / ${fmt(w.p99)} | ${l.n} | ${r.integrity.markersMissing}/${r.integrity.markersSent} | ${r.integrity.roomsClean}/${r.integrity.roomsChecked} | ${fmt(r.server.loopP99MaxMs ?? NaN)} | ${r.verdict.ok ? 'clean' : r.verdict.notes.join('; ')} |`;
    });
    return [
        '| Step | Users | p50 ms | p95 ms | p99 ms | max ms | After warm-up p50 / p95 / p99 | Samples | Markers lost | Rooms clean | Server loop p99 ms | Notes |',
        '|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|---|',
        ...rows,
    ].join('\n');
}

async function runCleanup(cfg: Config, prisma: ReturnType<typeof makePrisma>) {
    const ids = values.run ? [values.run] : values.leftovers ? await leftovers(prisma) : [];
    if (ids.length === 0) {
        log('nothing to clean (give --run <id> or --leftovers)');
        await prisma.$disconnect();
        return;
    }
    for (const id of ids) {
        const found = await footprint(prisma, id);
        log(`run ${id} on ${cfg.label} (${dbHost(cfg)}): ${JSON.stringify(found)}`);
        if (!values.yes) continue;
        await cleanup(prisma, id);
        log(`   deleted; now ${JSON.stringify(await footprint(prisma, id))}`);
    }
    if (!values.yes) log('dry run: add --yes to delete');
    await prisma.$disconnect();
}

main().catch(err => {
    console.error(err?.message ?? err);
    process.exit(1);
});
