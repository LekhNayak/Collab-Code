# Load test

Measures how many people can edit together, how long an edit takes to reach the others, and whether any edit is ever lost. Results and what they mean are in [docs/load-test.md](../../../../docs/load-test.md).

It plays the part of real browsers: each simulated person is the same Yjs client the app uses (`y-websocket`'s provider), with its own document, a typing model, a published cursor, and the app's own REST calls. Nothing is mocked.

```
npm run load -- smoke                       # 3 people, 20 s: does the tool work?
npm run load -- selftest                    # negative control: the integrity check must catch a deliberate loss
npm run load -- hot-room --sizes 5,10,20,30 --duration 60
npm run load -- many-rooms --sizes 30,60,100
npm run load -- reconnect --users 30
npm run load -- restart --container render-free --users 10
npm run load -- contest                     # needs a runner
npm run load -- cleanup --leftovers         # what an interrupted run left behind (add --yes to delete)
```

Run these from `packages/server`. Node 24 runs the TypeScript directly; there is no build step.

## Targets

| | What it needs | Notes |
|---|---|---|
| `--target local` (default) | A server on `http://localhost:3099` and the `colab_load` database on the local Postgres (`docker compose up -d --wait postgres`, `createdb colab_load`, `prisma migrate deploy`) | `LOAD_API_URL`, `LOAD_DATABASE_URL`, `LOAD_JWT_SECRET`, `LOAD_METRICS_TOKEN` override the defaults. A database on any other host, or not named `colab_load`, is refused. |
| `--target local --container render-free` | The production image (`docker build -t colab-server .` from the repo root) | The tool starts it with `--cpus=0.1 --memory=512m` (Render's free plan), samples `docker stats`, and removes it afterwards. `one-cpu` gives it one CPU. |
| `--target prod --yes-prod` | `test/load/.env.prod` (copy `.env.prod.example`; git-ignored) | Sends real load to the deployed server and writes test rows into its database. |

## What a step does

1. Seeds test users and rooms straight into the database. Everything carries the run id (`lt<runId>-…` users, `CR-LT<RUNID>…` rooms), so the cleanup at the end removes exactly these rows, and a dry run (`cleanup --run <id>`) shows what it would remove.
2. Puts a 120-line Python file in each room through the app's own `PUT /git/file`.
3. Starts worker threads and connects everyone, staggered like people arriving.
4. Everyone types for the step's duration: 4 to 6 characters a second in bursts of 1 to 3 s, pauses of 1 to 4 s, an occasional backspace, a cursor published at most every 80 ms (as the editor does). One in five people types at one shared spot (real concurrent editing); the others each type in front of a line of their own.
5. Waits until everyone is back online and every client holds the same text, then runs the integrity checks.

## How latency is measured

Every 12 typed characters a person inserts a marker: `@@<user>~<n>~<time sent>~<flag>@@`. The send time is inside the marker, so any other client, in any worker thread, works out how long the edit took the moment its own copy of the document contains it. All threads share one machine clock, so no coordination is needed.

- Sent-to-seen time is the whole path: sender's WebSocket, server, receiver's WebSocket, Yjs applying the update.
- Markers typed while offline, and markers that reach a client through the first state transfer after it connects, do not count as latency (they count for integrity).
- Each step reports p50, p90, p95, p99 and max, plus p95 per quarter of the step, to show latency climbing when a server falls behind.

## How integrity is checked

After typing stops, for every room:

- every client's text is identical;
- a brand-new client connecting now (which is what the server's live document holds) has the same text;
- after `POST /git/flush` (Ctrl+S), Postgres holds the same text; with a local container, the file on its disk too;
- every marker that was typed is in the text exactly once;
- the text's length equals the starting length plus all inserted characters minus all deleted ones;
- after everyone leaves, Postgres still holds that text (the "last person left" save).

`npm run load -- selftest` proves these checks can fail: it cuts one person off for good and expects the check to report the lost edits.

## Caveats

- Latency is measured on this machine's clock, so it has no clock-skew error, but it is end to end: against production it includes the internet path to the server on both legs.
- The load generator shares this machine's CPU with the server in local runs. Each step reports the generator's own event-loop delay; if it is high, the numbers include client-side lag.
- Typing is simulated. It is a plausible pattern, not a recording of real users.
- Every clean run measured here also contains startup effects: the first seconds of a step (a cold room, the first save) can be slower than the rest. The per-quarter numbers show this.
- While validating the tool, an early version of the typing model let a solo person's backspace delete a neighbour's character when their regions touched. The integrity check caught it (a marker lost one `@`), and the model now gives every solo person a line of their own and keeps the shared spot apart. If you change the model, run `hot-room --sizes 40` several times: every run must be clean.
