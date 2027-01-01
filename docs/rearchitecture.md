# Re-architecture: what's done and what's left

[Back to the README](../README.md)

In December 2026 the project was re-architected for speed and scale, still on free hosting (Vercel, Render free, Neon free, Wandbox), without losing a feature. This page records what changed, how it was checked, and what remains.

**Status:** phases 0 to 8 are done. What's left is a few smaller items, listed below.

This page is the record of the work. For how the system works and why it's fast, explained from the beginning, read [System design](system-design.md).

| Phase | What | Status |
|---|---|---|
| 0 | Safety net: tests, metrics, local database | Done |
| 1 | Stop the waste: judge, migrations, indexes, limits | Done |
| 2 | Faster client | Done, except one item |
| 3 | Push instead of polling | Done |
| 4 | Document server and saving | Done |
| 5 | Execution: batch judging, browser runs, search, multi-file runs | Done |
| 6 | Go runner agent | Done (no runner started in production yet) |
| 7 | Platform upgrades: Node 24, tini, CPU-time SQL limits | Done (Prisma 7 measured and deferred) |
| 8 | Fewer round trips | Done |

Decisions that stay: no Oracle Cloud; Go only for the code runner (the API and real-time server stay TypeScript); a self-hosted Piston, including one behind ngrok, must keep working with nothing but `PISTON_URL`; everything runs on free plans.

## What was done

### Phase 0: safety net

- **Tests.** A vitest and supertest suite against a local Postgres. It now has 158 tests in 14 files, covering the risky parts: WebSocket access, saving, rooms, exams, contests, the judge, execution, files and Git. See [Testing](testing.md).
- **Local Postgres** in `docker-compose.yml`, so local development no longer shares the production judge queue.
- **`/internal/metrics`** (token-protected): event-loop lag, memory, sockets by kind, database queries per minute, runs by backend, save times, connected runners.
- **Manual UI checklist** in [Testing](testing.md), extended in every phase.

### Phase 1: stop the waste

- **The judge makes no database queries while idle**, so Neon can suspend. It claims a submission atomically (`FOR UPDATE SKIP LOCKED`) and sends a heartbeat while judging, and if its claim is lost it stops. Its two timers became on-demand wake-ups. Measured: 0 queries over 40 idle seconds.
- **Migrations instead of `prisma db push` on every boot.** A GitHub Action applies migrations, then calls Render's deploy hook (`autoDeploy: false`). Migrations are add-only, so the old instance keeps working during a deploy.
- **Indexes** on the hot queries: submissions, exam logs and sessions, rooms, IDE sessions.
- **Fairness on Wandbox.** Judging always gets 3 of the 9 runs per minute. Interactive runs have a waiting limit, a run is cancelled when its page closes, and run time excludes the wait.
- **Room access cache**, which removes about two queries from each file request and each document connection.
- **Bounded endpoints and memory.** Paged logs and monitors; size caps on code, input, uploads, zips and clones; restores batched by size; streamed downloads.
- **Correct proctoring counters** under concurrent requests.
- **Piston that just works**: runtimes are discovered from `/runtimes`, and the ngrok header is always sent.

### Phase 2: faster client

- **Monaco loads after the IDE shell**, with only the languages used, so the page appears before the editor.
- **Fewer re-renders:**
  - the cursor position lives in its own store
  - the panels are memoized
  - dirty-file dots update only for files that changed
  - remote cursors are throttled
- **Assets are cached forever** (they have hashed names), Inter is self-hosted, and a page reloads once if a deploy removed a chunk it needs.
- **A "server is waking up" banner** while Render's free plan starts, plus fetch timeouts and readable errors.
- Unused dependencies removed.

### Phase 3: push instead of polling

- **One events WebSocket per tab** (`/_/events`), with topics for the user, a contest, a contest's organizer, and an exam. A message means "reload this". While the socket is down, pages fall back to a slow poll.
- **Polling removed** from the contest page, the contest and exam monitors, and the collab admin page.
- Blocks, unblocks and the end of a contest reach open pages immediately.

### Phase 4: document server and saving

- **y-websocket's server replaced by our own trimmed one** (`collab/yws.ts`):
  - edits are no longer echoed back to their author
  - read-only is checked on every message
  - refused connections close with a code the client can read, so it stops retrying
  - live documents are capped
- **Saving:**
  - disk work happens under a lock that has a wait timeout
  - database writes go through their own queue
  - a file counts as saved only once Postgres has it
  - no read-before-write
- **Shutdown** makes documents read-only, saves everything, then exits.
- **The file tree is read asynchronously.**

### Phase 5: execution

- **Batch judging on Wandbox.** For Python, C and C++, many tests run in one request: compile once, each test in its own process with exact CPU time. A 10-test problem takes 1 or 2 requests instead of 10. "Run samples" uses one request.
- **Python and JavaScript run in the browser** in collab rooms (Pyodide and a Web Worker), instantly after the first load. Exams still run on the server, which logs each run.
- **Multi-file programs.** Files next to the program (imports, data files) go with it, both on the server and in the browser.
- **Search panel** across the workspace, with match-case and regex.

### Phase 6: Go runner agent

- **`packages/runner`, a Go program you start anywhere with Docker.** It connects out to the API, so it needs no tunnel and no open port, and several runners can share the work.
- **Every program is sandboxed:**
  - its own user per slot
  - no network
  - its own process and mount namespaces, with its own `/proc`
  - memory limited with cgroups v2
  - CPU, process, file and output limits
- **Judging on runners:** every language, compiled once, exact CPU time and memory, no rate limit. In the end-to-end test, a 12-test submission was judged in about 0.25 s.
- **One backend per contest.** It's chosen at the contest's first judged submission and then kept. If it goes offline, submissions wait in the queue instead of moving to another backend. The organizer can change it.
- **Interactive terminal:** output appears as the program prints it, typing reaches `input()`, Ctrl+D ends the input and Ctrl+C stops the program.
- See [Runners](runner.md).

### Phase 7: platform upgrades

- **Node 24** (was Node 20) in the server image, CI and the deploy workflow.
  - Node 20 has been out of support since April 2026.
  - Measured on 1 CPU against local Postgres: roughly **1.5 to 2 times the requests per second** (285 to 295 instead of 137 to 195), with lower latency.
- **tini as PID 1.**
  - It passes Render's SIGTERM on to Node, which saves open documents and exits cleanly. Checked: `docker stop` takes 0.4 s, with exit code 0.
  - It also cleans up child processes that exit.
- **Heap cap:** `--max-old-space-size=384`, so Node collects garbage harder before it nears the free plan's 512 MB.
- **Smaller image:** 132 MB (was 143 MB), because npm's cache is no longer kept in it.
- **SQL time limits use CPU time.**
  - The worker times a query with its own thread's CPU (`process.threadCpuUsage()`).
  - The main thread kills a job only once it has used its CPU budget (`worker.cpuUsage()`), with a real-time cap of 10 times the budget.
  - Waiting for the CPU no longer counts. On Render's 0.1 CPU, a query needing 0.5 s of CPU used to get TLE under a 1 s limit (4.4 s of real time); now it's OK, timed at 309 ms.

#### Prisma 7: measured, then deferred

The plan was Prisma 7 with the `pg` adapter, for "lower memory and a faster cold start". It was built and passed all tests. The measurements showed the opposite, so the server stays on Prisma 5.22.

All figures are for Node 24, at 0.1 CPU (as on Render's free plan) unless marked:

| | Prisma 5 | Prisma 7 (small query planner) |
|---|---|---|
| Container memory, idle | 40 MB | 56 to 59 MB |
| JavaScript heap in use | 19 MB | 29 to 35 MB |
| Boot to healthy | 5.3 to 5.6 s | 9.5 to 10.2 s |
| Requests per second | 19 to 23 | 22 |
| Requests per second (1 CPU) | 285 to 295 | 293 to 309 |

Why it's heavier:

- Prisma 7's query planner is WebAssembly, loaded from a base64 string inside Node's heap.
- Its client and the `pg` adapter take about 1.7 s to load at 0.1 CPU, against 0.6 s for Prisma 5's native engine.
- The default "fast" planner is bigger still: about 64 MB of container memory.

**When to revisit:** when Prisma 5 stops working on a Node version we need, or when a Prisma release fixes the start-up cost. The upgrade is about an hour:

1. Install `prisma`, `@prisma/client` and `@prisma/adapter-pg` at 7.x.
2. In the generator, set `provider = "prisma-client"`, `output = "../src/generated/prisma"`, `moduleFormat = "cjs"` and `compilerBuild = "small"`.
3. Add `prisma.config.ts` (with `url: process.env.DATABASE_URL ?? ''`) and remove `url` from the schema.
4. Create the client with `new PrismaClient({ adapter: new PrismaPg({ connectionString, max, connectionTimeoutMillis: 15000, idleTimeoutMillis: 60000 }) })`.
5. Replace `$use` with a `$extends({ query: { $allOperations } })` counter.
6. Import types from `src/generated/prisma/client`.
7. Pass `Buffer` values to `Bytes` fields as `Uint8Array<ArrayBuffer>`.
8. Use `migrate reset --force` without the removed flags. Prisma 7 refuses to reset a database when run by an AI agent unless the user consents.
9. Remove `openssl` and the `.prisma` copy from the Dockerfile.

### Phase 8: fewer round trips

The earlier phases made the server fast; this one is about the distance to it. Opening a room made 19 requests, most of them waiting for the one before, and a contest verdict took 4 seconds for a query that is judged in 10 ms. Now one request enters a room, exam workspace or contest with everything the page needs, the document and the likely files come with the WebSocket, and verdicts are pushed with their details. The full list is in [Architecture: Round trips](architecture.md#round-trips).

Measured on the **live site** on 31 December 2026, in Chrome on a laptop in India (medians of 2 to 8 runs, in milliseconds). There were two releases that day; "Before" is the page before both, against the same server:

| | Before | First release | Second release |
|---|--:|--:|--:|
| Open a room by its link: the code can be read | 3,332 | 1,152 | 617 |
| Open a room by its link: the editor can be typed in | 3,332 | 1,669 | 1,273 |
| Open a room from the room list: read | 2,774 | 1,082 | 416 |
| Open a room from the room list: type | 2,774 | 1,587 | 1,098 |
| Reload a room: read | 2,367 | 1,084 | 395 |
| Reload a room: type | 2,367 | 1,480 | 1,071 |
| A first visit ever, by link: read | | 1,319 | 806 |
| Open another file | 613 | 47 | 47 |
| Create a file | 1,547 | 365 | 354 |
| Requests to open a room | 20 | 4 | 4 |

The prediction for the first release, made on one laptop with the distances simulated, was 400 ms for reading. It had missed that a WebSocket takes about 700 ms longer to connect than a request on the live site.

Three changes followed from that, and they are the second release: the beginning of the open file now comes with the join answer, the editor is created while the document is still on its way, and creating a room takes 2 trips to the database instead of 10. The corrected simulation predicted 420 ms for reading after a reload, and the live site shows 395 ([System design, "The numbers"](system-design.md#14-the-numbers)). Contests were not measured on the live site.

What was in the way, besides the number of requests: Prisma's `updateMany` is three trips to the database (`BEGIN` and `COMMIT` are one each), and a connection's first use of a query is two, so what remains is mostly the distance between the API and the database. And with the network out of the way, starting Monaco held the page up for half a second at the moment the code arrived, so it now starts after the text is on screen.

Two old bugs that could lose typing came up on the way and are fixed, each with tests that failed first: someone reconnecting with unsaved typing after a save they never heard about, when the file had been opened again meanwhile; and a deploy, where the new server trusted its older copy of a file over what the previous one was still saving.

A third problem showed while measuring during a deploy: creating a file in the minute when two servers run ended in "Not connected to this workspace yet". The whole room now moves to the new server together ([System design, "One room, two servers"](system-design.md#711-one-room-two-servers)). The same section describes what is left of it: someone who reloads or reconnects just then can still lose typing, if the previous server lives longer than 20 seconds.

## How it was checked

- **Server:** 158 automated tests against Postgres, run on every push (CI).
- **Runner:** Go tests on Linux as root, in CI and locally, with cgroups, without cgroups, and in plain mode. They cover limits, signals, isolation, streaming, typing and cancelling.
- **End to end:** the real server and the real runner container, 29 checks:
  - all 9 languages
  - the time, memory and output limits
  - isolation: no network, no reading secrets or the runner's token, a fork bomb ends
  - typing into a program, and stopping it
  - contest verdicts (AC, TLE, MLE, CE)
  - reconnecting after a server restart, and refusing a wrong token
- **Under load:** the load test (`packages/server/test/load`, results in [Load test](load-test.md)): many simulated editors, contest submitters, abrupt disconnects and a server restart, on a Render-sized container and on one CPU.
- **In the browser:** the collab flows in a headless browser after phase 4, and your click-through after each phase.
- **Bugs found this way and fixed before release:**
  - Node and Java couldn't start under a data-memory limit
  - signals were ignored because the program ran as PID 1
  - a job sent right after another finished could be refused as busy
  - on a machine where the runner isn't containerized, `/proc` listed the machine's processes
  - concurrent room joins failed
  - a removed person's page kept reconnecting

## What's left

### To do on your side

- [ ] **Move the server nearer to its users.** A health check from one client took about 260 ms although its nearest Cloudflare point answered in 33 ms, so the origin was far from it (`render.yaml` sets no region, and Render's default is Oregon). A free service in a region near the users would cut most of that from every edit. Render can't move a service: create a new one there, with the database in the same region. The API and the database are also in different regions today, about 50 to 70 ms per query; the steps are in [Deployment, "Where to host"](deployment.md#where-to-host).
- [ ] **Deploy migration `3_file_state_vector` before the new server** (the GitHub Action does). Without the column, saving fails.
- [ ] **Start a runner** to judge contests on your own machine and get the interactive terminal in production:
  1. run `runner token`
  2. put the hash in `RUNNER_TOKENS` on Render
  3. `docker run --privileged ...` with `RUNNER_SERVER` and `RUNNER_TOKEN`

  See [Runners](runner.md).
- [ ] **Point local `packages/server/.env` back at the local database** (`postgresql://colab:colab@localhost:5432/colab`) after using Neon for the migration.
- [ ] **Check that `JWT_SECRET` on Render is a long random string.**
- [ ] If a screenshot of `.env` was shared anywhere, **reset the Neon password** and update the GitHub secret and Render.

### Smaller items not done

| Item | Why it's not done yet |
|---|---|
| File-tree cache and ETag | The tree is read asynchronously, but from disk on every request. |
| Smoother restarts with ~30 people in one file | Nothing is lost, but a 0.1-CPU server lags for a while as everyone reconnects ([Load test](load-test.md#after-the-changes)). |
| `packages/shared` holding the events protocol types | Each side still has its own copy of these types. |
| Document update log (`DocUpdate` table) | Deliberately gated: build it only if the metrics show saving costs too much CPU or Neon storage. |
| Contest "Run samples" and SQL in the browser | Deliberately skipped: samples should behave exactly like the judge, and they're one request now. |
| ripgrep for search | The Node search is fast enough at these workspace sizes. |
| Publishing the runner image (multi-arch, to a registry) | It's built from source for now. |
| Proctoring event batching | Low value after push events. |

### Later, when there's budget

- **Several API instances:** a persistent disk (so Git history survives restarts), workspaces split across instances, events shared through Postgres `LISTEN/NOTIFY` or Redis.
- **A Rust (`yrs`) document server**, only if measurements show per-document CPU is the limit.
- **More runners for bigger contests.** No code change is needed: start more.

## Where the work is

- **Branch:** everything is merged into `main`.
- **Plan:** the phased plan this followed, with the reasoning for each decision.
- **Guides:**
  - [System design](system-design.md)
  - [Architecture](architecture.md)
  - [Code execution](code-execution.md)
  - [Runners](runner.md)
  - [Deployment](deployment.md)
  - [Testing](testing.md)
