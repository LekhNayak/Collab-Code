import http from 'http';
import type { AddressInfo } from 'net';
import WebSocket from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Before the modules load: the hub reads RUNNER_TOKENS once, and Wandbox must not be reached for real
vi.hoisted(() => {
    process.env.RUNNER_TOKENS = 'good-token';
    process.env.JUDGE_HEARTBEAT_MS = '200';
    process.env.WANDBOX_URL = 'http://127.0.0.1:9/api'; // nothing listens: a fallback fails fast
    delete process.env.PISTON_URL;
    delete process.env.JUDGE_BACKEND;
});

import { app } from '../src/app';
import prisma from '../src/db';
import { setupWebSocket } from '../src/socket/index';
import { runnerHub, parseTokenHashes } from '../src/services/execution/runnerHub';
import { executeDirectly, runBatchForJudge, preferredJudgeBackend } from '../src/services/executionService';
import { judgeActivity, startJudge, stopJudge } from '../src/services/contest/judge';
import { createLiveContest, createSubmission, createUser, sleep, waitFor } from './helpers';

let server: http.Server;
let base: string;

beforeAll(async () => {
    server = http.createServer(app);
    setupWebSocket(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
    for (const agent of agents.splice(0)) agent.close();
    await waitFor(() => runnerHub.connected === 0);
});

afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await prisma.$disconnect();
});

// A runner agent that speaks the protocol; each test says how it answers jobs
type Job = { job: string; kind: string; language: string; code: string; inputs: string[]; stdin: string; files: any[]; limits: any; interactive: boolean; stream: boolean; stopAfterTle: boolean };
const agents: FakeAgent[] = [];

class FakeAgent {
    ws!: WebSocket;
    jobs: Job[] = [];
    stdin: Array<{ t: string; job: string; data?: string }> = [];
    constructor(
        readonly name: string,
        readonly onJob: (job: Job, agent: FakeAgent) => void,
        readonly languages = [{ language: 'python', version: '3.12.3', aliases: ['py'] }],
        readonly capacity = 2,
    ) {}

    connect(token = 'good-token'): Promise<this> {
        agents.push(this);
        return new Promise((resolve, reject) => {
            this.ws = new WebSocket(`${base}/_/runners`, { headers: { Authorization: `Bearer ${token}` } });
            this.ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error('refused'), { status: res.statusCode })));
            this.ws.once('error', () => {});
            this.ws.once('open', async () => {
                this.send({ t: 'hello', protocol: 1, name: this.name, capacity: this.capacity, sandbox: 'isolated', languages: this.languages });
                await waitFor(() => runnerHub.status().runners.some(r => r.name === this.name));
                resolve(this);
            });
            this.ws.on('message', raw => {
                const message = JSON.parse(raw.toString());
                if (message.t === 'job') {
                    this.jobs.push(message);
                    this.onJob(message, this);
                } else {
                    this.stdin.push(message);
                }
            });
        });
    }

    send(message: object) {
        this.ws.send(JSON.stringify(message));
    }

    record(i: number, stdout: string, extra: object = {}) {
        return { i, code: 0, sig: null, cpu: 12, rss: 9000, wallKilled: false, stdout, stdoutTruncated: false, stderr: '', ole: false, ...extra };
    }

    close() {
        this.ws.terminate();
    }
}

// Answers batches by echoing each input, and runs with a fixed output
const echo = (job: Job, agent: FakeAgent) => {
    if (job.kind === 'batch') {
        job.inputs.forEach((input, i) => agent.send({ t: 'test', job: job.job, record: agent.record(i, input) }));
        agent.send({ t: 'done', job: job.job });
    } else {
        agent.send({ t: 'done', job: job.job, exit: agent.record(0, `ran on ${agent.name}\n`) });
    }
};

describe('runner connections', () => {
    it('refuses a wrong or missing token before upgrading', async () => {
        await expect(new FakeAgent('bad', echo).connect('wrong')).rejects.toMatchObject({ status: 401 });
        await expect(new FakeAgent('none', echo).connect('')).rejects.toMatchObject({ status: 401 });
        expect(runnerHub.connected).toBe(0);
    });

    it('reads hashed and plain tokens', () => {
        const hashes = parseTokenHashes('sha256:' + 'ab'.repeat(32) + ', plain-token');
        expect(hashes).toHaveLength(2);
        expect(hashes[0].toString('hex')).toBe('ab'.repeat(32));
    });

    it('lists connected runners, and a runner makes new contests prefer it', async () => {
        expect(preferredJudgeBackend()).toBe('wandbox');
        await new FakeAgent('lab-1', echo).connect();
        expect(runnerHub.status().runners).toMatchObject([{ name: 'lab-1', capacity: 2, busy: 0, sandbox: 'isolated' }]);
        expect(preferredJudgeBackend()).toBe('runner');
    });
});

describe('running code on a runner', () => {
    it('runs code on a connected runner, with the files next to it', async () => {
        const agent = await new FakeAgent('lab-1', echo).connect();
        const result = await executeDirectly({ code: 'import util', language: 'py', files: [{ file: 'util.py', code: 'X = 1' }] });
        expect(result).toMatchObject({ status: 'completed', stdout: 'ran on lab-1\n', exitCode: 0 });
        expect(agent.jobs[0]).toMatchObject({ kind: 'run', language: 'python', files: [{ file: 'util.py', code: 'X = 1' }] });
    });

    it("doesn't send a language no runner has", async () => {
        const agent = await new FakeAgent('lab-1', echo).connect();
        const result = await executeDirectly({ code: 'int main(){}', language: 'cpp' });
        expect(agent.jobs).toHaveLength(0);
        expect(result.status).toBe('failed'); // went to (the unreachable test) Wandbox instead
    });

    it('shares jobs out to the least busy runner', async () => {
        const slow = (job: Job, agent: FakeAgent) => setTimeout(() => echo(job, agent), 200);
        const a = await new FakeAgent('a', slow, undefined, 1).connect();
        const b = await new FakeAgent('b', slow, undefined, 1).connect();
        const results = await Promise.all([1, 2, 3, 4].map(() => executeDirectly({ code: 'x', language: 'python' })));
        expect(results.every(r => r.status === 'completed')).toBe(true);
        expect(a.jobs).toHaveLength(2);
        expect(b.jobs).toHaveLength(2);
    });

    it('reports a compile error, a time-out and a runner that disconnected', async () => {
        await new FakeAgent('lab-1', (job, agent) => {
            if (job.code === 'bad') {
                agent.send({ t: 'compiled', job: job.job, ok: false, output: 'main.c:1: error' });
                agent.send({ t: 'done', job: job.job });
            } else if (job.code === 'slow') {
                job.inputs.forEach((_, i) => agent.send({ t: 'test', job: job.job, record: agent.record(i, '', { code: null, sig: 9, cpu: 1500, wallKilled: true }) }));
                agent.send({ t: 'done', job: job.job });
            } else {
                agent.close();
            }
        }, [{ language: 'c', version: '12', aliases: [] }]).connect();
        const base = { language: 'c', inputs: ['1'], timeLimitMs: 1000, stopAfterTle: true, backend: 'runner' as const };
        expect(await runBatchForJudge({ ...base, code: 'bad' })).toEqual({ kind: 'ce', compileOutput: 'main.c:1: error' });
        const slow = await runBatchForJudge({ ...base, code: 'slow' });
        expect(slow.kind === 'runs' && slow.runs[0]?.kind).toBe('tle');
        expect(await runBatchForJudge({ ...base, code: 'drop' })).toMatchObject({ kind: 'ie', retryable: true });
        // And with no runner at all, the submission is to wait for one
        expect(await runBatchForJudge({ ...base, code: 'x' })).toMatchObject({ kind: 'ie', requeue: true });
    });
});

describe('judging on runners', () => {
    afterEach(async () => {
        await stopJudge();
        await waitFor(() => judgeActivity().judging === 0 && !judgeActivity().pumping);
        await prisma.submission.deleteMany();
    });

    const contestWithTests = async () => {
        const owner = (await createUser()).user.id;
        const user = (await createUser()).user.id;
        const { contest, problem } = await createLiveContest(owner, {
            tests: [{ input: '1\n', expectedOutput: '1\n', isSample: true }, { input: '2\n', expectedOutput: '2\n' }, { input: '3\n', expectedOutput: '3\n' }],
        });
        return { contest, problem, user };
    };

    it('pins a contest to the runner and judges each batch in one job', async () => {
        const agent = await new FakeAgent('lab-1', echo).connect();
        const { contest, problem, user } = await contestWithTests();
        const submission = await createSubmission(contest.id, problem.id, user);
        startJudge();
        const done = await waitFor(async () => {
            const s = await prisma.submission.findUnique({ where: { id: submission.id } });
            return s?.status === 'DONE' && s;
        });
        expect(done).toMatchObject({ verdict: 'AC', passed: 3, backend: 'runner' });
        expect((await prisma.contest.findUnique({ where: { id: contest.id } }))?.judgeBackend).toBe('runner');
        // Samples apart from hidden tests, and the limits of the problem
        expect(agent.jobs.map(j => j.inputs)).toEqual([['1\n'], ['2\n', '3\n']]);
        expect(agent.jobs[0]).toMatchObject({ kind: 'batch', language: 'python', limits: { cpuMs: 2000 } });
    });

    it("waits in the queue while the contest's runner is offline, and is judged when one connects", async () => {
        const { contest, problem, user } = await contestWithTests();
        await prisma.contest.update({ where: { id: contest.id }, data: { judgeBackend: 'runner' } });
        const submission = await createSubmission(contest.id, problem.id, user);
        startJudge();
        await sleep(800);
        expect((await prisma.submission.findUnique({ where: { id: submission.id } }))?.status).toBe('QUEUED');

        await new FakeAgent('late', echo).connect();
        const done = await waitFor(async () => {
            const s = await prisma.submission.findUnique({ where: { id: submission.id } });
            return s?.status === 'DONE' && s;
        });
        expect(done.verdict).toBe('AC');
    });

    it('goes back to the queue when the runner disconnects mid-judging', async () => {
        const { contest, problem, user } = await contestWithTests();
        await prisma.contest.update({ where: { id: contest.id }, data: { judgeBackend: 'runner' } });
        const submission = await createSubmission(contest.id, problem.id, user);
        await new FakeAgent('flaky', (_job, agent) => agent.close()).connect();
        startJudge();
        // The judge retries once the runner is gone, finds none, and puts the submission back
        const requeued = await waitFor(async () => {
            const s = await prisma.submission.findUnique({ where: { id: submission.id } });
            return s?.status === 'QUEUED' && runnerHub.connected === 0 && judgeActivity().judging === 0 && s;
        }, 20_000);
        expect(requeued.verdict).toBeNull();

        await new FakeAgent('steady', echo).connect();
        const done = await waitFor(async () => {
            const s = await prisma.submission.findUnique({ where: { id: submission.id } });
            return s?.status === 'DONE' && s;
        });
        expect(done.verdict).toBe('AC');
    });

    it('keeps a contest pinned to Wandbox on Wandbox even when a runner connects', async () => {
        const { contest, problem, user } = await contestWithTests();
        await prisma.contest.update({ where: { id: contest.id }, data: { judgeBackend: 'wandbox' } });
        const agent = await new FakeAgent('lab-1', echo).connect();
        const submission = await createSubmission(contest.id, problem.id, user);
        startJudge();
        // Claimed and being judged (on the test's unreachable Wandbox, so it retries until stopped)
        await waitFor(async () => (await prisma.submission.findUnique({ where: { id: submission.id } }))?.status === 'RUNNING');
        await sleep(500);
        expect(agent.jobs).toHaveLength(0);
        expect((await prisma.contest.findUnique({ where: { id: contest.id } }))?.judgeBackend).toBe('wandbox');
    });
});

describe('the terminal run socket', () => {
    const openRun = async () => {
        const { token } = await createUser();
        const ws = new WebSocket(`${base}/_/run?mode=run&token=${token}`);
        await new Promise(resolve => ws.once('open', resolve));
        const messages: any[] = [];
        ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
        return { ws, messages };
    };

    it('streams output and sends typing to the program', async () => {
        const agent = await new FakeAgent('lab-1', (job, a) => {
            a.send({ t: 'out', job: job.job, stream: 'stdout', data: 'Name? ' });
        }).connect();
        const { ws, messages } = await openRun();
        ws.send(JSON.stringify({ t: 'start', code: 'print(input())', language: 'python' }));
        await waitFor(() => messages.some(m => m.t === 'out'));
        expect(messages[0]).toMatchObject({ t: 'started', backend: 'runner', interactive: true, runner: 'lab-1' });
        expect(agent.jobs[0]).toMatchObject({ kind: 'run', stream: true, interactive: true });

        ws.send(JSON.stringify({ t: 'stdin', data: 'Ada\n' }));
        ws.send(JSON.stringify({ t: 'eof' }));
        await waitFor(() => agent.stdin.length === 2);
        expect(agent.stdin).toEqual([{ t: 'stdin', job: agent.jobs[0].job, data: 'Ada\n' }, { t: 'eof', job: agent.jobs[0].job }]);

        agent.send({ t: 'out', job: agent.jobs[0].job, stream: 'stdout', data: 'hello Ada\n' });
        agent.send({ t: 'done', job: agent.jobs[0].job, exit: agent.record(0, '', { code: 0 }) });
        const exit = await waitFor(() => messages.find(m => m.t === 'exit'));
        expect(messages.filter(m => m.t === 'out').map(m => m.data).join('')).toBe('Name? hello Ada\n');
        expect(exit.result).toMatchObject({ status: 'completed', exitCode: 0 });
        ws.close();
    });

    it('stops the program when the person kills it or leaves', async () => {
        const agent = await new FakeAgent('lab-1', () => {}).connect();
        const { ws, messages } = await openRun();
        ws.send(JSON.stringify({ t: 'start', code: 'while True: pass', language: 'python' }));
        await waitFor(() => agent.jobs.length === 1);
        ws.send(JSON.stringify({ t: 'kill' }));
        await waitFor(() => agent.stdin.some(m => m.t === 'cancel'));
        expect((await waitFor(() => messages.find(m => m.t === 'exit'))).result.error).toBe('Execution cancelled');

        ws.send(JSON.stringify({ t: 'start', code: 'while True: pass', language: 'python' }));
        await waitFor(() => agent.jobs.length === 2);
        ws.close();
        await waitFor(() => agent.stdin.filter(m => m.t === 'cancel').length === 2);
    });

    it('refuses a second run while one is going', async () => {
        await new FakeAgent('lab-1', () => {}).connect();
        const { ws, messages } = await openRun();
        ws.send(JSON.stringify({ t: 'start', code: 'x', language: 'python' }));
        ws.send(JSON.stringify({ t: 'start', code: 'y', language: 'python' }));
        const error = await waitFor(() => messages.find(m => m.t === 'error'));
        expect(error.message).toMatch(/already running/);
        ws.close();
    });
});
