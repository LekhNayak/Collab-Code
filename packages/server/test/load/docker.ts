// A local copy of the production server image, limited like Render's free plan, for the runs production can't do
// (restarting the server mid-typing) and for a no-internet control. Only ever starts, stops and removes the one
// container it names.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { waitHealthy } from './api.ts';
import type { Config } from './config.ts';

const run = promisify(execFile);
const docker = (args: string[], timeout = 120_000) => run('docker', args, { timeout });

export const CONTAINER = 'colab-load-server';
export const IMAGE = 'colab-server';
const NETWORK = 'colabcodeeditor_default'; // docker-compose's network: the database is reachable as "postgres"

export interface ServerProfile {
    /** e.g. "0.1" (Render's free plan) or "1" */
    cpus: string;
    /** e.g. "512m" */
    memory: string;
}

export const PROFILES: Record<string, ServerProfile> = {
    'render-free': { cpus: '0.1', memory: '512m' },
    'one-cpu': { cpus: '1', memory: '512m' },
};

export async function containerExists(name = CONTAINER): Promise<boolean> {
    const { stdout } = await docker(['ps', '-a', '--filter', `name=^${name}$`, '--format', '{{.Names}}']);
    return stdout.trim() === name;
}

/** Starts a fresh container (a fresh disk, like a Render restart) and waits until it answers /healthz. Returns the boot time in ms. */
export async function startServer(cfg: Config, profile: ServerProfile, opts: { runnerToken?: string; cpuProf?: boolean } = {}): Promise<number> {
    const port = new URL(cfg.apiUrl).port || '3099';
    const started = Date.now();
    await docker([
        'run', '-d', '--name', CONTAINER, '--network', NETWORK,
        '-p', `${port}:3001`,
        '--cpus', profile.cpus, '--memory', profile.memory, '--memory-swap', profile.memory,
        '-e', 'DATABASE_URL=postgresql://colab:colab@postgres:5432/colab_load',
        '-e', `JWT_SECRET=${cfg.jwtSecret}`,
        '-e', `METRICS_TOKEN=${cfg.metricsToken}`,
        '-e', 'FRONTEND_URL=http://localhost:5173',
        ...(opts.runnerToken ? ['-e', `RUNNER_TOKENS=${opts.runnerToken}`] : []),
        IMAGE,
        // --cpu-prof writes its file when the process exits cleanly, so the run stops the container before copying it
        ...(opts.cpuProf ? ['node', '--cpu-prof', '--cpu-prof-dir=/tmp/prof', 'packages/server/dist/index.js'] : []),
    ]);
    await waitHealthy(cfg, 180_000);
    return Date.now() - started;
}

/** `docker stop`: SIGTERM to tini, which passes it on, then SIGKILL after the grace period. Reports how it ended. */
export async function stopServer(graceS = 30): Promise<{ ms: number; exitCode: number; logsTail: string }> {
    const started = Date.now();
    await docker(['stop', '-t', String(graceS), CONTAINER], (graceS + 20) * 1000);
    const ms = Date.now() - started;
    const { stdout } = await docker(['inspect', '-f', '{{.State.ExitCode}}', CONTAINER]);
    const logs = await docker(['logs', '--tail', '400', CONTAINER]).catch(() => ({ stdout: '', stderr: '' }));
    return { ms, exitCode: Number(stdout.trim()), logsTail: (logs.stdout + logs.stderr).trim() };
}

/** CPU time the server container has used so far, in microseconds (its cgroup's own count) */
export async function cpuUsageUs(): Promise<number | null> {
    try {
        const { stdout } = await docker(['exec', CONTAINER, 'cat', '/sys/fs/cgroup/cpu.stat'], 20_000);
        const match = /usage_usec (\d+)/.exec(stdout);
        return match ? Number(match[1]) : null;
    } catch {
        return null;
    }
}

/** Copies the CPU profile out of a stopped container */
export async function copyProfile(toDir: string): Promise<void> {
    await docker(['cp', `${CONTAINER}:/tmp/prof`, toDir]);
}

export async function removeServer(): Promise<void> {
    if (await containerExists()) await docker(['rm', '-f', CONTAINER]);
}

export async function serverLogs(tail = 60): Promise<string> {
    const r = await docker(['logs', '--tail', String(tail), CONTAINER]).catch(() => ({ stdout: '', stderr: '' }));
    return (r.stdout + r.stderr).trim();
}

/** Where the container keeps a room's file: for the disk comparison in the integrity check */
export async function readContainerFile(workspaceId: string, file: string): Promise<string | null> {
    try {
        const { stdout } = await docker(['exec', CONTAINER, 'cat', `/data/workspaces/${workspaceId}/${file}`]);
        return stdout;
    } catch {
        return null;
    }
}

// ---- a throwaway runner for the contest scenario (the local server has none) ----

export const RUNNER_CONTAINER = 'colab-load-runner';
export const RUNNER_TOKEN = 'load-runner-token';

/** Starts a runner (docs/runner.md) that dials the local server container, and waits until it says it connected */
export async function startRunner(cfg: Config): Promise<void> {
    const port = new URL(cfg.apiUrl).port || '3099';
    await docker([
        'run', '-d', '--name', RUNNER_CONTAINER, '--privileged', '--add-host', 'host.docker.internal:host-gateway',
        '-e', `RUNNER_SERVER=http://host.docker.internal:${port}`, '-e', `RUNNER_TOKEN=${RUNNER_TOKEN}`, '-e', 'RUNNER_NAME=load-runner',
        'colab-runner',
    ]);
    for (let i = 0; i < 60; i++) {
        const logs = await docker(['logs', RUNNER_CONTAINER]).catch(() => ({ stdout: '', stderr: '' }));
        if (/connected to/.test(logs.stdout + logs.stderr)) return;
        await new Promise(r => setTimeout(r, 1000));
    }
    throw new Error('the local runner did not connect within 60 s');
}

export async function removeRunner(): Promise<void> {
    const { stdout } = await docker(['ps', '-a', '--filter', `name=^${RUNNER_CONTAINER}$`, '--format', '{{.Names}}']);
    if (stdout.trim() === RUNNER_CONTAINER) await docker(['rm', '-f', RUNNER_CONTAINER]);
}
