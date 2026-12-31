import dotenv from 'dotenv';
dotenv.config();

import { app, allowedOrigins } from './app';
import { setupWebSocket } from './socket/index';
import { flushAll } from './collab/persistence';
import { freezeAllDocuments } from './collab/yws';
import { importLegacySessions } from './services/sessionService';
import { loadCustomExtensions } from './services/extensionRegistry';
import { startJudge, stopJudge } from './services/contest/judge';
import prisma from './db';
import { runnerHub } from './services/execution/runnerHub';

const port = process.env.PORT || 3001;
console.log(`[Init] CORS origins: ${allowedOrigins.join(', ')}`);

const server = app.listen(port, () => {
    console.log(`Server running on port ${port}`);
    console.log(`[Init] API Gateway is ready`);
});

setupWebSocket(server);

importLegacySessions().catch(err => console.error('[Init] Failed to import legacy sessions:', err));
loadCustomExtensions().catch(err => console.error('[Init] Failed to load custom extensions:', err));
startJudge();

// Render's free plan sleeps after 15 minutes without outside traffic, and waking takes 10 to 60 s. A request to our own
// public address comes back in through Render, so it counts as traffic. /healthz never touches the database, so Neon still sleeps.
if (process.env.KEEP_WARM === '1' && process.env.RENDER_EXTERNAL_URL) {
    const keepWarm = setInterval(() => {
        fetch(`${process.env.RENDER_EXTERNAL_URL}/healthz`)
            .then(res => res.body?.cancel())
            .catch(() => {});
    }, 10 * 60 * 1000);
    keepWarm.unref();
}

// Save open documents before exiting. In the container, tini (PID 1) passes the platform's SIGTERM on to
// this process; without a handler Node would exit at once, mid-edit.
const SHUTDOWN_TIMEOUT_MS = 20000;
let shuttingDown = false;
const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Shutdown] ${signal} received, saving open documents...`);
    const work = async () => {
        // Submissions being judged go straight back to the queue for the next instance
        await stopJudge();
        // Runners reconnect to the next instance on their own
        runnerHub.closeAll();
        // Stop accepting edits so nothing changes during the last saves; clients keep what they type and send it
        // to the next instance when they reconnect
        freezeAllDocuments();
        // Every open document, the final saves of ones whose last client just left, and every queued database write
        await flushAll();
        await prisma.$disconnect();
    };
    await Promise.race([work(), new Promise(resolve => setTimeout(resolve, SHUTDOWN_TIMEOUT_MS))]);
    process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', err => console.error('[Process] Unhandled rejection:', err));
