# Code execution

[Back to the README](../README.md)

Code runs on, in order of preference:

1. **[Runners](runner.md)**: Go programs you start on your own machines. They connect to the server, sandbox every program, and make the terminal interactive.
2. **Your own Piston**, when `PISTON_URL` is set (an ngrok'd one works too).
3. **The free [Wandbox](https://wandbox.org) API**, with nothing to set up.

A terminal run goes to a runner that has the language. If none does, or they're all busy for 15 seconds, it goes to Piston or Wandbox. Contest judging stays on one backend per contest (see [Which backend judges a contest](runner.md#which-backend-judges-a-contest)).

Wandbox needs nothing set up. Wandbox allows about 10 runs per minute per IP, and every user of the server shares that, so the server paces its own requests:

- Runs people start go ahead of contest judging, except that judging always gets a share of each minute (3 of the 9 runs by default) while submissions are waiting, so a busy room can't stall a contest.
- When too many runs are already waiting, new ones get "The code runner is busy right now" instead of waiting for minutes.
- A run is cancelled when the person closes the page before it starts, and gives its slot back.
- The run time shown is the run itself, not the wait for a slot.

The public emkc.org Piston API is whitelist-only, so it isn't used.

## Running in the browser

In a collab room, **Python and JavaScript run in your own browser tab** by default, not on the server. A run is instant once loaded, works when the code runner is busy, and doesn't use the shared Wandbox allowance.

- Python is [Pyodide](https://pyodide.org) (CPython compiled to WebAssembly). The first Python run downloads it from the jsDelivr CDN, which takes a few seconds; after that it comes from the browser's cache. Packages Pyodide ships, such as `numpy` and `pandas`, load the first time a program imports them.
- JavaScript runs the way `node file.js` does: `console.log`, `require` of files in the same folder, `require('fs').readFileSync(0)` for input, timers, top-level `await` and `process.exit`. Other Node modules aren't available in the browser.
- Output appears while the program runs. A program is stopped after 10 seconds, and output past 1 MB is cut off.
- The code runs in a Web Worker. A worker can't reach the page, its login token or your other tabs.
- If Pyodide can't load (offline, or the CDN is blocked), the run goes to the server instead, with a note in the terminal.
- `runner server` in the terminal sends every run to the server; `runner browser` switches back. The choice is remembered in this browser.

**Exams always run on the server**, because every run there is logged with a snapshot of the code. Other languages always run on the server.

## Typing into a running program

With a runner connected, a server run in the terminal is interactive:

- Output appears as the program prints it.
- The prompt changes to `›`: what you type goes to the program's input when you press Enter.
- **Ctrl+D** ends the input (EOF), and **Ctrl+C** stops the program.
- A run may wait up to 5 minutes for input, with 10 seconds of CPU time.

Without a runner, the program gets no input, as before. Browser runs can't read input either: the terminal suggests `runner server` when a program tries to.

## Programs with several files

Running a Python or JavaScript file includes the files next to it in the same folder, so `import utils`, `require('./utils')` and `open('input.txt')` work, both on the server and in the browser.

- Included: source files of the same language (`.py`; `.js`, `.mjs`, `.cjs`, `.json`) and data files (`.txt`, `.csv`, `.tsv`, `.json`, `.in`, `.dat`). Pending edits are saved first, so the files match what's in the editors.
- Not included: subfolders, other languages, binary files, files over 64 KB, more than 30 files or 256 KB in total, and files named `prog.*` (the runners name the program itself `prog`).
- Only for people who may read the workspace. Other languages run the one file, as before.

## Contest judging in batches

On Wandbox, the judge runs many tests in **one** request instead of one request per test, for Python, C and C++. A small harness sent with the code compiles the program once, then runs each test in its own process with its own input, CPU-time, memory and output limits. It reports each test's output, exit status, CPU time and memory.

- A 10-test problem takes 1 or 2 requests instead of 10, so judging is several times faster and leaves more of the rate limit to everyone else.
- Time limits use CPU time, measured exactly by the harness, instead of the request's wall time.
- Samples and hidden tests go in separate batches, and expected outputs never leave the server: comparing is done here.
- A batch holds as many tests as fit in about 15 seconds of time limits, at most 50, and at most 1 MB of input.
- When the harness can't be used (the output was too large to report, or another language), those tests run one request each, as before.
- **Run samples** in a contest also sends all samples in one request.
- With Piston set, judging runs one request per test, as before. `JUDGE_BATCH=false` turns batches off.
- On [runners](runner.md), every language is judged in batches, up to about 60 seconds of time limits each, with exact CPU time and memory limits.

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

ngrok's free plan allows 20,000 requests a month. Judging on Piston sends one request per test case, so a large contest can use a good part of that.

## Languages

`python`, `javascript` (or `node`), `typescript`, `java`, `c`, `cpp`, `go`, `rust` and `bash`.

SQL contest problems run on SQLite inside the server and use neither Wandbox nor Piston. See [SQL problems](contests.md#sql-problems).

## Terminal commands

| Command | What it does |
|---|---|
| `run` | Runs the open file, with the files next to it |
| `python`, `node`, `go` and so on | Runs the open file with that language. A file name after the command is only shown as the label: open the file you want to run first. |
| `ls`, `cd`, `pwd`, `cat` | Look around the workspace |
| `touch`, `mkdir`, `rm`, `mv` | Change files. Needs edit access in a collab room. |
| `runner`, `runner browser`, `runner server` | Shows or changes where Python and JavaScript run |
| `echo`, `lang`, `clear`, `help` | Print text, show the active language, clear the screen, list commands |
