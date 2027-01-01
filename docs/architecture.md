# Architecture

[Back to the README](../README.md), which has the system, saving, judging and roles diagrams. New to the project? Start with [System design](system-design.md).

- [Workspaces](#workspaces)
- [Editing and saving](#editing-and-saving)
- [Round trips](#round-trips)
- [Project structure](#project-structure)

## Workspaces

Everything people edit belongs to a workspace: a folder on disk, a set of rows in Postgres, and one live document. Its id decides who can open it.

| Kind | Code | Workspace id | Who can open it |
|---|---|---|---|
| Collab room | `CR-xxxxxxxx` | the room code | People who were let in, with their room's role |
| Exam | `EX-XXXXXXXX` | `<code>__<userId>` | That student. Admins can watch. |
| Contest | `CT-XXXXXXXX` | `<code>__<userId>` | That participant. The organizer can watch. |

Students and contest participants get a workspace each, so they can't see one another's code. The `EX-` and `CT-` prefixes are reserved, so a collab room can't alias an exam or contest workspace.

## Editing and saving

Every workspace has **one Yjs document on the server**, named `ws-<workspaceId>`. It holds:

- `files`: one shared text per file path. Only the server adds entries. When a file isn't in the document yet, the client calls `POST /git/open/...` and the server loads it from disk; files that came with the connection are already there. The content reaches every client over the WebSocket, so two people opening the same file can never duplicate it.
- `saved`: a hash of each file's last version the database has, and whether it uses CRLF line endings or a BOM.
- `meta`: announcements. `treeRev` changes when files were added, removed or renamed, and pages then load their file list again (as they do whenever they reconnect: a new server can't announce what happened before they came). `moved` takes everyone to a new server (see "In a deploy").

**In the browser**, the IDE keeps one document WebSocket and one Monaco editor for the whole session. Each open tab gets its own Monaco model bound to that file's shared text, so switching tabs is a model swap that keeps undo history, cursor and scroll position. A tab shows the unsaved dot while the hash of its text differs from the saved hash.

**On the server**, edits are written to disk about a second after they happen (five seconds at most while someone keeps typing), then to Postgres. Saving also happens right away when the last person leaves, on `SIGTERM` or `SIGINT`, and on Ctrl+S (`POST /git/flush/...`). Git commit, status and push, and workspace downloads, save pending edits first.

The document server (`collab/yws.ts`, a trimmed copy of y-websocket's server) sends each edit to everyone in the document except the person who made it, who already has it. Cursors and presence still go to everyone.

**Traffic.** In a room of more than 10, each connection's messages are written together, at most every 25 ms (`BROADCAST_WINDOW_MS`; `0` turns it off). Smaller rooms send at once. The browser sends only its own cursor changes (`collab/presenceEcho.ts`): left alone, y-websocket sends back every one it receives.

**Failures:** if the database is unreachable, the file stays marked unsaved and the save is retried with backoff. If a file was changed outside the editor (a git pull, an upload) since the document last saved it, the disk wins. The server remembers the size and modification time of what it last wrote, so it only reads a file back when something else may have changed it.

**In a deploy** the previous server keeps its people, and keeps saving, for a minute or more after the new one starts. So for its first three minutes a server checks the database for versions it didn't write itself and puts them on its disk.

Requests, however, reach the new server at once, while a page's WebSocket is still with the previous one. When the new server refuses to open a file because the caller isn't connected to it (409), the page sets `meta.moved` in the document and reconnects, and so does every page that receives it (`collab/openCollabFile.ts` in the client). Moving only one person would leave two servers saving the same files. That can still happen when someone reloads or reconnects just then: if both sides type in the same file for longer than `RECONNECT_GRACE_MS`, one side's typing is lost. (Render documents 60 seconds until the previous server is stopped; the one time we measured it, it was 10.)

**After a restart** the disk can also hold a save that nobody was told about. Each autosave records whose edits it contains (`File.stateVector`), so the server can tell that from an outside change: a reconnecting document that has all of those edits wins. If some are missing, it waits up to 20 s (`RECONNECT_GRACE_MS`) for the people who made them, then takes the saved version.

**Old copies.** When everyone has left, the server forgets the document. If someone returns later with their old copy, after the file was loaded afresh for others, theirs replaces it only if it is the current text plus their own unsaved typing; otherwise the current one is kept. If nobody has typed in the current one, and theirs has typing on top of some other version, the server asks the database: their typing goes in if their copy contains everything that was saved. One limit: if several people come back from the same old document after the file was loaded afresh, only the first one's unsaved typing is kept. An untouched old copy is never written over a file that was deleted, or replaced by one the editor can't open.

**Shutdown:** on `SIGTERM` every document connection is paused and new ones are refused (code 1012), so a backlog of typing and cursors can't hold up the saves. Clients keep what they type and send it to the next instance when they reconnect. Then everything is saved: open documents, documents whose last person just left, and every queued database write.

**Line endings:** the shared text always uses `\n`. The server remembers each file's line ending and BOM and restores them when writing, so Windows and Unix files keep their format.

**Durability:** the disk under `DATA_DIR` is the working copy. Every change is also written to the `File` table, and files missing from disk are restored from there on first use. `.git`, `node_modules`, virtual environments and similar folders are not stored in Postgres.

**Locking:** all disk work for a workspace (saves, file loads, file operations, git commands) runs one at a time through a per-workspace lock. A page reload can't load a file while the previous connection's final save is still being written. Database writes go through a separate per-workspace queue: an autosave releases the lock before writing to Postgres, so a slow or waking database doesn't hold up everyone's file operations, and writes still land in the order they happened (a save in flight can't bring back a file deleted after it). Anyone waiting more than 60 seconds for the lock gets a "busy, try again" error instead of waiting forever.

**Limits:** files over 2 MB can't be opened in the editor, a workspace's live document holds at most 12 million characters of open files, and the server keeps at most 300 documents in memory at once (`MAX_LIVE_DOCS`); beyond that, new connections are asked to retry shortly.

**Read-only people:** the server drops document updates from anyone who may not edit, and checks on every message, so a role change takes effect on the open connection.

**Refused connections:** a WebSocket the server won't allow is accepted and immediately closed with 4000 plus the HTTP status (4401 not signed in, 4403 not allowed, 4404 not found). Browsers can't see the status of a refused upgrade, so clients used to retry forever; with a close code they stop.

## Round trips

The server answers in milliseconds, but each trip between the browser and the server costs the distance between them. What matters is how many trips have to wait for one another. [System design](system-design.md) explains this from the start, with the measured numbers. What the project does about it, in short:

- Calls that need no CORS preflight, so no permission trip comes first ([API](api.md#how-the-web-client-sends-its-calls)).
- One call to enter a room, exam workspace or contest. It returns everything the page needs: the file tree, the session and the beginning of the file that was open, and for contests the problems and submissions. A WebSocket takes about three trips more than a request to connect, so nothing a person waits to *see* should come over one first.
- Independent database queries run side by side.
- The document and the files likely to be shown come with the WebSocket connection of a page that is opening a workspace: small files (up to 128 KB in total and 50 files) and the saved tabs. Not in the first three minutes after the server starts, because people who were in a room are still coming back with what they typed.
- `startPage.ts` makes a page's first calls while its code is still loading, and opens the document's connection too. The pages people come from (the room list, contests, taking an exam) download the editor in the background.
- A file change answers with the new file tree, so the explorer doesn't ask again.
- A contest verdict is pushed with its details, instead of the page asking for it.
- While Monaco loads, the beginning of the file is shown as text (`components/CodePreview.tsx`). The editor is created underneath it, during the wait for the document.

Before adding a request to a page, check whether an existing answer can carry the data.

## Project structure

```
packages/
├── client/                         React + Vite
│   └── src/
│       ├── App.tsx                 Routes
│       ├── api.ts                  REST calls
│       ├── roomApi.ts              Collab room access calls
│       ├── contestApi.ts           Contest calls and display helpers
│       ├── config.ts               API and WebSocket URLs
│       ├── startPage.ts            First calls, made while the page's code loads
│       ├── monacoSetup.ts          Bundled Monaco, workers and editor themes
│       ├── pages/
│       │   ├── Hub.tsx             Home (/)
│       │   ├── Login.tsx           Sign in and register (/login)
│       │   ├── Room.tsx            Create or join a room (/collab)
│       │   ├── CollabAdmin.tsx     Room presence view (/collab-admin/:roomId)
│       │   ├── ImportProject.tsx   Import from GitHub (/import)
│       │   ├── ExamEntry.tsx       Student exam entry (/take-exam)
│       │   ├── AdminDashboard.tsx  Proctor dashboard (/admin)
│       │   ├── AdminMonitor.tsx    Live exam monitor (/exam/:id/monitor)
│       │   ├── ContestsHome.tsx    Join or create contests (/contests)
│       │   ├── ContestManage.tsx   Organizer settings (/contests/:id/manage)
│       │   ├── ContestMonitor.tsx  Organizer live view (/contests/:id/monitor)
│       │   └── ContestArena.tsx    Participant lobby and editor (/c/:code)
│       ├── collab/
│       │   ├── useCollabWorkspace.ts  One Yjs document and WebSocket per session
│       │   ├── useRoomAccess.ts       Room role, join requests, control channel
│       │   ├── monacoBinding.ts       Yjs text <-> Monaco model (fork of y-monaco)
│       │   └── hash.ts                Content hash shared with the server
│       ├── components/
│       │   ├── IDELayout.tsx       IDE shell (/room/:roomId and /e/:roomId)
│       │   ├── Editor.tsx          One Monaco instance, one model per tab
│       │   ├── CodePreview.tsx     The file's start as text while Monaco loads
│       │   ├── Terminal.tsx        Terminal and code execution
│       │   ├── SearchPanel.tsx     Search across the workspace's files
│       │   ├── FileExplorer.tsx    File tree
│       │   ├── GitPanel.tsx        Source control
│       │   ├── RoomGate.tsx        "Waiting to be let in" screen
│       │   ├── RoomMembers.tsx     People, roles and requests
│       │   ├── CommentsPanel.tsx   Room comment thread
│       │   ├── LiveCodePreview.tsx Read-only live view for monitors
│       │   ├── ProctoringOverlay.tsx
│       │   ├── RouteA11y.tsx       Page titles and focus on navigation
│       │   ├── contest/            Leaderboard, verdicts, markdown, SQL tables
│       │   └── ui/                 Buttons, fields, dialogs and other primitives
│       ├── contexts/               Theme, toasts, confirm dialogs
│       ├── run/                    Browser runs (Pyodide, Web Worker) and the server run socket
│       └── hooks/useProctoring.ts  Fullscreen, tab-switch and clipboard rules
├── server/                         Express API + WebSocket server
│   ├── src/
│   │   ├── index.ts                Entry, routes, shutdown
│   │   ├── socket/index.ts         WebSocket modes and who may connect
│   │   ├── middleware/             Auth, rate limits, request log, plain-text calls (plainRequests.ts)
│   │   ├── routes/                 auth, git, execution, sessions, exam, contests, collab
│   │   ├── events/                 Events WebSocket: topics, access, "this changed" notifications
│   │   ├── collab/
│   │   │   ├── yws.ts              Document WebSocket server (trimmed y-websocket)
│   │   │   ├── persistence.ts      Live documents, autosave, shutdown flush
│   │   │   ├── rooms.ts            Room roles, requests, presence, comments
│   │   │   ├── lock.ts             Per-workspace lock and database write queue
│   │   │   ├── text.ts             Line endings, BOM and content hash
│   │   │   └── workspace.ts        Workspace access checks
│   │   └── services/
│   │       ├── GitService.ts       Files on disk and isomorphic-git
│   │       ├── WorkspaceStore.ts   Durable copy of files in Postgres
│   │       ├── executionService.ts Runners, Piston and Wandbox, rate gate, batch judging
│   │       ├── execution/          Runner hub, the terminal's run socket, Wandbox batch harness, multi-file runs
│   │       ├── search.ts           Workspace search
│   │       ├── sessionService.ts   IDE sessions
│   │       ├── enterWorkspace.ts   Tree, session and first file for entering a workspace
│   │       ├── extensionRegistry.ts
│   │       └── contest/            Judge, verdicts, leaderboard, SQL runner, test upload
│   └── prisma/schema.prisma
├── runner/                         Go runner agent (docs/runner.md)
│   ├── cmd/runner/                 Entry point, settings, `runner token`
│   └── internal/
│       ├── agent/                  Connection to the server, jobs, streaming
│       ├── sandbox/                Namespaces, job users, cgroups, limits
│       └── lang/                   Languages: compile and run commands
└── shared/                         Shared package
```
