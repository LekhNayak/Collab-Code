# Setup

[Back to the README](../README.md)

- [Requirements](#requirements)
- [Environment variables](#environment-variables)
- [Database](#database)
- [Running the app](#running-the-app)
- [Scripts](#scripts)
- [User roles](#user-roles)
- [Connecting GitHub](#connecting-github)

## Requirements

- **Node.js** 20.19 or newer, or 22.12 or newer (Vite 8 needs it)
- **npm** 7 or newer, for workspaces
- **PostgreSQL** 14 or newer. For development, `docker compose up -d --wait postgres` starts one (see [Database](#database)). Production uses the [Neon](https://neon.tech/) free tier.

Optional: **Piston** for sandboxed code execution, easiest to run with Docker. Without it, code runs on the free Wandbox API. See [Code execution](code-execution.md).

> Neon's free tier suspends the database after 5 idle minutes. The first query after that waits while it wakes (usually under a few seconds). The server makes no queries while nobody uses it, so this saves Neon's monthly compute.

## Environment variables

### Server: `packages/server/.env`

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | **Yes** | PostgreSQL connection string |
| `JWT_SECRET` | **Yes** | Secret for signing tokens. Use a long random string. |
| `PORT` | No | API port (default `3001`) |
| `FRONTEND_URL` | In production | Frontend origins allowed by CORS, comma-separated. `localhost:5173` and `5174` are always allowed. |
| `DATA_DIR` | No | Where working copies of workspaces are kept (default: inside `packages/server`). Files are also kept in Postgres and restored if this directory is wiped. |
| `TRUST_PROXY` | No | Reverse-proxy hops to trust for client IPs (default `1` in production, `0` otherwise) |
| `PISTON_URL` | No | Self-hosted Piston API base, such as `http://localhost:2000/api/v2` or an ngrok URL. When unset, code runs on Wandbox. |
| `PISTON_HEADERS` | No | Extra headers for the Piston host, as JSON (`{"Authorization":"Bearer x"}`) or `Name: value; Other: value`. ngrok's warning-page header is always sent. |
| `PISTON_MAX_RUN_MS` | No | Highest per-test time limit Piston accepts. Must match `PISTON_RUN_TIMEOUT` on the Piston host (default `3000`). |
| `PISTON_COMPILE_TIMEOUT_MS` | No | Compile time limit sent to Piston. Must not exceed `PISTON_COMPILE_TIMEOUT` on the host (default `10000`). |
| `WANDBOX_RATE_PER_MIN` | No | Requests per minute sent to Wandbox (default `9`; the public API allows about 10 per IP) |
| `WANDBOX_JUDGE_RESERVED_PER_MIN` | No | Of those, how many contest judging always gets when it's waiting, so busy rooms can't stall the judge (default `3`) |
| `WANDBOX_MAX_WAITING` | No | Runs that may wait for a Wandbox slot before new ones are refused with "busy, try again" (default `30`) |
| `WANDBOX_OVERHEAD_MS` | No | Extra time allowed per Wandbox judge run for network and startup, on top of the time limit and a compile allowance per language (default `4000`) |
| `JUDGE_CONCURRENCY` | No | Submissions judged at once (default `2` on Wandbox, `4` on Piston) |
| `JUDGE_STOP_AFTER_TLE` | No | Skip a submission's remaining tests after a time-out (default `true` on Wandbox, `false` on Piston) |
| `SQL_WORKERS` | No | Worker threads running SQLite for SQL problems (default `2`) |
| `PERSIST_MAX_FILE_BYTES` | No | Largest file copied to Postgres, and the largest file the editor opens (default `2097152`, 2 MB) |
| `PERSIST_MAX_WORKSPACE_BYTES` | No | Total copied to Postgres per workspace (default `20971520`, 20 MB) |
| `PERSIST_MAX_WORKSPACE_FILES` | No | Files copied to Postgres per workspace (default `2000`) |
| `MAX_LIVE_DOCS` | No | Live documents kept in memory at once; new ones beyond this are asked to retry (default `300`) |
| `DOC_MAX_CHARS` | No | Characters of open files one workspace's live document may hold (default `12582912`, 12 million) |
| `WORKSPACE_LOCK_WAIT_MS` | No | How long a request waits for a busy workspace before failing (default `60000`) |
| `MAX_ZIP_EXPANDED_BYTES` | No | How large an uploaded zip may expand (default `104857600`, 100 MB) |
| `LOG_REQUESTS` | No | `all` logs every request, `errors` only errors and requests slower than a second (default `errors` in production, `all` otherwise) |
| `METRICS_TOKEN` | No | Bearer token for `GET /internal/metrics`. Without it the endpoint is open outside production and off in production. |

`packages/server/.env.example` is a starting point:

```env
PORT=3001
DATABASE_URL=postgresql://colab:colab@localhost:5432/colab
JWT_SECRET=change-me
# PISTON_URL=http://localhost:2000/api/v2
```

### Client: `packages/client/.env.development` locally, Vercel variables in production

| Variable | Required | Description |
|---|---|---|
| `VITE_API_URL` | **Yes** | Backend base URL, such as `http://localhost:3001` (a bare host gets `https://`) |
| `VITE_WS_URL` | No | WebSocket URL. Defaults to `VITE_API_URL` with `http(s)` swapped for `ws(s)`. |

Vite reads these at build time, so changing them in production needs a new build.

## Database

The server uses **Prisma** with PostgreSQL, and the schema changes through migrations in `packages/server/prisma/migrations`.

For development, start the local database and apply the migrations:

```bash
docker compose up -d --wait postgres
cd packages/server
cp .env.example .env      # points DATABASE_URL at the local database
npm run db:migrate        # prisma migrate dev
```

To change the schema, edit `schema.prisma` and run `npm run db:migrate` again; it creates the migration file to commit. Keep migrations **additive** (new tables, columns, indexes): during a deploy the old server keeps running against the new schema for a moment. Production applies them before each deploy (see [Deployment](deployment.md)).

To look through the data, run `npx prisma studio` in the same folder.

Besides users, rooms, exams and contests, the database holds the durable copy of workspace files (`Workspace`, `File`), IDE sessions (`IdeSession`) and custom extensions (`CustomExtension`). On startup the server imports any sessions and custom extensions that earlier versions left as JSON files under `DATA_DIR`.

> Don't point local development at the production database. Servers that share a database also share the contest judging queue, so the deployed server would pick up submissions made locally. A Neon branch isn't a good substitute: branches share the project's monthly compute.

## Running the app

From the project root:

```bash
npm run dev
```

- **Client:** http://localhost:5173
- **Server:** http://localhost:3001 (REST and WebSocket on one port)

To run them separately:

```bash
# Terminal 1
cd packages/server && npm run dev

# Terminal 2
cd packages/client && npm run dev
```

For production, `npm run build` builds every workspace. The client goes to `packages/client/dist` and the server to `packages/server/dist`. See [Deployment](deployment.md).

## Scripts

| Where | Script | What it does |
|---|---|---|
| Root | `npm run dev` | Client and server in development mode |
| Root | `npm run build` | Builds all workspaces |
| Client | `npm run dev` | Vite dev server on port 5173 |
| Client | `npm run build` | Type-check and production build |
| Client | `npm run preview` | Serves the production build locally |
| Client | `npm run lint` | ESLint |
| Server | `npm run dev` | nodemon and ts-node, restarts on changes |
| Server | `npm run build` | Compiles TypeScript to `dist` |
| Server | `npm run type-check` | `tsc --noEmit` |
| Server | `npm test` | Test suite. Needs `TEST_DATABASE_URL`, a local database it may wipe. See [Testing](testing.md). |
| Server | `npm run db:migrate` | Applies migrations to the development database, creating one after a schema change |
| Server | `npm run db:deploy` | Applies migrations without creating any (what production runs) |

## User roles

Two account roles are stored in the database and written into the JWT at login:

| Role | Access |
|---|---|
| `STUDENT` | Default for new accounts. Collab rooms, contests, taking exams, importing projects. |
| `ADMIN` | Also creates and deletes exams, monitors them live, and blocks, unblocks or removes students. |

These are separate from the per-room roles in [collab rooms](collab-rooms.md). Contests need no account role: any registered user can organize one.

There is no self-service admin signup. To promote someone, update their row:

```sql
UPDATE "User" SET role = 'ADMIN' WHERE email = 'your@email.com';
```

They must **log out and back in** afterwards. The server reads the role from the token, not from the database, so a change only takes effect when a new token is issued.

## Connecting GitHub

Accounts use email and password. To push and pull from inside the editor, a user adds their GitHub username and a personal access token (classic, `repo` scope) when the app asks, or later from the Source control panel. Cloning a public repository needs no token.
