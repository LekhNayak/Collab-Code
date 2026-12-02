import { describe, expect, it } from 'vitest';
import { runSql } from '../src/services/contest/sqlRunner';

const schema = 'CREATE TABLE t (x INT);';
const data = 'INSERT INTO t VALUES (1), (2), (3);';
// Never ends on its own: counts forever
const RUNAWAY = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT COUNT(*) FROM n;';

describe('SQL time limits', () => {
    it('times a query by its CPU use', async () => {
        const run = await runSql({ schema, data, query: 'SELECT SUM(x) AS total FROM t;', timeLimitMs: 1000 });
        expect(run.kind).toBe('ok');
        expect(run.table?.rows).toEqual([[6]]);
        expect(run.timeMs).toBeGreaterThanOrEqual(0);
        expect(run.timeMs).toBeLessThan(200);
    });

    it('still stops a runaway query, then keeps working', async () => {
        const started = Date.now();
        const run = await runSql({ schema, data, query: RUNAWAY, timeLimitMs: 300 });
        expect(run.kind).toBe('tle');
        expect(run.timeMs).toBe(300);
        // Its budget is the limit plus the setup allowance, in CPU time; on an idle machine that's about as long
        // in real time
        expect(Date.now() - started).toBeLessThan(10_000);

        const next = await runSql({ schema, data, query: 'SELECT COUNT(*) FROM t;', timeLimitMs: 1000 });
        expect(next.kind).toBe('ok');
        expect(next.table?.rows).toEqual([[3]]);
    });

    it('stops two runaway queries at once without blocking the next query', async () => {
        const runs = await Promise.all([
            runSql({ schema, data, query: RUNAWAY, timeLimitMs: 250 }),
            runSql({ schema, data, query: RUNAWAY, timeLimitMs: 250 }),
        ]);
        expect(runs.map(r => r.kind)).toEqual(['tle', 'tle']);
        const next = await runSql({ schema, data, query: 'SELECT MAX(x) FROM t;', timeLimitMs: 1000 });
        expect(next.table?.rows).toEqual([[3]]);
    });
});
