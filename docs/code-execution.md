# Code execution

[Back to the README](../README.md)

Code runs on the free [Wandbox](https://wandbox.org) API by default, with nothing to set up. Wandbox allows about 10 runs per minute per IP, and every user of the server shares that, so the server paces its own requests:

- Runs people start go ahead of contest judging, except that judging always gets a share of each minute (3 of the 9 runs by default) while submissions are waiting, so a busy room can't stall a contest.
- When too many runs are already waiting, new ones get "The code runner is busy right now" instead of waiting for minutes.
- A run is cancelled when the person closes the page before it starts, and gives its slot back.
- The run time shown is the run itself, not the wait for a slot.

The public emkc.org Piston API is whitelist-only, so it isn't used.

## Using your own Piston

```bash
docker compose up -d piston
```

Set `PISTON_URL=http://localhost:2000/api/v2` in `packages/server/.env`, install the runtimes you need in Piston, and restart the server.

The server reads Piston's installed runtimes from `/runtimes` and uses the newest version of each language, so any Piston with the usual packages works.

### Piston on your own computer, through a tunnel

A Piston running on your machine can serve the deployed server through a tunnel such as ngrok:

```bash
docker compose up -d piston
ngrok http 2000
```

Set `PISTON_URL` on the server to the tunnel's URL plus `/api/v2`, for example `https://your-name.ngrok-free.app/api/v2`. Nothing else is needed: the server always sends the header that skips ngrok's free-plan warning page. Other tunnels that need a header can get it through `PISTON_HEADERS`.

ngrok's free plan allows 20,000 requests a month. Judging sends one request per test case, so a large contest can use a good part of that.

## Languages

`python`, `javascript` (or `node`), `typescript`, `java`, `c`, `cpp`, `go`, `rust` and `bash`.

SQL contest problems run on SQLite inside the server and use neither Wandbox nor Piston. See [SQL problems](contests.md#sql-problems).

## Terminal commands

| Command | What it does |
|---|---|
| `run` | Runs the open file |
| `python <file>`, `node <file>`, `go <file>` and so on | Runs a file with that language |
| `ls`, `cd`, `pwd`, `cat` | Look around the workspace |
| `touch`, `mkdir`, `rm`, `mv` | Change files. Needs edit access in a collab room. |
| `echo`, `lang`, `clear`, `help` | Print text, show the active language, clear the screen, list commands |
