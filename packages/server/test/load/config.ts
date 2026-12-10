// Where a run points, and the safety rules around it.
//
//   local  the server on this machine (or in a container) and the colab_load database on the local Postgres.
//          Any other database host is refused, so a stray URL can't send a local run to production.
//   prod   the deployed server and its real database. Credentials come from test/load/.env.prod (git-ignored),
//          never from the command line, and a prod run also needs --yes-prod.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const RESULTS_DIR = path.join(here, 'results');
export const ENV_PROD_FILE = path.join(here, '.env.prod');

export type Target = 'local' | 'prod';

export interface Config {
    target: Target;
    apiUrl: string;
    wsUrl: string;
    databaseUrl: string;
    jwtSecret: string;
    metricsToken: string | null;
    /** Shown in results */
    label: string;
}

const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', 'postgres']);

function parseEnvFile(file: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const eq = line.indexOf('=');
        if (eq < 1) continue;
        let value = line.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
        out[line.slice(0, eq).trim()] = value;
    }
    return out;
}

export function loadConfig(target: Target, env: NodeJS.ProcessEnv = process.env): Config {
    if (target === 'local') {
        const databaseUrl = env.LOAD_DATABASE_URL ?? 'postgresql://colab:colab@localhost:5432/colab_load';
        const db = new URL(databaseUrl);
        if (!LOCAL_DB_HOSTS.has(db.hostname)) {
            throw new Error(`Refusing to run: a local run only uses a database on localhost, 127.0.0.1 or postgres (this one is ${db.hostname}). Use --target prod for the deployed server.`);
        }
        if (db.pathname !== '/colab_load') {
            throw new Error(`Refusing to run: the load test only uses a database named colab_load (this one is ${db.pathname}). It creates and deletes test users and rooms.`);
        }
        const apiUrl = (env.LOAD_API_URL ?? 'http://localhost:3099').replace(/\/+$/, '');
        return {
            target,
            apiUrl,
            wsUrl: apiUrl.replace(/^http/, 'ws'),
            databaseUrl,
            jwtSecret: env.LOAD_JWT_SECRET ?? 'load-test-secret',
            metricsToken: env.LOAD_METRICS_TOKEN ?? 'load-metrics',
            label: 'local',
        };
    }

    if (!fs.existsSync(ENV_PROD_FILE)) {
        throw new Error(`Missing ${ENV_PROD_FILE}. Copy .env.prod.example to .env.prod and fill it in (it is git-ignored).`);
    }
    const file = parseEnvFile(ENV_PROD_FILE);
    const need = (key: string) => {
        const value = file[key];
        if (!value) throw new Error(`${key} is empty in .env.prod`);
        return value;
    };
    const apiUrl = need('PROD_API_URL').replace(/\/+$/, '');
    if (!/^https:\/\//.test(apiUrl)) throw new Error('PROD_API_URL must start with https://');
    const databaseUrl = need('PROD_DATABASE_URL');
    const dbHost = new URL(databaseUrl).hostname;
    if (LOCAL_DB_HOSTS.has(dbHost)) throw new Error('PROD_DATABASE_URL points at a local host: that is not the production database.');
    return {
        target,
        apiUrl,
        wsUrl: apiUrl.replace(/^http/, 'ws'),
        databaseUrl,
        jwtSecret: need('PROD_JWT_SECRET'),
        metricsToken: file.PROD_METRICS_TOKEN || null,
        label: new URL(apiUrl).hostname,
    };
}

/** The host of the database, for printing (never the credentials) */
export const dbHost = (cfg: Config) => new URL(cfg.databaseUrl).hostname;
