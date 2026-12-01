// Rebuilds the test database from the migrations before the run, which also checks that the migrations
// produce the current schema. Refuses anything but a local database, so a test run can never reset the
// real one (packages/server/.env may point at production).
import { execSync } from 'child_process';
import path from 'path';

export function testDatabaseUrl(): string {
    const url = process.env.TEST_DATABASE_URL;
    if (!url) {
        throw new Error(
            'Set TEST_DATABASE_URL to a disposable local Postgres database, e.g. ' +
            'postgresql://colab:colab@localhost:5432/colab_test (docker compose up -d postgres).',
        );
    }
    const host = new URL(url).hostname;
    if (!['localhost', '127.0.0.1', 'postgres', '::1'].includes(host) && process.env.ALLOW_REMOTE_TEST_DB !== '1') {
        throw new Error(`Refusing to reset a non-local database (${host}). Tests wipe TEST_DATABASE_URL.`);
    }
    return url;
}

export default function setup() {
    const url = testDatabaseUrl();
    execSync('npx prisma migrate reset --force --skip-seed --skip-generate', {
        cwd: path.resolve(__dirname, '..'),
        env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
        stdio: 'pipe',
    });
}
