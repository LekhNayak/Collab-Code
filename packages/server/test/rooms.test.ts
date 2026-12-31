import crypto from 'crypto';
import { afterAll, describe, expect, it } from 'vitest';
import prisma from '../src/db';
import { metricsSnapshot } from '../src/metrics';
import {
    approveRequest, createRoom, documentAccess, filesAccessError, joinRoom, kickMember, mayListen, setDefaultRole, setMemberRole,
} from '../src/collab/rooms';

afterAll(async () => {
    await prisma.$disconnect();
});

const roomId = () => `CR-${crypto.randomBytes(4).toString('hex')}`;
const queries = () => metricsSnapshot().db.queriesTotal;

describe('room access cache', () => {
    it('answers repeated access checks from memory, and concurrent ones with a single load', async () => {
        const id = roomId();
        await createRoom(id, { id: 'owner-1', name: 'Owner' }, 'WRITE');

        const first = queries();
        await Promise.all(Array.from({ length: 10 }, () => documentAccess(id, 'owner-1')));
        expect(queries() - first).toBeLessThanOrEqual(2); // the room and its members, side by side

        const before = queries();
        for (let i = 0; i < 20; i++) {
            expect(await filesAccessError(id, 'owner-1', true)).toBeNull();
            expect(await mayListen(id, 'owner-1')).toBe(true);
        }
        expect(queries()).toBe(before);
    });

    it('sees every change made through the room functions immediately', async () => {
        const id = roomId();
        await createRoom(id, { id: 'owner-2', name: 'Owner' }, 'READ');
        expect(await filesAccessError(id, 'guest-2', false)).toBe('You have not been let into this room yet');

        await joinRoom(id, { id: 'guest-2', name: 'Guest' });
        expect(await mayListen(id, 'guest-2')).toBe(true); // pending people may listen
        expect(await filesAccessError(id, 'guest-2', false)).toBe('You have not been let into this room yet');

        await approveRequest(id, 'owner-2', 'guest-2');
        expect(await filesAccessError(id, 'guest-2', false)).toBeNull();
        expect(await filesAccessError(id, 'guest-2', true)).toBe('You have read-only access in this room');
        expect(await documentAccess(id, 'guest-2')).toEqual({ allowed: true, readOnly: true });

        await setMemberRole(id, 'owner-2', 'guest-2', 'WRITE');
        expect(await filesAccessError(id, 'guest-2', true)).toBeNull();
        expect(await documentAccess(id, 'guest-2')).toEqual({ allowed: true, readOnly: false });

        await kickMember(id, 'owner-2', 'guest-2');
        expect(await filesAccessError(id, 'guest-2', false)).toBe('You were removed from this room');
        expect(await mayListen(id, 'guest-2')).toBe(false);
        expect(await documentAccess(id, 'guest-2')).toEqual({ allowed: false, readOnly: true });

        // a kicked person who joins again waits, with the role newcomers get now
        await setDefaultRole(id, 'owner-2', 'COMMENT');
        await joinRoom(id, { id: 'guest-2', name: 'Guest' });
        const member = await prisma.collabMember.findUniqueOrThrow({ where: { roomId_userId: { roomId: id, userId: 'guest-2' } } });
        expect(member).toMatchObject({ status: 'PENDING', role: 'COMMENT' });
        expect(await mayListen(id, 'guest-2')).toBe(true);
    });

    it('files one request when someone joins twice at once', async () => {
        const id = roomId();
        await createRoom(id, { id: 'owner-4', name: 'Owner' }, 'WRITE');
        // several rounds: the race depends on timing
        for (let round = 0; round < 5; round++) {
            const states = await Promise.all([
                joinRoom(id, { id: `twice-${round}`, name: 'Twice' }),
                joinRoom(id, { id: `twice-${round}`, name: 'Twice' }),
                joinRoom(id, { id: `twice-${round}`, name: 'Twice' }),
            ]);
            expect(states.map(s => s.me.status)).toEqual(['PENDING', 'PENDING', 'PENDING']);
        }
        expect(await prisma.collabMember.count({ where: { roomId: id, userId: { startsWith: 'twice-' } } })).toBe(5);
    });

    it('doesn\'t remember "no such room" once someone creates it', async () => {
        const id = roomId();
        expect(await documentAccess(id, 'x')).toBeNull(); // open: nobody set it up
        await createRoom(id, { id: 'owner-3', name: 'Owner' }, 'WRITE');
        expect(await documentAccess(id, 'x')).toEqual({ allowed: false, readOnly: true });
    });
});
