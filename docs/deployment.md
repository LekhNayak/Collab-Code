# Deployment

[Back to the README](../README.md)

The client is deployed on **Vercel**, the server on **Render**, and the database is **Neon** Postgres.

## Server on Render

`render.yaml` is a [Render Blueprint](https://render.com/docs/blueprint-spec) that creates the API from the `Dockerfile`. It doesn't create a database.

1. In the Render dashboard, choose **New → Blueprint** and select this repository.
2. When prompted, set:
   - `DATABASE_URL`: your Neon connection string
   - `FRONTEND_URL`: your Vercel URL, such as `https://your-app.vercel.app`. Separate several with commas to allow preview deployments.
   - `PISTON_URL`: leave empty to use Wandbox

Render generates `JWT_SECRET` and `METRICS_TOKEN`.

### Migrations, then deploy

Render's free plan has no pre-deploy step, so the GitHub Action [`deploy-server.yml`](../.github/workflows/deploy-server.yml) applies database migrations first and then asks Render to deploy. `render.yaml` sets `autoDeploy: false` so Render doesn't deploy before the migrations are in. The Action runs when `packages/server`, `packages/shared`, the `Dockerfile`, `start.sh` or `package-lock.json` changes on `main`, or by hand from the Actions tab.

One-time setup:

1. In Render, open the service's **Settings → Deploy Hook** and copy the URL.
2. In GitHub, add two repository secrets (**Settings → Secrets and variables → Actions**):
   - `DATABASE_URL`: the Neon connection string (the direct one, not the `-pooler` host)
   - `RENDER_DEPLOY_HOOK_URL`: the deploy hook from step 1
3. **Only for a database created before migrations existed** (with `prisma db push`), mark the first migration as already applied, once:

   ```bash
   cd packages/server
   DATABASE_URL="<the Neon URL>" npx prisma migrate resolve --applied 0_init
   ```

   Without this the Action fails safely at the migration step, since the tables already exist; nothing is deployed.

### Runners (optional)

To judge contests on your own machines and make the terminal interactive, set `RUNNER_TOKENS` on Render and start a runner anywhere with Docker. See [Runners](runner.md). Runners reconnect by themselves after a deploy or a restart.

### Where to host

Every call pays the distance between the browser and the API once, and the distance between the API and the database once for each query that has to wait for the one before it.

Measured from India in December 2026: browser to API about 260 ms, opening a WebSocket about 1 s (it needs about four trips instead of one), and API to database about 50 to 70 ms per query. `render.yaml` sets no region, so the API is probably in Render's default, Oregon, and the database is in another region: within one region that trip takes 1 to 3 ms. Check both in the Render and Neon dashboards. Then put the database in the same region as the API, and both near the users.

| Setup | Browser to API | API to database, per query |
|---|---|---|
| December 2026: API and database in different regions, far from the users | about 260 ms | about 50 to 70 ms |
| API and database in the same region, near the users | distance to the users | 1 to 3 ms |

A region can only be chosen when a Render service is created, so moving means creating new services. Both can stay free:

1. Create a new Neon project in the target region.
2. Copy the data while nobody is using the app: `pg_dump --no-owner --no-privileges "<old direct URL>" | psql "<new direct URL>"`
3. Create a new Render web service from the same repository in that region, with the same environment variables and the new `DATABASE_URL`. Keep the same `JWT_SECRET`, or everyone is signed out.
4. Update the GitHub secrets `DATABASE_URL` and `RENDER_DEPLOY_HOOK_URL`.
5. Set `VITE_API_URL` in Vercel to the new address, and redeploy.
6. Check that everything works, then delete the old Render service (both would use up the same 750 free hours a month), and later the old Neon project.

If only one thing can be moved, move the database next to the API. That needs steps 1 and 2 and the two `DATABASE_URL`s only.

### When the server sleeps

Render's free plan puts the server to sleep after 15 minutes without outside traffic. The next visitor waits while it wakes: 10 to 60 seconds.

We accept that, and don't work around it: no keep-alive requests, neither from the server itself nor from a monitoring service. Sleeping is part of the free plan. What the app does instead:

- A visitor's page asks `/healthz` as soon as it opens, so the server is already waking while they look at the first page. If it takes longer than 2.5 seconds, a notice says so.
- `/healthz` doesn't touch the database, and an idle server makes no database queries, so Neon can sleep too and its monthly compute is only spent while people use the app.

If the first visit has to be fast, use a paid plan: those don't sleep.

> A service that was deployed on 31 December 2026 may still have a `KEEP_WARM` variable under **Environment**. Nothing reads it any more; you can delete it.

### Measuring

`GET /internal/metrics` with `Authorization: Bearer <METRICS_TOKEN>` returns memory use, event-loop delay, database queries in the last minute, open WebSockets by kind and code runs by backend. It's read from memory, so checking it doesn't wake the database.

## Client on Vercel

In the Vercel project, set the root directory to `packages/client` and `VITE_API_URL` to the Render API URL, such as `https://colab-api.onrender.com`. Then deploy.

`VITE_WS_URL` is optional, since the `wss://` URL is derived from it. Vite reads these variables at build time, so changing them needs a new build.

> When a release changes both sides, deploy the server first. A new client can depend on endpoints an old server doesn't have.

## What the free plan keeps

Render's free plan wipes the disk under `DATA_DIR` whenever the API restarts or spins down after 15 idle minutes.

| Data | After a restart |
|---|---|
| Workspace files, sessions, custom extensions | Restored from Postgres automatically |
| Users, rooms, exams, contests, submissions | Always in Postgres |
| Submissions being judged | Judged again |
| Git history (`.git`) | Lost. The repository keeps its files but has no commits. |
| Files beyond 20 MB or 2,000 files per workspace | Lost, they aren't copied to Postgres. (Files over 2 MB can't be opened in the editor or copied to Postgres.) |

To keep git history, use a paid plan and uncomment the `disk` block in `render.yaml`.
