import { createRequire } from 'module';
import { defineConfig } from 'vitest/config';

const require = createRequire(import.meta.url);

// Tests share one Postgres database (TEST_DATABASE_URL), so files run one at a time.
export default defineConfig({
    resolve: {
        // y-websocket's server require()s yjs; in production (compiled to CommonJS) our code does too.
        // Without this, tests would load yjs's ESM build next to the CommonJS one: two copies of Yjs.
        alias: { yjs: require.resolve('yjs') },
    },
    test: {
        // y-protocols imports yjs too: let Vite process it so that import goes through the alias above
        server: { deps: { inline: ['y-protocols', 'y-websocket'] } },
        include: ['test/**/*.test.ts'],
        globalSetup: ['test/globalSetup.ts'],
        setupFiles: ['test/setup.ts'],
        fileParallelism: false,
        pool: 'forks',
        testTimeout: 30_000,
        hookTimeout: 60_000,
    },
});
