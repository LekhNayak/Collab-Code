// Test accounts, rooms and contests written straight into the database, and the cleanup that removes exactly them.
//
// Everything a run creates carries its run id, so cleanup is a prefix match and can never touch real data:
//   users      lt<runId>-<n>                      (usernames; emails are lt<runId>-<n>@load.invalid)
//   rooms      CR-LT<RUNID>...                    (collab rooms and their workspaces)
//   contests   owned by one of the run's users

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import prismaPkg from '@prisma/client';
import type { PrismaClient as PrismaClientType } from '@prisma/client';

const { PrismaClient } = prismaPkg;
export type Prisma = PrismaClientType;

export function makePrisma(databaseUrl: string): Prisma {
    return new PrismaClient({ datasourceUrl: databaseUrl, log: ['error'] });
}

export interface TestUser {
    id: string;
    username: string;
    token: string;
}

export const newRunId = () => 'x' + crypto.randomBytes(3).toString('hex'); // x + 6 hex, e.g. x3fa91c
export const userPrefix = (runId: string) => `lt${runId}-`;
export const roomPrefix = (runId: string) => `CR-LT${runId.toUpperCase()}`;

export function signUserToken(secret: string, user: { id: string; username: string }): string {
    // The same payload the server's login puts in a token (routes/auth.ts)
    return jwt.sign({ id: user.id, username: user.username, role: 'STUDENT' }, secret, { algorithm: 'HS256', expiresIn: '12h' });
}

/** Creates `count` users and returns them with ready-made tokens */
export async function seedUsers(prisma: Prisma, runId: string, count: number, secret: string): Promise<TestUser[]> {
    const users: TestUser[] = [];
    const rows = [];
    for (let i = 0; i < count; i++) {
        const id = crypto.randomUUID();
        const username = `${userPrefix(runId)}${String(i).padStart(3, '0')}`;
        users.push({ id, username, token: signUserToken(secret, { id, username }) });
        rows.push({ id, username, email: `${username}@load.invalid`, role: 'STUDENT' as const });
    }
    for (let i = 0; i < rows.length; i += 200) await prisma.user.createMany({ data: rows.slice(i, i + 200) });
    return users;
}

/** A collab room as the app creates it: the first user owns it, the rest are active editors */
export async function seedRoom(prisma: Prisma, roomId: string, members: TestUser[]): Promise<void> {
    const [owner, ...rest] = members;
    await prisma.collabRoom.create({
        data: {
            id: roomId,
            ownerId: owner.id,
            defaultRole: 'WRITE',
            members: { create: { userId: owner.id, username: owner.username, role: 'OWNER', status: 'ACTIVE' } },
        },
    });
    if (rest.length) {
        await prisma.collabMember.createMany({
            data: rest.map(u => ({ roomId, userId: u.id, username: u.username, role: 'WRITE' as const, status: 'ACTIVE' as const })),
        });
    }
}

/** What Postgres holds for a file, as text (null when the file isn't stored) */
export async function readStoredFile(prisma: Prisma, workspaceId: string, filePath: string): Promise<string | null> {
    const row = await prisma.file.findFirst({ where: { workspaceId, path: { in: [filePath, '/' + filePath.replace(/^\/+/, '')] } } });
    if (!row) return null;
    if (row.data) return Buffer.from(row.data).toString('utf8');
    return row.content ?? '';
}

export interface Footprint {
    users: number;
    collabRooms: number;
    workspaces: number;
    files: number;
    ideSessions: number;
    contests: number;
}

/** Counts everything the run's prefixes match, without changing anything */
export async function footprint(prisma: Prisma, runId: string): Promise<Footprint> {
    const rooms = roomPrefix(runId);
    const users = await prisma.user.findMany({ where: { username: { startsWith: userPrefix(runId) } }, select: { id: true } });
    const ids = users.map(u => u.id);
    return {
        users: users.length,
        collabRooms: await prisma.collabRoom.count({ where: { id: { startsWith: rooms } } }),
        workspaces: await prisma.workspace.count({ where: { id: { startsWith: rooms } } }),
        files: await prisma.file.count({ where: { workspaceId: { startsWith: rooms } } }),
        ideSessions: await prisma.ideSession.count({ where: { id: { startsWith: rooms } } }),
        contests: ids.length ? await prisma.contest.count({ where: { ownerId: { in: ids } } }) : 0,
    };
}

/** Deletes what footprint() counts, children first. Returns the counts it removed. */
export async function cleanup(prisma: Prisma, runId: string): Promise<Footprint> {
    const before = await footprint(prisma, runId);
    const rooms = roomPrefix(runId);
    const users = await prisma.user.findMany({ where: { username: { startsWith: userPrefix(runId) } }, select: { id: true } });
    const ids = users.map(u => u.id);
    // Contests cascade to problems, tests, participants, submissions and events
    if (ids.length) await prisma.contest.deleteMany({ where: { ownerId: { in: ids } } });
    await prisma.ideSession.deleteMany({ where: { id: { startsWith: rooms } } });
    await prisma.collabRoom.deleteMany({ where: { id: { startsWith: rooms } } }); // members and comments cascade
    await prisma.workspace.deleteMany({ where: { id: { startsWith: rooms } } }); // files cascade
    if (ids.length) {
        // Rows a test user may be named in without owning them
        await prisma.contestParticipant.deleteMany({ where: { userId: { in: ids } } });
        await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
    return before;
}

/** Run ids that left test users behind (a run that was killed before its cleanup) */
export async function leftovers(prisma: Prisma): Promise<string[]> {
    const users = await prisma.user.findMany({ where: { username: { startsWith: 'ltx' } }, select: { username: true } });
    return [...new Set(users.map(u => /^lt(x[0-9a-f]{6})-/.exec(u.username)?.[1]).filter((x): x is string => !!x))];
}
