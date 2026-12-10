// The live-document cap: the server keeps at most MAX_LIVE_DOCS (300) documents in memory. This opens that many
// rooms with one person each, then ten more, and checks that the extra ten are turned away politely (close code
// 1013, "try again shortly"), that their clients keep retrying on their own, and that they get in once a room
// empties and its document is released. Local container only: it writes 310 rooms.

import fs from 'node:fs';
import path from 'node:path';
import { http } from './api.ts';
import { Cluster } from './cluster.ts';
import { roomPrefix, seedRoom } from './db.ts';
import { FILE, initialContent } from './steps.ts';
import type { RunContext } from './steps.ts';
import { DEFAULT_MODEL } from './vuser.ts';
import type { UserSpec } from './vuser.ts';
import { fmt, log, pool, sleep } from './util.ts';

export interface CapResult {
    profile: string;
    cap: number;
    connectedWithinCap: number;
    extraRooms: number;
    extraConnectedWhileFull: number;
    extraCloseCodes: Record<string, number>;
    extraConnectedAfterFreeing: number;
    secondsToGetIn: number | null;
    notes: string[];
}

export async function runDocCap(ctx: RunContext, cap = 300, extra = 10): Promise<CapResult> {
    if (ctx.cfg.target !== 'local') throw new Error('doc-cap writes hundreds of rooms: local container only');
    const total = cap + extra;
    if (ctx.users.length < total) throw new Error(`doc-cap needs ${total} users`);
    const urls = { apiUrl: ctx.cfg.apiUrl, wsUrl: ctx.cfg.wsUrl };
    log(`── doc-cap: ${cap} rooms fill the server, ${extra} more must be turned away and then admitted`);
    const notes: string[] = [];

    const specs: UserSpec[] = ctx.users.slice(0, total).map((u, i) => ({
        id: u.id, username: u.username, token: u.token, room: `${roomPrefix(ctx.runId)}CAP${String(i).padStart(3, '0')}`,
        index: 0, global: i, shared: false, seed: i + 1,
    }));
    await pool(specs, 8, async spec => {
        const user = ctx.users.find(u => u.id === spec.id)!;
        await seedRoom(ctx.prisma, spec.room, [user]);
        const put = await http(ctx.cfg, user.token, 'PUT', `/git/file/${spec.room}/${FILE}`, { content: initialContent() });
        if (put.status !== 200) throw new Error(`could not create ${FILE} in ${spec.room}: ${put.status}`);
    });

    const keep = specs.slice(0, cap - 20);
    const leavers = specs.slice(cap - 20, cap);
    const surplus = specs.slice(cap);
    const clusters: Cluster[] = [];
    try {
        const fill = new Cluster(keep, DEFAULT_MODEL, urls, 4);
        const leave = new Cluster(leavers, DEFAULT_MODEL, urls, 1);
        clusters.push(fill, leave);
        const filled = (await Promise.all([fill.request('connect', { staggerMs: 25, timeoutMs: 120_000 }, 600_000), leave.request('connect', { staggerMs: 25, timeoutMs: 120_000 }, 600_000)])).flat();
        const connectedWithinCap = filled.reduce((n, r) => n + r.connected, 0);
        log(`   ${connectedWithinCap}/${cap} rooms connected`);

        // The extra rooms while the server is full
        const surplusCluster = new Cluster(surplus, DEFAULT_MODEL, urls, 1);
        clusters.push(surplusCluster);
        const started = Date.now();
        const first = await surplusCluster.request('connect', { staggerMs: 50, timeoutMs: 15_000 }, 120_000);
        const whileFull = first.reduce((n, r) => n + r.connected, 0);
        const codes = (await surplusCluster.request('closeCodes'))[0].codes as Record<string, number>;
        log(`   with the server full: ${whileFull}/${extra} got in; close codes seen by the extra clients: ${JSON.stringify(codes)}`);
        if (whileFull > 0) notes.push(`${whileFull} extra rooms connected although ${cap} documents were already live`);
        if (!codes['1013']) notes.push('the extra clients never saw close code 1013 (server busy)');

        // Free some documents: the last person leaves, the document is released, the retrying clients get in
        await leave.close();
        log('   20 rooms emptied; waiting for the extra clients (still retrying on their own) to get in');
        let online = 0;
        let seconds: number | null = null;
        for (let waited = 0; waited < 60; waited++) {
            await sleep(1000);
            online = (await surplusCluster.request('online')).reduce((n, r) => n + (r.online as number), 0);
            if (online === extra) {
                seconds = waited + 1;
                break;
            }
        }
        log(`   ${online}/${extra} extra clients got in${seconds !== null ? ` within ${seconds} s` : ' (not all within 60 s)'}`);
        if (online < extra) notes.push(`only ${online} of ${extra} extra clients got in after rooms were freed`);

        const result: CapResult = {
            profile: ctx.profile, cap, connectedWithinCap, extraRooms: extra, extraConnectedWhileFull: whileFull,
            extraCloseCodes: codes, extraConnectedAfterFreeing: online, secondsToGetIn: seconds, notes,
        };
        fs.mkdirSync(ctx.outDir, { recursive: true });
        fs.writeFileSync(path.join(ctx.outDir, 'doc-cap.json'), JSON.stringify(result, null, 2));
        log(`   ${notes.length ? 'PROBLEMS: ' + notes.join(' | ') : 'graceful: ' + fmt(seconds ?? NaN) + ' s from freeing a slot to the extra clients getting in'}`);
        return result;
    } finally {
        await Promise.all(clusters.map(c => c.close().catch(() => undefined)));
    }
}
