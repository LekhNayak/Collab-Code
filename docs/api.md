# API

[Back to the README](../README.md)

Except for `/auth/register`, `/auth/login`, `/auth/guest`, `/healthz` and `/internal/metrics` (which has its own token, see [Deployment](deployment.md#measuring)), every request needs `Authorization: Bearer <jwt>`. Requests are rate limited, to 200 per minute per user overall and lower on expensive routes.

- [How the web client sends its calls](#how-the-web-client-sends-its-calls)
- [Auth](#auth)
- [Files and Git](#files-and-git)
- [Collab rooms](#collab-rooms)
- [Exams](#exams)
- [Contests](#contests)
- [Sessions and extensions](#sessions-and-extensions)
- [Code execution](#code-execution)
- [WebSocket](#websocket)

## How the web client sends its calls

A cross-origin call with an `Authorization` header makes the browser ask the server for permission first (a CORS preflight), which is one more round trip. So the web client sends most of its calls as a plain-text POST: the first line is `<method> <token>`, the JSON body follows it, and the URL is the same. The server turns it back into the ordinary call (`middleware/plainRequests.ts`), so routes don't know the difference. Ordinary calls with headers work as before. Uploads and bodies over 64 KB use headers, and so do signing in and registering: the plain form is accepted only where a signed-in user is needed anyway.

```http
POST /git/file/<workspaceId>/main.py
Content-Type: text/plain

PUT <jwt>
{"content":"print('hello')"}
```

## Auth

| Endpoint | Description |
|---|---|
| `POST /auth/register` | Register with username, email and password. Returns a JWT with the role. |
| `POST /auth/login` | Log in with email and password. Returns a JWT with the role. |
| `POST /auth/guest` | Issues a guest token. The web client doesn't use it. |
| `PUT /auth/github-credentials` | Saves the GitHub username and token used for push and pull. |

## Files and Git

| Endpoint | Description |
|---|---|
| `POST /git/init` | Prepares a workspace, and adds a starter file to a brand-new one. |
| `POST /git/enter/:workspaceId` | Opens a workspace in one call: its file `tree`, its saved `session` (created if there is none), and `preview`, the `path` and beginning (100 lines, 20,000 characters at most) of the active tab, unsaved typing included. `preview` is missing if no text file is open. A brand-new workspace gets `main.py`, if the caller may write. Read-only members may call it. |
| `GET /git/tree/:workspaceId` | File tree. |
| `POST /git/open/:workspaceId/*` | Loads a file into the live document. The content arrives over the WebSocket. Returns 409 if the document isn't open on this server or, in the first minutes after a deploy, if the caller isn't connected to it: connect again, then repeat the call. |
| `POST /git/flush/:workspaceId` | Saves pending editor changes now (Ctrl+S). |
| `GET /git/search/:workspaceId?q=…` | Searches the workspace's files. `regex=1` for a regular expression, `case=1` to match case. Returns files with the line, column and a preview of each match. At most 500 results; skips `.git`, `node_modules`, binary files and files over 2 MB. 400 for an invalid regular expression. |
| `GET /git/file/:workspaceId/*` | Reads a file, with live editor content if it's open. |
| `PUT /git/file/:workspaceId/*` | Overwrites a file. Open editors update. |
| `POST /git/file/:workspaceId/*` | Creates a file or folder. With `open: true`, a created file is also loaded into the live document. The answer has the new `tree`. |
| `PATCH /git/file/:workspaceId` | Renames or moves a file or folder. The answer has the new `tree`. |
| `DELETE /git/file/:workspaceId/*` | Deletes a file or folder. The answer has the new `tree`. |
| `POST /git/upload/:workspaceId` | Uploads a folder or ZIP. The answer has the new `tree`. |
| `GET /git/download/:workspaceId` | Downloads the workspace. |
| `POST /git/clone` | Clones a GitHub repository into an empty workspace. Returns 409 if it already has files. |
| `POST /git/repo/init/:workspaceId` | Turns the workspace into a Git repository. |
| `GET /git/status/…`, `log/…`, `branches/…`, `remotes/…` | Repository state. |
| `POST /git/add/…`, `unstage/…`, `commit/…`, `checkout/…`, `branch/…`, `remote/…` | Local Git operations. |
| `POST /git/push/…`, `pull/…` | Sync with GitHub, using the saved token. |

## Collab rooms

| Endpoint | Description |
|---|---|
| `POST /collab/rooms` | Creates a room with the role newcomers get. With `sessionName`, also creates an IDE session and returns it. |
| `POST /collab/rooms/:roomId/join` | Enters a room, or asks to. Those who are in also get `workspace` (what `/git/enter` answers), so the page needn't call it. |
| `GET /collab/rooms/:roomId` | Your standing in the room, and its members. |
| `PATCH /collab/rooms/:roomId` | Sets the newcomers' role (owner). |
| `POST /collab/rooms/:roomId/members/:userId/role` | Changes a member's role. |
| `POST /collab/rooms/:roomId/members/:userId/kick` | Removes a member. |
| `POST /collab/rooms/:roomId/requests/:userId/approve` or `reject` | Answers a join request. |
| `POST /collab/rooms/:roomId/requests/approve-all` | Lets everyone waiting in. |
| `GET`, `POST /collab/rooms/:roomId/comments` | Reads or posts comments. |
| `DELETE /collab/rooms/:roomId/comments/:commentId` | Deletes a comment (managers). |

## Exams

| Endpoint | Who | Description |
|---|---|---|
| `POST /exam/create` | Admin | Creates an exam and its room code. |
| `GET /exam` | Admin | Exams you own. |
| `DELETE /exam/:id` | Admin | Deletes an exam. |
| `GET /exam/:id/sessions`, `GET /exam/:id/logs` | Admin | Student sessions, and the event log. Log entries carry the first 200 characters of a code snapshot and compact run details (status, exit code, time, the start of the output). |
| `POST /exam/:id/block`, `unblock`, `remove-student` | Admin | Moderates a student. Unblocking resets their count. |
| `GET /exam/resolve/:roomCode` | Anyone signed in | Exam details from a code. |
| `POST /exam/:id/join` | Student | Creates a session and logs the join. |
| `POST /exam/:id/execute` | Student | Runs code and logs it. Takes `workspaceId` and `path` like `/execute/run/direct`. |
| `POST /exam/:id/tab-switch` | Student | Logs a tab switch. The third blocks automatically. |
| `POST /exam/:id/fullscreen-exit`, `alert` | Student | Logs a fullscreen exit or a paste alert. |
| `POST /exam/:id/submit` | Student | Submits the exam. |

## Contests

| Endpoint | Description |
|---|---|
| `POST /contests`, `GET /contests/mine` | Creates a contest, or lists the ones you organize and joined. |
| `GET /contests/resolve/:code` | Lobby info: phase, times, your status and the server's clock. |
| `POST /contests/enter` | Body `{ code }`. The lobby info of `resolve`, plus the problems, the judge and your submissions for whoever may see the problems. |
| `GET /contests/:id/admin`, `PATCH /contests/:id`, `POST /contests/:id/start`, `unschedule`, `end`, `DELETE /contests/:id` | Organizer: settings and schedule. |
| `/contests/:id/problems…`, `/contests/:id/problems/:pid/tests…` | Organizer: problems, test cases, bulk upload, rejudge. |
| `POST /contests/:id/join`, `GET /contests/:id/problems` | Join, and read problems with their samples once started. |
| `POST /contests/:id/open` | Opens your file for a problem and language. |
| `POST /contests/:id/run`, `POST /contests/:id/submit` | Run on samples or custom input, or submit for judging. `submit` answers with the submission's summary (status, verdict, tests passed, score). |
| `GET /contests/:id/submissions`, `/submissions/:sid` | Your submissions, with a verdict per test. |
| `GET /contests/:id/leaderboard` | Standings. |
| `GET /contests/:id/monitor`, `POST /contests/:id/participants/:uid/block`, `unblock`, `remove` | Organizer live view and moderation. |
| `GET /contests/:id/judge-info`, `PUT /contests/:id/judge-backend` | Organizer: what judges the contest (connected runners, limits), and changing it to `runner`, `piston` or `wandbox`. |

## Sessions and extensions

| Endpoint | Description |
|---|---|
| `GET`, `PUT /sessions/:id` | Open tabs, active tab and settings of an IDE session. |
| `POST /sessions`, `GET /sessions`, `DELETE /sessions/:id` | Creates, lists or deletes sessions. `GET /sessions` takes `?owner=` and `?roomId=` filters. |
| `GET /sessions/extensions` | Available extensions. |
| `POST /sessions/extensions/custom`, `DELETE /sessions/extensions/custom/:id` | Adds or deletes a custom extension. |
| `POST /sessions/:id/extensions`, `DELETE /sessions/:id/extensions/:extensionId` | Installs or removes one in a session. |

## Code execution

| Endpoint | Description |
|---|---|
| `POST /execute/run/direct` | Runs code and returns the result. With `workspaceId` and `path`, Python and JavaScript runs include [the files next to it](code-execution.md#programs-with-several-files). |
| `GET /execute/companions?workspaceId&path&language` | The files a run of that file would include, for runs in the browser. |
| `POST /execute/run`, `GET /execute/result/:jobId` | Runs code as a job, then fetches its result. |

The terminal's interactive runs use the run socket (see below); `GET /internal/metrics` lists connected runners.

## WebSocket

Connect to `ws://localhost:3001/<code>?token=<jwt>`. Each document connection joins the Yjs document `ws-<workspaceId>`. See [Editing and saving](architecture.md#editing-and-saving).

| Mode | Path or parameters | Description |
|---|---|---|
| Collab | `/<CR-code>` | The room's document. Read-only for people who can't edit. |
| Collab control | `/<CR-code>?mode=collab-control` | Presence, join requests, roles and comments as JSON messages. The comment thread is sent once the person is in. |
| Exam | `/<EX-code>` | The student's own document. Read-only while they're blocked; closed (code 4003) when they're removed. |
| Exam monitor | `/?mode=admin-monitor&examId=&studentId=` | Read-only view of a student's document (admin). |
| Contest | `/<CT-code>` | The participant's own document. Becomes read-only when they're blocked or the contest ends, and closes (4003) when they're removed. |
| Contest monitor | `/?mode=contest-monitor&contestId=&participantId=` | Read-only view of a participant's document (organizer). |
| Events | `/_/events?mode=events` | "This changed" notifications, so pages reload instead of polling. See below. |
| Run | `/_/run?mode=run` | The terminal's runs: `{t:'start', code, language, workspaceId?, path?}`, then `stdin`, `eof` and `kill`. The server sends `started` (backend, interactive), `out` as the program prints, and `exit`. Interactive only on a runner. |
| Runners | `/_/runners` | Runner agents, with `Authorization: Bearer <runner token>` instead of a user token. See [Runners](runner.md#protocol). |

The collab, exam and contest document connections take `open=1` when the page is opening the workspace, not reconnecting: the document, the workspace's small files and its saved tabs are then sent right away. Monitors ignore the flag. See [Round trips](architecture.md#round-trips).

### Events

One connection per browser tab. The client subscribes to topics; the server checks access once, when subscribing, and then sends a message whenever something on that topic changes. Messages only say *what* changed: the page reloads that part with the REST call it already uses, and also reloads once after every reconnect so nothing missed while offline is lost.

```
→ {"op":"sub","topic":"contest:<id>","ref":1}      ← {"op":"ok","ref":1,"topic":"contest:<id>"}
→ {"op":"unsub","topic":"contest:<id>"}            ← {"op":"err","ref":1,"topic":...,"code":403,"error":"..."}
→ {"op":"ping"}                                    ← {"op":"pong"}
                                                   ← {"op":"msg","topic":...,"data":{...}}
                                                   ← {"op":"hb"}  (every 25 s)
```

| Topic | Who may subscribe | Messages (`data`) |
|---|---|---|
| `user` | Anyone (their own) | `{type:"submission", contestId, id, status, submission?}` when their submission is claimed, makes progress or finishes. `submission` is the finished submission, as `GET /contests/:id/submissions/:sid` answers it, and comes with the status `DONE` or `ERROR`; `{type:"contest-status", contestId, status}` when blocked, unblocked or removed; `{type:"exam-status", examId, blocked, removed, reason}` |
| `contest:<id>` | The organizer and participants | `{type:"contest"}` on start, end, rescheduling or settings changes; `{type:"leaderboard"}` when standings change (at most every 3 s) |
| `contest-admin:<id>` | The organizer | `{type:"changed", what:[...]}`, `what` naming submissions, participants, events, leaderboard or contest (at most every second) |
| `exam:<id>` | Admins | `{type:"changed"}` on any join, run, alert, tab switch, block or removal (at most every second) |

While a topic isn't confirmed (connecting, or a server without events), pages fall back to polling as before.
