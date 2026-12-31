import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import prisma from '../src/db';
import { auth, createUser } from './helpers';

afterAll(async () => {
    await prisma.$disconnect();
});

// What the web client sends: a plain-text POST that needs no CORS preflight (client: api.ts)
const plain = (path: string, body: string) => request(app).post(path).set('Content-Type', 'text/plain;charset=UTF-8').send(body);

describe('calls sent as plain text', () => {
    it('are the call they stand for: method, user and body', async () => {
        const { user, token } = await createUser();
        const id = `CR-plain-${user.id.slice(0, 8)}`;
        await plain('/sessions', `POST ${token}\n${JSON.stringify({ name: 'Ünïcode ✓', roomId: id })}`).expect(201);

        const saved = await plain(`/sessions/${id}`, `PUT ${token}\n${JSON.stringify({ activeTab: '/a.py' })}`).expect(200);
        expect(saved.body).toMatchObject({ name: 'Ünïcode ✓', activeTab: '/a.py' });

        const read = await plain(`/sessions/${id}`, `GET ${token}\n`).expect(200);
        const ordinary = await request(app).get(`/sessions/${id}`).set(auth(token)).expect(200);
        expect(read.body).toEqual(ordinary.body);

        await plain(`/sessions/${id}`, `DELETE ${token}`).expect(200);
        await plain(`/sessions/${id}`, `GET ${token}`).expect(404);
    });

    it('are refused like any other without a valid token', async () => {
        expect((await plain('/sessions/x', 'GET \n').expect(401)).body.error).toBe('Authentication required. No token provided.');
        expect((await plain('/sessions/x', 'GET nonsense\n').expect(401)).body.error).toBe('Invalid or expired token.');
    });

    it('are refused when malformed or too large', async () => {
        const { token } = await createUser();
        await plain('/sessions/x', `TRACE ${token}\n`).expect(400);
        await plain('/sessions/x', 'hello').expect(400);
        expect((await plain('/sessions', `POST ${token}\n{oops`).expect(400)).body.error).toBe('Malformed JSON');
        await plain('/sessions', `POST ${token}\n"${'x'.repeat(300 * 1024)}"`).expect(413);
    });

    it('are not a way for another website to sign people in or up from its visitors\' browsers', async () => {
        const { user, token } = await createUser();
        for (const first of ['POST ', `POST ${token}`]) {
            const res = await plain('/auth/register', `${first}\n${JSON.stringify({ username: `x${user.id}`, email: `x${user.id}@x.test`, password: 'x' })}`);
            expect(res.status).toBe(400);
            expect(res.body.error).toBe('Username, email and password are required');
        }
        await plain('/auth/github-credentials', `PUT ${token}\n{"githubUsername":"a","githubPat":"b"}`).expect(200);
    });

    it('need no permission, and browsers may remember the permission for the ones that do', async () => {
        const res = await request(app).options('/sessions/x').set({
            Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'authorization',
        });
        expect(Number(res.headers['access-control-max-age'])).toBeGreaterThanOrEqual(7200);
    });
});
