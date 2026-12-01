# Runners

[Back to the README](../README.md)

A runner is a small Go program that runs code for your server. You start it on any machine you control, such as a lab PC, a laptop or a spare VM. It connects out to your API, so it works behind a home router or a college firewall with no tunnel and no open port.

With a runner connected:

- **Contests are judged on it.** Every language is compiled once per submission, and each test runs in its own sandbox with exact CPU-time and memory limits. Wandbox's rate limit no longer applies.
- **The terminal is interactive.** Output appears while the program runs, and what you type goes to `input()`, `scanf` or `readline`.
- **More runners mean more capacity.** Each runner says how many programs it runs at once, and the server sends each job to the least busy one.

Without a runner, everything works as before on Piston or Wandbox. Runners can come and go.

## Start one

On the machine with Docker:

```bash
docker build -t colab-runner packages/runner
docker run --rm colab-runner token
```

`token` prints two lines: a token for the runner and a hash for the server. On the API server (Render: Environment), set:

```
RUNNER_TOKENS=sha256:<the hash>
```

Several runners can share one token, or each can have its own. Separate the hashes with commas.

Then start the runner:

```bash
docker run -d --name colab-runner --privileged --restart unless-stopped \
  -e RUNNER_SERVER=https://your-api.onrender.com \
  -e RUNNER_TOKEN=rt_... \
  colab-runner
```

`docker logs colab-runner` shows the languages it found and `connected to ... as "<name>"`. The server logs `[Runners] <name> connected`.

`--privileged` is needed for the same reason Piston needs it: the runner creates a sandbox for every program.

### Settings

| Variable | Default | What it does |
|---|---|---|
| `RUNNER_SERVER` | (required) | The API's address. `https://api.example.com` becomes `wss://api.example.com/_/runners`. |
| `RUNNER_TOKEN` | (required) | From `runner token` |
| `RUNNER_NAME` | the host name | Shown in the server's log and on the contest page |
| `RUNNER_CAPACITY` | CPU cores, at most 8 | Programs run at once |
| `RUNNER_SANDBOX` | `isolated` | `none` runs programs without isolation, for trying the runner on your own code only |
| `RUNNER_CGROUPS` | on | `off` limits memory per process instead of with cgroups |
| `RUNNER_WORKDIR` | `/var/runner` | Job folders and Go's build cache |

### Locally, next to `npm run dev`

```bash
docker compose --profile runner up -d --build runner
```

This uses `RUNNER_TOKEN=dev-runner-token` and connects to `http://host.docker.internal:3001`. Set `RUNNER_TOKENS=dev-runner-token` in `packages/server/.env` (a plain token works as well as a hash).

## Languages

The image has Python 3, Node.js 24 (JavaScript, and TypeScript run directly), C and C++ (gcc), Java 17, Go, Rust and bash. A runner reports only the languages it found. A language no connected runner has goes to Piston or Wandbox for terminal runs. A contest judged on runners reports it as a judge error.

## How a program is sandboxed

Each program runs:

- **As its own user.** Each of the runner's slots has a separate user, and compilers have another. A program can't read the runner's token, other jobs' files or the compiler caches.
- **Without network.** It gets a new network namespace with nothing in it, not even the host's `localhost`.
- **In its own process and mount namespaces**, with its own `/proc`. It can't see or signal any other process on the machine. When it ends, everything it started ends too.
- **With limits:**
  - CPU time (the problem's time limit)
  - memory, measured as what the program really uses (cgroups v2), or per process where cgroups aren't available
  - processes (128)
  - file size (16 MB)
  - output (the judge's limit, or 1 MB in the terminal)

Each test gets a fresh process. Its CPU time and peak memory come from the kernel. A program that goes over the time limit gets `TLE`, over the memory limit `MLE`, and over the output limit `OLE`.

## Which backend judges a contest

A contest is judged by one backend, chosen when its first submission is judged and then kept, so every participant gets the same time limits. The first choice is:

1. `JUDGE_BACKEND` on the server, if set (`runner`, `piston` or `wandbox`)
2. otherwise runners, if one is connected
3. otherwise Piston, if `PISTON_URL` is set
4. otherwise Wandbox

If a contest's backend goes offline (every runner disconnected), its submissions **wait in the queue** rather than move to another backend. They are judged as soon as a runner connects. If a runner drops in the middle of judging, the submission goes back to the queue and keeps its place.

The organizer sees the backend on the contest page and can change it under **Judged on**. Verdicts already given stay as they were; rejudge a problem to apply the change to them.

## Protocol

JSON text messages over one WebSocket. The runner opens it with `Authorization: Bearer <token>`. The server answers a wrong token with HTTP 401 before upgrading, and the runner then waits a minute before trying again.

| Direction | Message |
|---|---|
| runner → server | `hello`: name, capacity, sandbox, languages and versions |
| server → runner | `job`: `run` (one program, optionally streamed and interactive) or `batch` (compile once, run each input), with limits |
| server → runner | `stdin`, `eof`, `cancel` |
| runner → server | `compiled`, `out` (streamed output), `test` (one test's result), `done` (always last) |

The server pings every 20 seconds and drops a runner that misses two pings. A job that takes longer than its time limits plus 90 seconds is cancelled and reported as lost. The code is in [`packages/runner/internal/agent/protocol.go`](../packages/runner/internal/agent/protocol.go) and [`packages/server/src/services/execution/runnerHub.ts`](../packages/server/src/services/execution/runnerHub.ts).

## Tests

```bash
cd packages/runner
go test ./...                     # anywhere; the sandbox tests skip outside Linux
```

The sandbox tests need Linux, and isolated mode needs root. In Docker:

```bash
docker run --rm --privileged -v "$PWD:/src" -w /src golang:1.26-bookworm bash -c \
  'go test -c -o /opt/t/agent.test ./internal/agent && chmod 755 /opt/t /opt/t/agent.test && cd /tmp && /opt/t/agent.test -test.v'
```

The test binary is copied out of `go test`'s private build folder so that the sandbox users can run it. They cover:

- batches, compiling once, and compile errors
- time, memory and output limits, and signals
- streamed and interactive runs, and cancelling
- the busy reply, and a job sent right after "done"
- isolation: user, network, process namespace and files

Add `RUNNER_CGROUPS=off` or `RUNNER_TEST_SANDBOX=none` to try the other modes.
