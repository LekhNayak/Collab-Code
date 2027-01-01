# Testing

[Back to the README](../README.md)

- [Automated tests](#automated-tests)
- [Checking the UI by hand](#checking-the-ui-by-hand)
- [Measuring performance](#measuring-performance)

## Automated tests

The server has a test suite (Vitest and Supertest) that runs against a real Postgres database. Before the run it rebuilds that database from the migrations, so **use a database you don't mind wiping**. The suite refuses any host other than `localhost`, `127.0.0.1` or `postgres`.

```bash
docker compose up -d --wait postgres
docker compose exec postgres createdb -U colab colab_test

cd packages/server
TEST_DATABASE_URL=postgresql://colab:colab@localhost:5432/colab_test npm test
```

On Windows PowerShell, set the variable first: `$env:TEST_DATABASE_URL = "postgresql://colab:colab@localhost:5432/colab_test"`.

GitHub Actions runs the same suite, the server type-check and the client build on every push and pull request ([`ci.yml`](../.github/workflows/ci.yml)).

What it covers:

| File | What it checks |
|---|---|
| `judge.test.ts` | Claiming the oldest submission atomically and never twice, scoring, stopping when a claim is lost, requeueing on shutdown and after a crash, **no database queries while idle**, and judging in batches (one call for many tests, a compile error failing the whole batch), and the finished submission sent to its submitter |
| `execution.test.ts` | The Wandbox rate gate (judging's guaranteed share, cancellation, the waiting limit), input limits, a Piston reached through an ngrok-style tunnel and the extra files sent to it, and the batch harness: reading its output, turning each test into a verdict (TLE by CPU time, OLE, MLE, crashes), batch sizes |
| `http.test.ts` | `/healthz` without database access, metrics access, auth messages, body limits, exact tab-switch counting under concurrent requests (exams and contests), exam log previews, session filtering |
| `ws.test.ts` | Who may open which WebSocket, blocks, removals and the end of a contest reaching editors that are already open, and monitors not being able to load files the person hasn't opened |
| `collab.test.ts` | The document server and autosave: edits not echoed to their author, read-only edits dropped, saving to disk and Postgres, the disk winning over stale content, a slow database not blocking the workspace or reverting newer edits, deletes not undone by a save in flight, and the last edits saved on shutdown; files and open tabs sent with the connection, old copies and offline typing returning after that, and the roles of a room set up while someone is connected |
| `deploy.test.ts` | The minute after a deploy, with two servers at once and the page's own code: a file created or opened on the new server while the connection is still with the previous one, the whole room moving together with its unsaved typing, someone who is on the new server already, read-only members, file lists loaded again on reaching the new server, and other refusals leaving the connection alone |
| `events.test.ts` | Who may subscribe to which events topic, and real actions (a block, a contest ending, an exam join) reaching the right subscribers |
| `rooms.test.ts` | Creating a room, also when two people take the same id at once, and the room access cache: repeated checks answered from memory, and every role change seen immediately |
| `runners.test.ts` | Runner agents (a fake one in the test): token checks, runs going to the least busy runner, languages no runner has, contests pinned to a runner, submissions waiting while it's offline and going back to the queue when it drops, a Wandbox contest staying on Wandbox, and the terminal's run socket (streamed output, typing, stopping) |
| `sql.test.ts` | SQL problems' time limits: a query timed by its CPU use, runaway queries stopped (two at once) and the pool working again afterwards |
| `workspace.test.ts` | Restoring a wiped workspace in size-limited batches, search (case, regular expressions, skipped folders and binary files), which files a multi-file run includes and who gets them, streamed downloads, refusing zip bombs |
| `plain.test.ts` | Calls sent as plain text: they become the calls they stand for, malformed or oversized ones are refused, they can't be used to sign in or register, and they need no permission from the browser |
| `enter.test.ts` | Joining a room answers with the workspace, the session and the beginning of the open file as it is at that moment (and nothing for people who aren't in), file changes answer with the new tree and can open the file, and comments reach the control socket once a person is in |
| `contest-enter.test.ts` | `POST /contests/enter`: participants get the problems with samples only, problems and submissions are held back from whoever may not see them, and submitting answers with the summary and allows one submission in flight |

## Checking the UI by hand

Click through this list after a change that touches the client, or before a release. Use two browsers (or a normal and a private window) for the multi-user steps.

**Start-up**
- [ ] With the API stopped or asleep, open the app: the "Starting the server" notice appears after a few seconds and goes away once the API answers.
- [ ] Log in, register, and continue as a guest.

**Collab room**
- [ ] Create a room, choosing the role newcomers get. The file tree and panels appear before the editor finishes loading.
- [ ] Open, edit, rename and delete files. The tree updates once per change, and the unsaved dot appears while typing and clears after the autosave or Ctrl+S.
- [ ] Shortcuts: Ctrl+S says "Saved", also with Caps Lock on. Ctrl+` opens the terminal with the cursor in it, and closes it with the cursor back in the editor; its output is still there the next time. Ctrl+M changes what the Tab key does, and the note in the editor's corner says so.
- [ ] A second person asks to join; approve them; both see each other's named cursors moving.
- [ ] Change their role to read-only and back: their edits stop and then work again without a reload.
- [ ] Remove them: their editor stops reconnecting and they see that they were removed.
- [ ] Post and delete comments.
- [ ] Run code in the terminal; run Python with input.
- [ ] Run a Python file: the first run says it's loading Python, then output appears with "in browser" in the last line. Run it again: it's instant. A `while True: pass` stops after 10 s.
- [ ] Put `utils.py` next to `main.py` and `import utils` from it: the run works, in the browser and after `runner server`. Same for JavaScript with `require('./utils')`.
- [ ] Search (the magnifier in the activity bar): results appear as you type; Match case and Regex change them; choosing a result opens the file at that line.
- [ ] Git panel: status, commit. Upload a zip and a folder; download the workspace and a folder.
- [ ] Reload a room: the code shows before the editor is ready, in the same place the editor then takes.
- [ ] Open a room by its link in a private window: first the waiting screen; after approval the files appear without a reload.
- [ ] Open a file that wasn't open before: it appears at once.
- [ ] Create a file: it opens, and the tree shows it.

**Runners** (with a runner connected: [Runners](runner.md))
- [ ] Run a Python file that calls `input()` after `runner server`: the prompt changes to `›`, typing a line reaches the program, Ctrl+D ends the input and Ctrl+C stops it. The last line says `on <runner name>`.
- [ ] Run an endless loop on the server: it stops after about 10 seconds with "CPU time limit exceeded".
- [ ] On a contest's page as the organizer, **Judged on** shows the runners; submit a solution and it's judged on them. Stop the runner and submit again: the submission waits, and is judged once the runner is back.

**Exam**
- [ ] Create an exam as an admin; join as a student; the student's editor works.
- [ ] Switch tabs three times: the student is blocked, and their editor stops accepting changes.
- [ ] In the monitor, see the student's code live and the log (paste alerts show the start of the pasted text; runs show exit code and time).
- [ ] Unblock the student (they reload and can edit again), then remove them.

**Contest**
- [ ] Create a contest with a problem and tests, start it, join as a participant.
- [ ] Run the samples, then submit: the verdict arrives and the leaderboard updates.
- [ ] Submit a Python or C++ solution to a problem with several tests: it's judged in about the time of one or two runs. A solution with an infinite loop gets `TLE`, and one that prints a wrong answer on one test gets `WA` on that test only.
- [ ] As the organizer, block a participant (their editor turns read-only), unblock, and end the contest (every editor turns read-only).
- [ ] An SQL problem judges correctly.
- [ ] Submit in a contest: the verdict appears without a reload.
- [ ] Open the contest page: the problem shows before the editor is ready.

**Live updates** (two windows side by side)
- [ ] Contest: a submission's verdict appears without waiting, and its progress moves test by test; while it's queued, its place in line updates.
- [ ] Contest: with the leaderboard drawer open in one window, a submission in the other changes the standings within a few seconds.
- [ ] Contest: the organizer's monitor shows new submissions, joins and tab switches within about a second, without clicking anything.
- [ ] Contest: blocking a participant from the monitor shows them the "blocked" page right away; ending the contest switches every participant to the ended view.
- [ ] Exam: the admin monitor shows a student joining, running code and switching tabs within about a second.
- [ ] Exam: blocking a student from the monitor shows them the block screen right away; unblocking reloads their page back into the exam.
- [ ] In the browser's network panel, the contest page no longer requests its submission every second, and the monitors don't refresh every few seconds (WS tab: one `/_/events` connection carrying small messages).

**Monitors in the background**
- [ ] Leave the collab admin page in a background tab: it stops refreshing, and refreshes as soon as you return to it.

## Measuring performance

`GET /internal/metrics` (see [Deployment](deployment.md#measuring)) shows what to compare before and after a change: database queries in the last minute (0 when nobody is using the app), memory, event-loop delay and open WebSockets by kind.

For numbers under load there is a load test (`npm run load` in `packages/server`): simulated editors using the app's own client, latency markers, integrity checks, a server restart test and a contest scenario. How it works is in [`packages/server/test/load/README.md`](../packages/server/test/load/README.md), and what it measured is in [Load test](load-test.md).
