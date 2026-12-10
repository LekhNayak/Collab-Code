# Load test

[Back to the README](../README.md)

How many people can edit together, how long an edit takes to reach the others, and whether an edit is ever lost. The tool is in [`packages/server/test/load`](../packages/server/test/load/README.md); this page records what it measured and how far to trust it.

**Status.** Measured so far: a local server, and the production image in a container limited like Render's free plan (0.1 CPU, 512 MB) and with one CPU, all on one laptop with no internet in the path. **The deployed server has not been measured yet.** Its section at the end is empty until it has been run.

- [Headline results](#headline-results)
- [How to read the numbers](#how-to-read-the-numbers)
- [Setup](#setup)
- [Results on the Render-sized server (0.1 CPU)](#results-on-the-render-sized-server-01-cpu)
- [Results on a server with one CPU](#results-on-a-server-with-one-cpu)
- [Restarting the server while people type](#restarting-the-server-while-people-type)
- [The 300-document cap](#the-300-document-cap)
- [Contest: simultaneous submissions](#contest-simultaneous-submissions)
- [Production](#production)
- [Bugs found](#bugs-found)
- [Checking the checker](#checking-the-checker)
- [What the numbers support](#what-the-numbers-support)

## Headline results

| Question | Render-sized server (0.1 CPU, 512 MB) | One CPU |
|---|---|---|
| How many people in one file before it falls over? | Fine at 5, lagging at 10 (p95 170 to 520 ms across runs), **collapses at 20** (p50 8 s, health check stops answering) | **Fine at 30** (p95 69 ms), degraded at 50, **collapses at 75** |
| p95 sync latency, 30 people in one file | not reachable: the server collapses first | **69 ms**, p99 84 ms (the load generator was close to its own limit, see below) |
| 100 people in 20 rooms of five | not run: stopped at 10 people (p99 of the event loop over 1 s) | **p95 40 ms**, p99 101 ms, the server's CPU at its limit |
| Edits lost (ramps and reconnects, after the typing model was fixed; restarts below) | **0** | **0** |
| Server restart with people typing | Clean up to 15 typists. **At 20, edits are lost** (see [Bugs found](#bugs-found)) | not run |

Under 100 ms holds on a one-CPU server up to about 30 editors in one file, and for 100 people spread over rooms of five. It does not hold on a Render-sized server beyond a handful of people. These are all local, no-internet numbers.

## How to read the numbers

- **Latency is end to end** (typing in one client to the text appearing in another, through the real WebSocket server) and measured on this machine's clock, so it has no clock-skew error. It has no internet in it either: these are localhost numbers. Against the deployed server, both legs of the internet path are added.
- **The load generator shares this laptop with the server.** Each step reports the generator's own event-loop delay. When it is high (the 1-CPU runs at 30 users and up), the generator is part of the measured latency, so those numbers are an upper bound for the server. Steps marked "generator lagged" are the ones to treat with care.
- **Typing is simulated** at 4 to 6 characters a second in bursts, with a cursor published on every keystroke like the real editor. One in five people types at a shared spot. It is a plausible pattern, not a recording. Real people type less continuously, so real rooms can hold more.
- **Each step lasts 60 s.** The first seconds are slower (a cold room, the first save, everyone joining at once). "After warm-up" leaves out the first quarter of the step.
- **At 0.1 CPU the numbers swing between runs.** The container gets 10 ms of CPU in every 100 ms, so any burst of work stalls for tens of milliseconds, and 10 people sit on the edge. The same step gave p95 of 29 ms in one run and 250 ms in the next. Repeat a step before quoting it.

## Setup

| | |
|---|---|
| Machine | 11th Gen Intel Core i5-1155G7 (4 cores, 8 threads), 16 GB RAM, Windows 11 |
| Docker | Docker Desktop 29.1, its VM given 8 CPUs and 7.6 GB |
| Server under test | the production image (`docker build -t colab-server .`, Node 24, tini) on the compose network, against the local Postgres 17 |
| Profiles | `render-free`: `--cpus=0.1 --memory=512m`. `one-cpu`: `--cpus=1 --memory=512m` |
| Load generator | Node 24, up to 6 worker threads, the app's own y-websocket client |
| Date | 2026-12-10 |

## Results on the Render-sized server (0.1 CPU)

Hot room: one room, one file. Two ramps, to show the variance. "Loop p99" is the server's worst 2-second event-loop delay p99 above its 20 ms timer baseline.

| Run | Users | p50 ms | p95 ms | p99 ms | max ms | Loop p99 ms | Result |
|---|--:|--:|--:|--:|--:|--:|---|
| 1 | 5 | 3.7 | 28.7 | 133 | 136 | 438 | clean |
| 1 | 10 | 7.1 | 172 | 742 | 756 | 283 | clean |
| 1 | 20 | 8,081 | 15,449 | 17,053 | 20,932 | 1,081 | **collapsed**: `/healthz` stopped answering, typing ended early. Nothing lost; every client converged 12 s after the load eased |
| 2 | 5 | 4.5 | 250 | 603 | 607 | 283 | clean |
| 2 | 10 | 31.7 | 517 | 745 | 756 | 1,385 | clean; stopped here (loop p99 over 1 s) |

Other scenarios on this profile:

| Scenario | p50 | p95 | p99 | max | Result |
|---|--:|--:|--:|--:|---|
| 2 rooms of 5 (10 users) | 6.5 | 501 | 1,041 | 1,047 | clean; stopped (loop p99 1,083 ms) |
| Reconnect, 10 users, 2 sockets dropped | 14.6 | 307 | 1,058 | 2,000 | clean, 0 of 116 markers lost |

## Results on a server with one CPU

Hot room, one file:

| Users | p50 ms | p95 ms | p99 ms | max ms | Container CPU | Generator lag p99 | Result |
|--:|--:|--:|--:|--:|--:|--:|---|
| 5 | 3.9 | 24.7 | 40 | 41 | 15% | 16 ms | clean |
| 10 | 6.6 | 42.5 | 49 | 72 | 15% | 16 ms | clean |
| 20 | 17.0 | 49.4 | 62 | 85 | 43% | 25 ms | clean |
| 30 | 32.9 | 69.5 | 84 | 354 | 46% | 52 ms | clean, generator close to its limit |
| 50 | 67.9 | 312 | 452 | 1,864 | 110% | 502 ms | clean, **generator saturated**: latency includes client-side delay |
| 75 | 15,198 | 38,477 | 41,208 | 54,965 | 118% | 209 ms | **collapsed** (`/healthz` stopped answering). No edit lost |

Latency rises with the number of people because every keystroke goes to everyone else (work grows with the square of the room's size). The knee for this typing pattern is between 50 and 75 in one file.

Many rooms of five people:

| Users | Rooms | p50 ms | p95 ms | p99 ms | max ms | Container CPU | Result |
|--:|--:|--:|--:|--:|--:|--:|---|
| 30 | 6 | 4.3 | 24.7 | 45 | 52 | 44% | 6 of 6 rooms clean |
| 60 | 12 | 4.4 | 27.4 | 45 | 58 | 72% | 12 of 12 clean |
| 100 | 20 | 4.8 | 39.5 | 101 | 279 | 108% | 20 of 20 clean; the server's CPU is at its limit |

Reconnect, 30 people in one file, 20% of sockets cut abruptly (6 drops), each typing offline for 2 to 10 s and then reconnecting: **0 of 331 markers lost, texts identical everywhere**, p95 85 ms (generator lagged at 82 ms).

## Restarting the server while people type

`npm run load -- restart --container render-free --users N`: stops the container with `docker stop` (SIGTERM through tini, 30 s before SIGKILL, as Render does), waits 8 s, starts a fresh container (a fresh disk, as after a Render restart), and lets the clients reconnect on their own. They keep typing the whole time.

| Typing people | SIGTERM to exit | Exit code | After the restart |
|--:|--:|--:|---|
| 5 | 0.6 s | 0 | clean, nothing lost |
| 10 | 2.1 s | 0 | clean |
| 15 | 8.9 s | 0 | clean, clients converged 5 s after reconnecting |
| 20 | 30.5 s | **137 (killed)** | **106 of 251 markers and 3,461 characters lost** |
| 20 | 30.5 s | **137** | **114 of 252 markers, 3,733 characters lost** |
| 20 | 30.6 s | **137** | **148 of 246 markers, 4,860 characters lost** |

An earlier run at 20 people used a less faithful client and exited in 11 s; its result is not counted because its clients had not converged when they were checked. After a restart, clients took 2 to 12 s to converge on the same text. After the two collapses (20 people at 0.1 CPU, 75 at one CPU) they took 12 s and 38 s once the load eased.

## The 300-document cap

300 rooms of one person fill the server (`MAX_LIVE_DOCS`). Ten more rooms were refused: every attempt closed with code **1013 ("Server busy, try again shortly")** (561 attempts in 15 s), and their clients kept retrying on their own. After 20 rooms emptied, all 10 got in **within 2 s**. Graceful.

## Contest: simultaneous submissions

A contest with 100 participants, all subscribed to its events topic, and 30 of them pressing Submit at the same moment, judged by a local runner (8 at a time) behind the Render-sized server:

| | |
|---|---|
| Submissions accepted | 30 of 30 |
| Verdicts | 30 AC (every one correct) |
| Time to verdict | p50 19.5 s, max 23.7 s |
| Events topic subscribers | 100 of 100 subscribed |
| Organizer ends the contest, push to all subscribers | 100 of 100 heard it: p50 16 ms, p95 89 ms, max 89 ms (includes the end request itself) |

## Production

Not measured yet. To run it: copy `packages/server/test/load/.env.prod.example` to `.env.prod`, fill in the four values from Render's Environment tab, and run `npm run load -- hot-room --target prod --yes-prod` (then `many-rooms`, `reconnect` and `contest`). The run writes test accounts into the production database under a run-id prefix and removes them afterwards, and it slows the free server for the time it runs. This section holds those numbers when they exist.

## Bugs found

### Edits are lost when the server restarts under load

**Where:** `packages/server/src/index.ts` (shutdown) and `packages/server/src/collab/persistence.ts:204-217` (the "disk wins" rule). Not fixed; reported only.

**Repro:** `docker build -t colab-server .`, then `npm run load -- restart --container render-free --users 20` from `packages/server`. It failed in 3 of 3 runs. At 15 people or fewer it passes.

**What was observed:**

1. With 20 people typing into a 0.1-CPU container, `docker stop` sent SIGTERM and the process did not exit within the 30-second grace period, so Docker killed it (exit 137). The server's own limit is 20 s (`SHUTDOWN_TIMEOUT_MS` in `index.ts`), so the process was not getting through its shutdown work in time. The old container's log ends at `[Shutdown] SIGTERM received, saving open documents...`.
2. The next container logged `[Collab] <room>/main.py changed on disk; replacing stale editor content`.
3. Afterwards every client held the same text, but a large part of what had been typed since the last save was gone from it, and from Postgres: 106 to 148 of about 250 markers.

**Likely cause (not confirmed):** the new process restores the file from Postgres and sees that it differs from the saved-hash the reconnecting clients carry, which the code reads as "someone edited the file on disk", so the restored copy wins over the clients' newer text. When the old server is killed mid-shutdown, the hash the clients hold lags what reached Postgres, which would produce exactly this. A fix probably belongs in making that comparison unable to trigger after a restart, or in finishing the shutdown inside the grace period; both are changes to the server, which this test deliberately does not make.

**How much it matters:** on this machine the trigger was 20 simultaneous typists on a 0.1-CPU server during a restart. Render's free plan has the same CPU share; whether production's shutdown takes as long depends on its disk and Neon latency, which this run did not include.

## Checking the checker

- **Negative control.** `npm run load -- selftest` cuts one of ten people off for good while they type. The integrity check must report the loss, and it does (3 markers and 34 characters in the last run).
- **A flaw in the first typing model, found by the check.** In an early version two people's regions could touch, and one person's backspace deleted a neighbour's `@`, so a marker was reported missing while every client, Postgres and the character count still agreed. The saved text showed one missing `@` inside the marker. The model now gives each solo person a line of their own; four 40-person runs afterwards were all clean.
- **Clients follow the server's text.** The real editor re-binds when the server replaces a file's shared text, so the simulated clients do too (the `rebinds` counter stayed at 0 in every run reported here).
- **Online is not up to date.** Texts are compared only after every client holds the same hash, and the time that takes is recorded.

## What the numbers support

Supported by these runs, as local no-internet figures:

- Up to 30 people editing one file with p95 under 70 ms and p99 under 90 ms on a one-CPU server, and 100 people over rooms of five with p95 under 40 ms.
- No edit lost in any run that did not restart the server, across ramps up to the point each server collapsed, and across abrupt disconnects with offline typing.
- Graceful behaviour at the 300-document cap, and correct judging plus instant push for 30 simultaneous contest submissions.

Not supported:

- "30+ concurrent users" and "under 100 ms" on the Render free plan: a Render-sized server fell over at 20 in one file and was already slow at 10.
- Anything about the deployed server's latency until it has been run.
- "Zero data loss" without qualification: it does not hold across a restart under load (above).
