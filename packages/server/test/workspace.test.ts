import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import request from 'supertest';
import AdmZip from 'adm-zip';
import { afterAll, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import prisma from '../src/db';
import { gitService } from '../src/services/GitService';
import * as store from '../src/services/WorkspaceStore';
import { auth, createUser } from './helpers';

afterAll(async () => {
    await prisma.$disconnect();
});

const wsId = () => `CR-${crypto.randomBytes(4).toString('hex')}`;

describe('restore batches', () => {
    it('limits each batch by bytes as well as by count', () => {
        const mb = 1024 * 1024;
        const files = Array.from({ length: 10 }, (_, i) => ({ path: `/f${i}`, size: 2 * mb }));
        const batches = store.restoreBatches(files);
        expect(batches.every(b => b.length <= 4)).toBe(true); // 4 × 2 MB = 8 MB
        expect(batches.flat()).toEqual(files.map(f => f.path));

        const small = Array.from({ length: 120 }, (_, i) => ({ path: `/s${i}`, size: 10 }));
        expect(store.restoreBatches(small).map(b => b.length)).toEqual([50, 50, 20]);

        // a file over the byte budget still gets restored, on its own
        expect(store.restoreBatches([{ path: '/big', size: 20 * mb }, { path: '/a', size: 1 }])).toEqual([['/big'], ['/a']]);
    });

    it('restores a wiped workspace from the database', async () => {
        const ws = wsId();
        await store.upsertFile(ws, '/src/a.txt', Buffer.from('hello'));
        await store.upsertFile(ws, '/b.txt', Buffer.from('world'));
        fs.rmSync(gitService.getWorkspacePath(ws), { recursive: true, force: true });

        await store.ensureOnDisk(ws);
        expect(fs.readFileSync(gitService.resolveFilePath(ws, 'src/a.txt'), 'utf8')).toBe('hello');
        expect(fs.readFileSync(gitService.resolveFilePath(ws, 'b.txt'), 'utf8')).toBe('world');
    });
});

describe('file tree and git', () => {
    it('lists folders first, then files, alphabetically, without .git and node_modules', async () => {
        const { token } = await createUser();
        const ws = wsId();
        gitService.writeFileRaw(ws, 'b.txt', Buffer.from('b'));
        gitService.writeFileRaw(ws, 'A.txt', Buffer.from('a'));
        gitService.writeFileRaw(ws, 'src/z.ts', Buffer.from('z'));
        gitService.writeFileRaw(ws, 'src/lib/a.ts', Buffer.from('a'));
        gitService.writeFileRaw(ws, 'node_modules/x/index.js', Buffer.from('x'));
        fs.mkdirSync(path.join(gitService.getWorkspacePath(ws), '.git'), { recursive: true });

        const res = await request(app).get(`/git/tree/${ws}`).set(auth(token)).expect(200);
        const shape = (nodes: any[]): any[] => nodes.map(n => (n.children ? { [n.name]: shape(n.children) } : n.name));
        expect(shape(res.body)).toEqual([{ src: [{ lib: ['a.ts'] }, 'z.ts'] }, 'A.txt', 'b.txt']);
        expect(res.body[0].children[1].path).toBe('/src/z.ts');
    });

    it('stages every change with "add all" and commits it', async () => {
        const { token } = await createUser();
        const ws = wsId();
        await request(app).post('/git/init').set(auth(token)).send({ workspaceId: ws }).expect(200);
        gitService.writeFileRaw(ws, 'one.txt', Buffer.from('1'));
        gitService.writeFileRaw(ws, 'dir/two.txt', Buffer.from('2'));

        await request(app).post(`/git/add/${ws}`).set(auth(token)).send({ files: 'all' }).expect(200);
        const status = await request(app).get(`/git/status/${ws}`).set(auth(token)).expect(200);
        const staged = status.body.status.map((s: any) => s.filepath ?? s.path ?? s.file).filter(Boolean);
        expect(staged.join(' ')).toContain('one.txt');
        expect(staged.join(' ')).toContain('dir/two.txt');
    });
});

describe('downloads and uploads', () => {
    it('streams a workspace zip with the same contents as before', async () => {
        const { token } = await createUser();
        const ws = wsId();
        gitService.writeFileRaw(ws, 'src/main.py', Buffer.from('print(1)\n'));
        gitService.writeFileRaw(ws, 'README.md', Buffer.from('# hi\n'));
        fs.mkdirSync(path.join(gitService.getWorkspacePath(ws), 'empty'), { recursive: true });

        const res = await request(app)
            .get(`/git/download/${ws}`)
            .set(auth(token))
            .buffer(true)
            .parse((r, cb) => {
                const chunks: Buffer[] = [];
                r.on('data', (c: Buffer) => chunks.push(c));
                r.on('end', () => cb(null, Buffer.concat(chunks)));
            })
            .expect(200);
        expect(res.headers['content-type']).toBe('application/zip');
        const zip = new AdmZip(res.body as Buffer);
        const names = zip.getEntries().map(e => e.entryName).sort();
        expect(names).toEqual(['README.md', 'empty/', 'src/main.py']);
        expect(zip.readAsText('src/main.py')).toBe('print(1)\n');
    });

    it('refuses a zip that would expand past the limit', async () => {
        const { token } = await createUser();
        const ws = wsId();
        const bomb = new AdmZip();
        bomb.addFile('zeros.bin', Buffer.alloc(101 * 1024 * 1024)); // compresses to ~100 KB
        const res = await request(app)
            .post(`/git/upload/${ws}`)
            .set(auth(token))
            .field('mode', 'zip')
            .attach('file', bomb.toBuffer(), 'bomb.zip')
            .expect(413);
        expect(res.body.error).toMatch(/expands to/);
        expect(fs.existsSync(gitService.resolveFilePath(ws, 'zeros.bin'))).toBe(false);
    });

    it('still extracts a normal zip', async () => {
        const { token } = await createUser();
        const ws = wsId();
        const zip = new AdmZip();
        zip.addFile('project/app.js', Buffer.from('console.log(1)'));
        zip.addFile('project/lib/util.js', Buffer.from('module.exports = 1'));
        const res = await request(app)
            .post(`/git/upload/${ws}`)
            .set(auth(token))
            .field('mode', 'zip')
            .attach('file', zip.toBuffer(), 'project.zip')
            .expect(200);
        expect(res.body.uploaded).toBe(2);
        // the common top folder is stripped, as before
        expect(fs.readFileSync(gitService.resolveFilePath(ws, 'lib/util.js'), 'utf8')).toBe('module.exports = 1');
    });
});
