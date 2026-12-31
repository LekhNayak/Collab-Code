import crypto from 'crypto';
import prisma from '../src/db';
import { signToken } from '../src/config/jwt';

const uid = () => crypto.randomBytes(4).toString('hex');

export async function createUser(role: 'ADMIN' | 'STUDENT' = 'STUDENT') {
    const id = uid();
    const user = await prisma.user.create({
        data: { username: `u_${role.toLowerCase()}_${id}`, email: `${id}@test.local`, role },
    });
    return { user, token: signToken({ id: user.id, username: user.username, role: user.role }, { expiresIn: '1h' }) };
}

export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

// A contest that is live now, with one code problem and the given tests
export async function createLiveContest(ownerId: string, opts: {
    tests?: Array<{ input: string; expectedOutput: string; isSample?: boolean }>;
    proctoring?: boolean;
    maxTabSwitches?: number;
} = {}) {
    const now = Date.now();
    const contest = await prisma.contest.create({
        data: {
            code: `CT-${uid().toUpperCase()}`,
            title: 'Test contest',
            ownerId,
            startsAt: new Date(now - 60_000),
            endsAt: new Date(now + 60 * 60_000),
            proctoring: opts.proctoring ?? false,
            maxTabSwitches: opts.maxTabSwitches ?? 3,
        },
    });
    const problem = await prisma.problem.create({
        data: {
            contestId: contest.id,
            index: 'A',
            title: 'Echo',
            tests: {
                create: (opts.tests ?? [{ input: '1\n', expectedOutput: '1\n', isSample: true }]).map((t, order) => ({
                    input: t.input, expectedOutput: t.expectedOutput, isSample: t.isSample ?? false, order,
                })),
            },
        },
        include: { tests: true },
    });
    return { contest, problem };
}

export async function joinContest(contestId: string, userId: string) {
    return prisma.contestParticipant.create({ data: { contestId, userId } });
}

export async function createSubmission(contestId: string, problemId: string, userId: string, createdAt?: Date) {
    const total = await prisma.testCase.count({ where: { problemId } });
    return prisma.submission.create({
        data: { contestId, problemId, userId, language: 'python', code: 'print(input())', total, ...(createdAt ? { createdAt } : {}) },
    });
}

// What the database has for a workspace's file
export const dbContent = async (room: string, path: string) => {
    const row = await prisma.file.findUnique({ where: { workspaceId_path: { workspaceId: room, path } } });
    return row?.data ? Buffer.from(row.data).toString('utf8') : null;
};

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function waitFor<T>(check: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 10_000, everyMs = 50): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await check();
        if (value) return value;
        if (Date.now() > deadline) throw new Error('waitFor timed out');
        await sleep(everyMs);
    }
}
