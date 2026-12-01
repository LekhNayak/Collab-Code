// The HTTP API, without listening or background work, so tests can drive it directly.
import express, { type Request, type Response, type NextFunction } from 'express';
import cors from 'cors';
import authRoutes from './routes/auth';
import gitRoutes from './routes/git';
import executionRoutes from './routes/execution';
import sessionRoutes from './routes/sessions';
import examRoutes from './routes/exam';
import contestRoutes from './routes/contests';
import collabRoutes from './routes/collab';
import { requestLogger } from './middleware/requestLogger';
import { globalApiLimiter } from './middleware/rateLimiter';
import { attachUser, requireAuth } from './middleware/auth';
import { metricsSnapshot } from './metrics';
import { runnerHub } from './services/execution/runnerHub';

export const app = express();

// Behind Render/Fly's load balancer every request arrives from the proxy's IP; trust X-Forwarded-For
// so IP-based rate limits apply per client instead of to all users at once.
app.set('trust proxy', Number(process.env.TRUST_PROXY ?? (process.env.NODE_ENV === 'production' ? 1 : 0)));

// Browsers send Origin without a trailing slash; accept FRONTEND_URL with or without scheme/slash
const toOrigin = (u: string) => (/^https?:\/\//i.test(u) ? u : `https://${u}`).replace(/\/+$/, '');

export const allowedOrigins = ['http://localhost:5173', 'http://localhost:5174'];
if (process.env.FRONTEND_URL) {
    process.env.FRONTEND_URL.split(',').map(u => u.trim()).filter(Boolean).forEach(u => allowedOrigins.push(toOrigin(u)));
}

app.use(cors({
    origin: allowedOrigins,
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization']
}));

// Health check for the platform and for keep-warm pings. Registered before everything else so probes
// don't count against rate limits, and it never touches the database: a ping every few minutes keeps
// the API awake without keeping Neon's compute awake.
app.get('/healthz', (req, res) => {
    res.json({ status: 'ok' });
});

// Measurements for comparing performance changes (memory, event-loop lag, DB queries per minute, sockets).
// Off unless METRICS_TOKEN is set; outside production it's open for local measuring.
app.get('/internal/metrics', (req, res) => {
    const token = process.env.METRICS_TOKEN;
    const given = req.headers.authorization?.replace(/^Bearer /, '') ?? req.query.token;
    if (token ? given !== token : process.env.NODE_ENV === 'production') return res.status(404).end();
    res.json({ ...metricsSnapshot(), runners: runnerHub.status() });
});

// Verify the token once, then rate-limit by user (falls back to IP), then log
app.use(attachUser);
app.use(globalApiLimiter);
app.use(requestLogger);

// Body limits per area: file contents and contest test data are large, everything else is small. Parsing
// happens after rate limiting, so a limited client can't make the server parse megabytes.
const json = (limit: string) => express.json({ limit });

app.use('/auth', json('100kb'), authRoutes);
app.use('/git', json('5mb'), requireAuth, gitRoutes);
app.use('/execute', json('2mb'), requireAuth, executionRoutes);
app.use('/sessions', json('1mb'), requireAuth, sessionRoutes);
app.use('/exam', json('2mb'), requireAuth, examRoutes);
app.use('/contests', json('5mb'), requireAuth, contestRoutes);
app.use('/collab', json('1mb'), requireAuth, collabRoutes);

app.get('/', (req, res) => {
    res.send('Collaborative IDE API Gateway');
});

// Body parser errors (too large, malformed JSON) as JSON, like every other API error
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large' });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON' });
    next(err);
});
