// Runs in every test file before the app's modules load: point them at the test database and a scratch
// workspace folder, never at whatever .env says.
import os from 'os';
import path from 'path';
import fs from 'fs';
import { testDatabaseUrl } from './globalSetup';

process.env.DATABASE_URL = testDatabaseUrl();
process.env.JWT_SECRET = 'test-secret';
process.env.NODE_ENV = 'test';
process.env.LOG_REQUESTS = 'errors';
process.env.DEPLOY_OVERLAP_MS = '1'; // the first minutes after a start are special; the tests can't wait for them to pass
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-test-'));
delete process.env.PISTON_URL;
delete process.env.METRICS_TOKEN;
