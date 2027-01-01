# System design

[Back to the README](../README.md)

This is not a list of features. It opens the system up and shows how the parts work inside: the real code, the real bytes on the wire, the algorithms, and the bugs that forced each design. If you built or use this project and want to be able to *explain* it, this page is for you.

- **Every number was measured**, and says how: **live** (the real site, from India, 31 December 2026), **simulated** (the real app on one laptop, with the live site's delays added), or **local** (one machine, so only our own code).
- **Every experiment was run** before it was written down. The boxes called *See it yourself* let you repeat them.
- Code is shortened where a line would only distract. Each piece links to the real file.

**If you have ten minutes**, read [1](#1-the-map), [4](#4-opening-a-room-millisecond-by-millisecond) and [7](#7-eleven-bugs-that-shaped-the-design). The bugs teach the most.

## Contents

| | | |
|---|---|---|
| **How it works inside** | 1 | [The map](#1-the-map) |
| | 2 | [The network: from your click to our server](#2-the-network-from-your-click-to-our-server) |
| | 3 | [Inside the server: one request's way through](#3-inside-the-server-one-requests-way-through) |
| | 4 | [Opening a room, millisecond by millisecond](#4-opening-a-room-millisecond-by-millisecond) |
| | 5 | [Yjs from the inside](#5-yjs-from-the-inside) |
| | 6 | [Saving: the algorithm](#6-saving-the-algorithm) |
| | 7 | [Eleven bugs that shaped the design](#7-eleven-bugs-that-shaped-the-design) |
| | 8 | [Postgres: queue, referee and scoreboard](#8-postgres-queue-referee-and-scoreboard) |
| | 9 | [Running strangers' programs](#9-running-strangers-programs) |
| | 10 | [Live updates](#10-live-updates) |
| | 11 | [Inside the browser](#11-inside-the-browser) |
| | 12 | [Security from the inside](#12-security-from-the-inside) |
| **The record** | 13 | [Every improvement, before and now](#13-every-improvement-before-and-now) |
| | 14 | [The numbers](#14-the-numbers) |
| | 15 | [Decisions: chosen and rejected](#15-decisions-chosen-and-rejected) |
| | 16 | [When things go wrong](#16-when-things-go-wrong) |
| | 17 | [What is still slow, and what comes next](#17-what-is-still-slow-and-what-comes-next) |
| | 18 | [Reference: what each call costs](#18-reference-what-each-call-costs) |
| | 19 | [Glossary](#19-glossary) |

---

## 1. The map

### 1.1 The one idea

Our server answers most requests in a few milliseconds. The trip to it and back takes about **260 ms** (live), because it's on another continent. So what you wait for is almost never "the server is computing". It is:

> **How many trips have to happen one after another before something useful is on the screen?**

Keep that sentence in mind. It explains why a call carries a login token in its *body*, why a file arrives before anyone asked for it, why we draw your code as plain text first, and why creating a room is one odd-looking SQL statement.

### 1.2 The pieces

```mermaid
flowchart LR
    subgraph b["Your browser"]
        ui["React app"]
        mon["Monaco editor"]
        ydoc["Yjs document<br/>(your copy)"]
        wk["Web Worker<br/>runs Python and JavaScript"]
        ui --- mon --- ydoc
        ui --- wk
    end

    vercel["Vercel<br/>serves the app's files"]

    subgraph r["One Node.js process (Render)"]
        rest["REST API"]
        ws["WebSockets"]
        live["Live Yjs documents<br/>(in memory)"]
        judge["Contest judge"]
        sql["SQLite workers"]
        rest --- live
        ws --- live
        judge --- sql
    end

    disk[("Disk<br/>working copy")]
    pg[("Postgres on Neon<br/>the permanent copy")]
    run["Runners, Piston or Wandbox<br/>run people's programs"]
    gh["GitHub"]

    vercel -->|"HTML, JS, CSS"| ui
    ui -->|"requests"| rest
    ydoc <-->|"edits, cursors"| ws
    live --> disk --> pg
    rest --> pg
    judge <-->|"queue"| pg
    judge --> run
    rest --> run
    rest <-->|"clone, push, pull"| gh
```

Two things on this map surprise people:

- **The live documents are in the memory of the one server process.** When you type, no database, no cache server and no message broker is involved. That's why it's fast, and also why we can't simply start a second server ([17](#17-what-is-still-slow-and-what-comes-next)).
- **The disk is disposable.** Render wipes it at every restart. Postgres holds the truth, and the disk is a cache that can be rebuilt.

### 1.3 The limits that shaped everything

| Limit | What it forced |
|---|---|
| A tenth of a CPU, 512 MB of memory | We count milliseconds *per keystroke* and cap everything that can grow |
| The disk is wiped at every restart | Files live in Postgres too, and the server must decide whose copy is newer after a restart ([6.5](#65-who-is-newer)) |
| The server sleeps after 15 quiet minutes | The first visitor waits: 12.4 s (live), up to a minute |
| The database sleeps after 5 idle minutes and its hours are counted | An idle server makes **zero** queries ([7.9](#79-the-question-that-kept-the-database-awake)) |
| Wandbox runs about 10 programs a minute, for all our users together | Many tests in one request ([9.1](#91-how-one-program-runs-another)), and a fair queue ([9.7](#97-ten-runs-a-minute-shared-fairly)) |

### 1.4 The tech stack, and why

| Part | What we use | Why this one | What else was possible |
|---|---|---|---|
| Language | **TypeScript** on both sides | The compiler finds a renamed field before a user does. And both sides can compute the same things: a text's fingerprint must come out identical in the browser and on the server | JavaScript: more surprises while it runs |
| Interface | **React 19** | `lazy` and `Suspense` let the editor arrive later than the page | Svelte or Solid: smaller, fewer ready-made parts |
| Build | **Vite 8** | Splits the app into files and lets our own plugin write the editor's file names into the page ([11.2](#112-downloading-isnt-running)) | Next.js: renders pages on a server, which an editor behind a login doesn't need |
| Editor | **Monaco 0.55** | It *is* VS Code's editor, so people know every shortcut | CodeMirror 6: a fraction of the size. Monaco's size is the reason for half of chapter [11](#11-inside-the-browser) |
| Shared editing | **Yjs 13** | Small messages, works offline, and is written in JavaScript, so the *server* can hold a real document too | Automerge (similar), or operational transformation as in Google Docs ([5.1](#51-the-problem-in-one-example)) |
| Live connection | **WebSockets** (`ws`) | Both sides can speak at any time | Server-sent events: one direction only. WebRTC: browser to browser, and then nobody checks rights or saves |
| Server | **Node.js 24, Express 4** | Runs Yjs directly, and is good at holding many connections that are mostly quiet | Go or Rust: faster per CPU, but we'd need a second implementation of the document |
| Database | **PostgreSQL** (Neon) | Row locks with `SKIP LOCKED` give us a queue for free ([8.1](#81-a-queue-in-one-statement)) | MongoDB: no such locks. SQLite: not over a network |
| Database access | **Prisma 5** | Typed queries and migrations | Prisma 7: built, measured, [rejected](#153-measured-then-rejected) |
| Sign-in | **JWT**, bcrypt | Knowing who you are costs no database trip ([3.2](#32-a-login-token-taken-apart)) | Sessions in the database: 50 ms more on every request |
| Git | **isomorphic-git** | Git written in JavaScript. No `git` program on the server, and no shell commands built from user input | The `git` command: one forgotten quote away from running a stranger's command |
| SQL problems | **SQLite** as WebAssembly | A fresh database in memory for every test, in milliseconds | A MySQL per test: slow and heavy |
| Python | **Pyodide** | The real Python, in your browser | Sending every run to a server |
| Runner | **Go**, about 1,600 lines | One small program with direct access to Linux's isolation ([9.4](#94-building-a-sandbox-step-by-step)) | A Docker container per run: seconds to start |
| Hosting | **Vercel, Render, Neon** | Free, and each is good at one thing | One paid server for everything |

---

## 2. The network: from your click to our server

### 2.1 Why 260 ms

Light in a glass fibre covers about 200,000 km per second. India to Oregon, where our server probably is (we never chose a region, and that's Render's default), is about 12,500 km. There and back: 25,000 km, so **125 ms** at the very least. Cables take detours and routers add a little, and we measure about 260.

This is **latency**: how long the road is. Your internet plan sells **bandwidth**: how wide the road is. Our answers are a few kilobytes, so a wider road doesn't help at all.

### 2.2 What happens before the first byte

To ask a server something over `https`, a browser has to do this first:

```
you                                             server
 │  SYN            "can we talk?"          ───►  │
 │  ◄───           "yes" (SYN-ACK)               │   TCP: 1 trip
 │  ClientHello    "these ciphers, this key" ──► │
 │  ◄───           "this cipher, my key"         │   TLS 1.3: 1 trip
 │  GET /healthz                           ───►  │
 │  ◄───           {"status":"ok"}               │   the request: 1 trip
```

Three trips for one answer: 780 ms. But we measured 314 ms. The difference is **Cloudflare**, which Render puts in front of our server:

```
you ─── about 15 ms per trip ─── Cloudflare near you ─── about 250 ms per trip ─── our server
        TCP + TLS happen here                              a connection that is already open
```

The two "hello" trips are now short ones, to a machine in your part of the world. Cloudflare keeps connections to our server open and reuses them for everybody, so only the request itself makes the long trip.

Measured (live, medians of 7):

| | |
|---|--:|
| Connect and encrypt, to Cloudflare | 34 ms |
| An ordinary request on a new connection | 314 ms |
| Opening a **WebSocket** | **1,029 ms** |

Hold on to that last number. A WebSocket can't share Cloudflare's connection with others, because it will occupy it for hours. So it seems to get a new one, and the two "hello" trips happen over the *long* distance after all. (The explanation is our reading. The time is measured, and it's the same for a WebSocket that never touches our database.)

### 2.3 CORS: what the browser really does

You wrote `fetch(url, { method: 'PUT', headers: { Authorization: … } })`. Before anything leaves your computer, the browser runs roughly this:

```
if the address has the same protocol, host and port as the page:
        send it. No CORS at all.

if   the method is GET, HEAD or POST
and  you set no headers except a few harmless ones
and  the body is plain text, a form, or a file upload:
        send it. When the answer comes back, look at its Access-Control-Allow-Origin.
        If our page isn't allowed there, throw the answer away and give the code an error.

otherwise:
        do I remember a permission for this page, this exact address, this method and these headers?
        if not: send an OPTIONS request first, wait, and check the answer.   ← a whole extra trip
        then send the real request.
```

Our page is on `collabcode.lekh.online` and the API is on another host. Our calls had an `Authorization` header. So nearly every call took the last branch, reads included.

**Something many developers get wrong:** CORS does **not** stop requests from reaching the server. Look at the second branch: the request was *sent*, and our server did the work. The browser only refuses to show the *answer* to the page. CORS protects the reader, not the server. Only the third branch, the preflight, stops a request before it's made.

**Why do those three conditions exist?** They describe what an HTML `<form>` could do in 1995. Servers have had to live with forms from other websites ever since, so allowing them adds no new danger. Everything a form could *not* do (a `DELETE`, a JSON body, a custom header) needs permission, because old servers were never prepared for it.

This is the real exchange, from our own server:

```http
OPTIONS /git/tree/CR-demo1 HTTP/1.1
Origin: http://localhost:5173
Access-Control-Request-Method: GET
Access-Control-Request-Headers: authorization

HTTP/1.1 204 No Content
Access-Control-Allow-Origin: http://localhost:5173
Access-Control-Allow-Methods: GET,HEAD,PUT,PATCH,POST,DELETE
Access-Control-Allow-Headers: Content-Type,Authorization
Access-Control-Max-Age: 86400
```

If a different website asks, the server also answers `204`, but **without** the `Allow-Origin` line. No error, no blocked request. The missing line is the refusal, and the browser is the one that enforces it.

**Remembering a permission.** `Max-Age: 86400` lets the browser remember it for a day. (Chrome caps that at two hours. Without the header it's 5 seconds, which is what we used to have.) But look at the condition again: *this exact address*. Every room and every file has its own address, so the first call to each one paid the extra trip anyway. Remembering alone couldn't fix it.

> **See it yourself.** Start the server locally and ask as two different websites:
> ```bash
> curl -i -X OPTIONS http://localhost:3001/git/tree/x -H "Origin: http://localhost:5173" -H "Access-Control-Request-Method: GET"
> curl -i -X OPTIONS http://localhost:3001/git/tree/x -H "Origin: https://evil.example" -H "Access-Control-Request-Method: GET"
> ```

### 2.4 How we avoid the extra trip

Since the middle branch needs no permission, we make our calls fit it: a `POST` with a plain-text body. The real method and the token move into the text.

```http
POST /git/enter/CR-demo1 HTTP/1.1
Content-Type: text/plain

POST eyJhbGciOiJIUzI1NiIs…
{"name":"Asha"}
```

The browser side is one function that every call goes through ([`api.ts`](../packages/client/src/api.ts)):

```ts
const plain = serverReadsPlain && token && typeof body === 'string' && body.length <= MAX_PLAIN_BODY;

let response = await (plain
    ? window.fetch(input, { ...init, method: 'POST', headers: undefined, body: `${init?.method ?? 'GET'} ${token}\n${body}` })
    : ordinary());

// While a release rolls out, this page can be newer than the server, which then sees a call without a token
if (plain && response.status === 401 && (await response.clone().text()).includes('No token provided')) {
    serverReadsPlain = false;
    response = await ordinary();
}
```

On the server, a small middleware turns it back before anything else looks at it ([`plainRequests.ts`](../packages/server/src/middleware/plainRequests.ts)):

```ts
const end = req.body.indexOf('\n');
const [method, token] = req.body.slice(0, end).split(' ');
req.body = JSON.parse(req.body.slice(end + 1));
req.method = method;                                   // Express routes by this
if (token) req.headers.authorization = `Bearer ${token}`;
next();
```

From here on, Express sees an ordinary `PUT` or `GET` with an `Authorization` header. No route had to change.

**Look at the `if` in the browser code.** Our first version didn't have it, and it would have caused a disaster. An *old* server doesn't know plain-text calls. It sees a `POST` without a token and answers `401`. And our page treats a `401` as "your login has expired" and signs you out. During the minutes of a release, when new pages talk to the old server, **everyone would have been logged out**. We found it by running the new page against the old server before releasing.

**Is skipping the permission safe?** The danger that preflights prevent is *another* website using *your* login. That works when the login is a **cookie**, because the browser attaches cookies by itself. Ours is a token in `localStorage`, which only our own pages can read. Another website can send us a plain-text `POST`, but it has nothing to write into the first line.

One case needed care. **Signing in and registering need no token.** If they accepted plain text, any website could make its visitors' browsers register accounts or guess passwords, each from a different address, and our limit of ten attempts per address would mean nothing. So those routes don't have the middleware, and a test makes sure it stays that way.

The result, live, median of 12: **661 ms** with the permission trip, **350 ms** without.

### 2.5 WebSockets, byte by byte

A WebSocket begins its life as an ordinary HTTP request:

```http
GET /CR-demo2?token=eyJ…&open=1 HTTP/1.1
Connection: Upgrade
Upgrade: websocket
Sec-WebSocket-Version: 13
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==

HTTP/1.1 101 Switching Protocols
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=
```

**What is that `Accept` value?** The server takes the key, appends a fixed text from the standard (`258EAFA5-E914-47DA-95CA-C5AB0DC85B11`), computes SHA-1 and encodes it in Base64. It isn't security. It proves that the other side really understood "WebSocket", and isn't some old cache that answers everything with a stored page.

After `101`, HTTP is over. Both sides now send **frames**. This is the first one our server really sends:

```
82  04  00 00 01 00
│   │   └── 4 bytes of content (what they mean: 5.6)
│   └── length: 4
└── "this is a complete message" (8) and "it is binary" (2)
```

Two bytes of overhead. Frames from the browser have four more: a random mask that is mixed into the content. It's there so that nobody can make a browser send bytes that look like something else to a careless proxy in between.

**Ping and pong** are special frames that browsers answer by themselves. Our server sends a ping every 30 seconds. If the previous one wasn't answered, the other end is gone (a laptop that went to sleep never says goodbye), and we close the connection.

But your page's JavaScript can't *see* pings. So it can't use them to notice that the *server* is gone. The y-websocket library has a different rule: if no **message** arrives for 30 seconds, hang up and connect again. Imagine you're alone in a room, and nobody types. Would you be disconnected every 30 seconds? This is why our server sends every cursor update to *everyone, including the person it came from*: your own presence is renewed every 15 seconds, and hearing it come back is what keeps your page calm. We removed the echo for text, but had to keep it here.

**Saying no.** A server can refuse a WebSocket with "403 Forbidden", but the browser hides that number from the page's code. All the page learns is "it failed". So it tried again, forever, and every attempt cost us a check in the database. Now we accept the connection and close it at once with a number the page *can* read ([`socket/index.ts`](../packages/server/src/socket/index.ts)):

```ts
const refuse = (status: number, reason: string) => {
    wss.handleUpgrade(request, socket, head, ws => ws.close(4000 + status, reason));
};
```

| Code | Meaning | What the page does |
|---|---|---|
| 4401 | Your login isn't valid | Stops |
| 4403 | You may not open this | Stops |
| 4003 | You were removed | Stops, and says so |
| 1012 | The server is restarting | Tries again |
| 1013 | Too many live documents right now | Tries again |

> **See it yourself.** Open a room, then the browser's developer tools → *Network* → *WS* → the connection with `open=1` → *Messages*. Type a letter and watch one short binary message go out. [5.6](#56-one-keystroke-byte-by-byte) teaches you to read it.

---

## 3. Inside the server: one request's way through

### 3.1 The chain, and why it's in this order

Express runs a list of small functions, one after another. In [`app.ts`](../packages/server/src/app.ts) the *order* of that list is a design of its own:

| | Step | Why exactly here |
|--:|---|---|
| 1 | CORS headers | First, so that error answers have them too. Without them the browser hides even our error message from the page |
| 2 | `/healthz` | Before the rate limiter, so checking the server never uses up someone's allowance. It touches no database, so it can't wake it |
| 3 | Plain-text calls become ordinary ones | Before the next step, because the token is inside the text. It runs *before* the rate limiter, so it accepts at most 256 KB |
| 4 | Read the token → who is this? | Before the rate limiter, so we can count **per person**. A classroom of forty shares one internet address. Counting by address would lock out the whole class |
| 5 | Rate limiter: 200 a minute | Before parsing the body, so someone who is over the limit can't make us parse megabytes of JSON |
| 6 | Parse the JSON body | With a limit per area: 100 KB for sign-in, 5 MB for files |
| 7 | "You must be signed in" | Only now is a missing token an error |
| 8 | The route itself | |
| 9 | Error handler | Turns "body too large" into a readable JSON answer |

Swap 4 and 5, and one busy classroom is blocked. Swap 5 and 6, and an attacker can keep our tenth of a CPU busy with parsing.

### 3.2 A login token, taken apart

A token looks like noise, but it's three pieces joined by dots. We made one and opened it:

```
eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 . eyJpZCI6IjQyIiwidXNlcm5hbWUiOiJhc2hhIi… . <43 characters>
          │                                     │                                       │
  {"alg":"HS256","typ":"JWT"}     {"id":"42","username":"asha","role":"STUDENT",     signature
                                   "iat":1798702493,"exp":1799307293}
```

- The first two parts are **not encrypted**, only written in Base64. Anyone who has your token can read them. So we never put a secret in there.
- The signature is `HMAC-SHA256(first.second, secret)`. We computed it ourselves and got the same 43 characters. Only someone with the server's secret can make it.
- We changed `STUDENT` to `ADMIN` by hand and kept the signature. The server's answer: *invalid signature*.

**What this buys us:** the server knows who you are and what your role is **without asking the database**. At 50 ms per question, on every request, that matters.

**What it costs:** a token can't be taken back. If we block you, your token is still valid until it expires after 7 days. That's why blocking is checked again wherever it matters (in rooms, exams and contests), and why we apply it to connections that are already open.

**A small surprise.** Checking a token took 86 microseconds. That sounds like nothing, until you do it for every request on a tenth of a CPU. The profiler showed that the library spent most of it trying to read our secret *as a public key file*, on every single call. Handing it a finished key object avoids the guessing: 15 microseconds.

```ts
const key = createSecretKey(Buffer.from(JWT_SECRET));       // once, when the server starts
export const verifyToken = (token: string) => jwt.verify(token, key);
```

### 3.3 The lock, line by line

Many things touch the same folder: the autosave, a page opening a file, a Git commit, an upload. Two at once would step on each other. So for each workspace, only one runs at a time.

Node has only one thread for JavaScript. Why does it need a lock at all? Because every `await` is a place where *other* code can run. Between "read the file" and "write the file", anything can happen.

The lock is 20 lines without any library ([`lock.ts`](../packages/server/src/collab/lock.ts)). Its idea: **remember, per workspace, a promise for "when everyone before me is done", and put yourself at the end.**

```ts
const locks = new Map<string, Promise<unknown>>();

export function withLock(ws, fn, waitMs = 60_000) {
    const before = (locks.get(ws) ?? Promise.resolve()).catch(() => {});   // 1
    let gaveUp = false;
    const result = new Promise((resolve, reject) => {
        const timer = setTimeout(() => { gaveUp = true; reject(new LockTimeoutError(ws)); }, waitMs);   // 2
        before.then(() => {
            clearTimeout(timer);
            if (gaveUp) return;                                            // 3
            Promise.resolve().then(fn).then(resolve, reject);              // 4
        });
    });
    const tail = before.then(() => (gaveUp ? undefined : result.catch(() => {})));   // 5
    locks.set(ws, tail);
    tail.then(() => { if (locks.get(ws) === tail) locks.delete(ws); });    // 6
    return result;
}
```

1. Whoever came before me. Their *errors* are none of my business, so they're swallowed here.
2. I won't wait forever. After 60 seconds you get "busy, try again" instead of a page that hangs.
3. My turn came, but I had already given up. My work must **not** run now: the caller has been told it failed.
4. My turn. Run it, and pass on the result or the error.
5. **The subtle line.** The next in line must wait for *me*. But if I gave up, they must wait for the one *before* me, who may still be working. If this line simply waited for `result`, a waiter who gives up would let the next one in too early.
6. If nobody queued up behind me, forget this workspace. Otherwise the map would grow forever.

We ran three jobs on one lock. The second was only willing to wait 100 ms:

```
   2 ms  save starts
 110 ms  reload gave up: the workspace is busy
 309 ms  save ends
 310 ms  git status starts        ← waited for the save, not for the one who gave up
 372 ms  git status ends
```

### 3.4 Why the database has its own queue

If the autosave held the lock while it waits for the database, one slow query would freeze everybody in the room. So it lets go of the lock as soon as the file is on disk.

But that opens a new hole. Watch the order:

```
save main.py    → on disk → (lock released) → …still on its way to the database…
delete main.py  → gets the lock → deletes it from disk → deletes it from the database
                                                   …the save arrives. main.py is back.
```

So database writes stand in a **second** line per workspace, in the order in which they happened. Measured, with a slow save (400 ms) and a fast delete (20 ms):

```
  32 ms  the file is on disk, lock released
  32 ms  the delete gets the lock             ← nobody waited for the database
 435 ms  the save reaches the database
 466 ms  the delete reaches the database      ← but the order was kept
```

Two lines, two jobs: the **lock** protects the disk and the live document, the **queue** protects the order of what is stored.

### 3.5 What a question to the database costs

The server and the database are in different regions. Calls that make 0, 1 and 2 queries in a row took 279, 333 and 380 ms (live). So every query that *waits for another* adds about **50 ms**.

```ts
const contest = await findContest(id);                       // 50 ms
const participant = await findParticipant(id, user.id);      // and another 50

const [contest, participant] = await Promise.all([           // 50 ms for both
    findContest(id),
    findParticipant(id, user.id),
]);
```

That part is easy to see. The hidden part is what our database library, Prisma, makes of one innocent line. We put the database 100 ms away and timed each kind of call:

| What you write | Trips | What really happens |
|---|--:|---|
| `findUnique`, `create`, `update`, `upsert`, `deleteMany` | 1 | One statement |
| `findUnique` with `include: { members: true }` | **2** | The members are a second query, sent after the first has answered |
| `updateMany` | **3** | `BEGIN`, `UPDATE`, `COMMIT` |
| Two updates in a `$transaction` | **4** | `BEGIN`, one, the other, `COMMIT` |
| `create` with another `create` nested inside, and `include` | **7** | Two inserts and several reads in a transaction |
| Any query, the first time on a connection | +1 | Postgres prepares it first and remembers the plan |

This is why "create a room" was slow. In the code it was one call. On the wire it was ten trips, half a second, with the check before it and the session after it. Now it's one statement that inserts the room and its owner together:

```sql
WITH room AS (
    INSERT INTO "CollabRoom" ("id", "ownerId", "defaultRole", "createdAt")
    VALUES ($1, $2, $3, $4)
    ON CONFLICT DO NOTHING                 -- somebody already has this id? insert nothing
    RETURNING "id", "createdAt"
)
INSERT INTO "CollabMember" ("roomId", "userId", "username", "role", "status", "joinedAt", "updatedAt")
SELECT "id", $5, $6, 'OWNER', 'ACTIVE', "createdAt", "createdAt" FROM room
```

If the room already exists, the first part returns no row, so the second part has nothing to insert either, and "0 rows inserted" means "taken". One trip, and it can't leave half a room behind, because a single statement either happens completely or not at all.

### 3.6 Asking less often

Every file request must check "is this person in the room, and may they write?". That was two queries each time. Now a room and its members are remembered for 30 seconds ([`rooms.ts`](../packages/server/src/collab/rooms.ts)).

Caching permissions sounds dangerous. Three details make it safe:

- Members change in only one file, and every function in it forgets the cached copy **right after writing**. So a removed person is out at once, not after 30 seconds. The 30 seconds only matter during a release, when a second server may write.
- What's cached is the **promise**, not the result. If ten requests arrive at the same instant, all ten wait for the same query, instead of starting ten.
- A query that *fails* is not remembered.

---

## 4. Opening a room, millisecond by millisecond

You click a link to a room you've used before. This is everything that happens, with the function that does it.

### 4.1 First the old way

Measured live. Each step could only start when the one above it had finished:

```
   0 ms  the page's code loads and starts
 402 ms  join the room?                    (permission trip, then the call)
1156 ms  prepare the workspace, get the extensions        (permission + call)
1760 ms  get the file tree, get the session               (permission + call)
2787 ms  open main.py, open README.md                     (permission + call)
3332 ms  the text arrives. You see your code.
```

Twenty requests, eight trips in a row. Nobody designed it like that. Every feature added one reasonable request that needed the answer of the one before.

### 4.2 Now, on both sides at once

```mermaid
sequenceDiagram
    autonumber
    participant P as Page
    participant S as Server
    participant D as Database

    Note over P: 0 ms: the address says /room/CR-…<br/>startPage() doesn't wait for React
    P->>S: join (plain text)
    P->>S: WebSocket, open=1
    Note over P: meanwhile: load the room page's code,<br/>download the editor, but don't start it
    S->>D: the session (one trip)
    Note over S: at the same time: read the file tree from disk
    S-->>P: role, members, tree, session, first 100 lines
    Note over P: about 400 ms: YOU CAN READ.<br/>Only after it's drawn: start Monaco
    S-->>P: WebSocket is open: document, files, "up to date"
    Note over P: about 1,070 ms: YOU CAN TYPE
```

(Times from the live site, for a reload.)

**In the page**

1. [`main.tsx`](../packages/client/src/main.tsx) calls `startPage()` *before* it starts React. The address already contains the room's id, so there's nothing to wait for.
2. `startPage()` makes the join call and remembers it ([11.3](#113-calls-made-before-anyone-asked)), opens the document's WebSocket, and asks the browser to *download* the editor's 0.9 MB without running it.
3. React starts. The room page asks to join, and is handed the answer that is already on its way.

**In the server**, for the join:

4. The chain of [3.1](#31-the-chain-and-why-its-in-this-order) runs. `joinRoom()` finds your membership, usually in memory.
5. `enterWorkspace()` does two things side by side: under the workspace's lock it lists the files, and it asks the database for the session (which tabs were open).
6. `previewOf()` takes the tab you had open and reads its first 100 lines. If someone is typing in it *right now*, it takes the live text, saved or not:

   ```ts
   const text = liveContent(workspaceId, path) ?? gitService.readFile(workspaceId, path);
   ```

**In the server**, for the WebSocket, at the same time:

7. The token is checked, then your membership. `setupWSConnection()` finds or creates the live document.
8. Normally, a client now says what it has, and waits. With `open=1` the server knows that you have *nothing*, so it sends everything at once: the document, then the room's small files, then "you're up to date" ([6.7](#67-sending-files-nobody-asked-for-yet)).

**Back in the page**

9. The join answer arrives. React draws the tree and the tabs, and `CodePreview` draws the text where the editor will be.
10. The browser *paints*. Only then does `startEditor()` run Monaco, because that freezes the page for a third of a second ([11.1](#111-one-thread-and-how-we-share-it)).
11. The document arrives. The waiting editor gets the real file, and the plain text underneath is removed.

### 4.3 The mistake in the first version

In the version before this one, the text came over the WebSocket. It looked perfect: one connection, everything on it. Our simulation said you'd read your code after 0.4 seconds. On the live site it took **1.1**.

Look at the table in [2.2](#22-what-happens-before-the-first-byte) again. A WebSocket needs a second just to open. A request needs a third of that. So the text now travels with the faster messenger, and the WebSocket brings what only it can bring: the live document. On the live site you now read after **0.4** seconds.

### 4.4 The other actions, before and now

The same thinking, applied to everything else a person can do:

| Action | Before | Now | What removed the trips |
|---|---|---|---|
| **Create a room** | Three calls one after another (room, session, the whole list again), ten database trips | One call, two database trips | The answer contains what the page needs next, and [3.5](#35-what-a-question-to-the-database-costs) |
| **Ask to join** | | One call. You get *nothing* but "please wait": no files, no names. Then a WebSocket tells you the moment you're let in | Being told, instead of asking again and again |
| **Open another file** | Permission trip, call, then the text over the WebSocket: 0.61 s | Nothing goes over the network: 0.05 s | It was sent before you asked ([6.7](#67-sending-files-nobody-asked-for-yet)) |
| **Create a file** | Create it, get the file list again, open it, each with a permission trip: 1.55 s | One call: 0.35 s | The answer has the new list, and the server has already put the file into the live document |
| **Save** (Ctrl+S) | Permission trip and call | One call. It contains no text, because the server has it already | [2.4](#24-how-we-avoid-the-extra-trip) |
| **Run Python or JavaScript** | A place in the queue of a shared service | Your own browser, at once | [9.9](#99-in-your-own-browser) |
| **Open a contest** | Three calls, two of them waiting for the first | One call brings the lobby, the problems, the samples and your submissions | |
| **Submit, and see the verdict** | Asking every second, later "something changed" and then asking: 3.6 s | The verdict comes by itself, with all details: about 1.0 to 1.3 s | [9.8](#98-from-submit-to-verdict) |
| **Look at the leaderboard** | Two steps on the server | One. If a hundred people look at once, they share one calculation | [8.4](#84-the-scoreboard-line-by-line) |
| **Open an exam** | Several calls, one after another | Two at the same moment: which exam is this, and open my workspace | |

(Seconds for files are live. For the verdict they're simulated.)

---

## 5. Yjs from the inside

Most explanations of Yjs stop at "it merges edits". This chapter shows how, down to the bytes. It pays off, because every hard bug in [chapter 7](#7-eleven-bugs-that-shaped-the-design) comes from something in here.

### 5.1 The problem in one example

Two people have the word `cat`, and at the same moment:

- Asha types `h` at position 1. She sees `chat`.
- Ravi deletes the letter at position 2, the `t`. He sees `ca`.

Then their changes cross on the wire. "Delete position 2" reaches Asha, whose position 2 is now `a`. She gets `cht`. Ravi gets `cha`. They differ now, and will forever.

The mistake is the word *position*. A position means something different on every screen.

There are two ways out. Google Docs keeps positions, and a central server rewrites each one to fit what has happened before it. That's called *operational transformation*. Yjs gives up positions altogether. Data that can be changed on separate computers and still always ends up the same is called a **CRDT** (conflict-free replicated data type), and that's the word to search for if you want to read more.

### 5.2 Every letter is an object with a name

Yjs doesn't store a text as a string. It stores a **chain of items**. Each item knows:

- **its name**: who typed it (a random number per browser tab, called the *client*), and its number in that client's own count: 0, 1, 2… (called the *clock*),
- **who was on its left and on its right at the moment it was typed**,
- its letters.

Client 5 types `cat`, then client 9 types `h` after the `c`. This is what's really in memory (we printed it):

```
5:0 "c"  ──  9:0 "h"  ──  5:1-2 "at"
              │
              └ came after 5:0, before 5:1
```

Now Ravi's change says "delete `5:2`". That's the `t`, on every screen, no matter what has happened around it.

**But an object per letter must be enormous?** It would be. So neighbours that were typed one after another by the same person are stored as *one* item. We typed 1,000 letters one by one: **one item, 1,011 bytes**. Then we made it hard and inserted 500 letters by hand *between* others: 1,001 items, 7,629 bytes for 1,500 letters. Normal typing is close to the first case.

### 5.3 How letters find their place

What if two people type at exactly the same spot? Both say "I came after the `t`, and nothing was on my right". Everyone must choose the same order, *without talking to each other*, and no matter whose change arrives first.

This is the rule, simplified from Yjs's `Item.integrate`. (The algorithm is known as *YATA*.)

```
to place a new item:
    left  = the letter it came after
    right = the letter it came before
    walk through every item o that is between them now:       (only if others typed there too)
        o came after the same letter as I did?
            its client number is lower than mine  → I go to the right of it, keep walking
            otherwise                             → I go to the left of it, stop
        o came after something I've already walked past?
            it belongs to that word               → stay with my decision about that word, keep walking
        otherwise → stop
```

We had client 5 type ` sat`, client 7 type ` is` and client 9 type ` ran`, all at the end of `cat`, all at once. Then we delivered the three changes in all six possible orders:

```
six arrival orders → one result:   cat sat is ran
```

**Why don't the letters get mixed**, like `srata n`? Because only the *first* thing each of them typed competes, the space. It came after the `t` of `cat`. But the `s` came after *that* space, the `a` after that `s`, and so on. The whole word hangs on its first letter. We checked that too: two people typing letter by letter, with the changes shuffled *and delivered twice*, gave `cat sat ran` on both sides.

That last test shows two properties that everything else in this project leans on:

- **Order doesn't matter.** A letter that arrives before its left neighbour simply waits. (We delivered `b` before `a`: the text stayed empty, then became `ab`.)
- **Repeating doesn't matter.** An item that's already there is ignored. So after a lost connection we may send too much, never too little.

### 5.4 Deleting doesn't delete

If the `t` were really removed, what would happen to someone's letter that says "I came after that `t`"? It would have no place to go. So a deleted item stays in the chain, marked as deleted, and its content is thrown away:

```
5:0 "c"  ──  9:0 "h"  ──  5:1 "a"  ──  5:2 (deleted)
```

Does a document grow forever, then? Barely. Neighbouring deleted items are merged too. We deleted all 1,000 letters from before: **16 bytes** were left.

### 5.5 "What do you have?" in a few bytes

Every client numbers its own changes 0, 1, 2, 3… without gaps. So "everything I have" is just *how far I got with each client*:

```
{ 5: 3,  9: 1 }        "three things from client 5, one from client 9"
```

This is the **state vector**. It's 14 bytes for a normal document. From yours, I can work out exactly what you're missing.

A connection starts like this:

```
you:     step 1, "this is what I have:  {5: 3}"
server:  step 1, "this is what I have:  {5: 3, 9: 1}"
server:  step 2, "then you're missing:  9:0 (h)"
you:     step 2, "you're missing nothing"
both:    from now on, only news
```

It's the same when you open a room, and when you come back after an hour offline. There is no separate "offline mode". Remember this vector: in [6.5](#65-who-is-newer) we use it for something Yjs never intended.

### 5.6 One keystroke, byte by byte

This is a real message. Somebody typed the letter `t` in the middle of a file:

```
00 02 19 01 01 d2 85 d8 cc 04 04 c4 d2 85 d8 cc 04 03 95 d6 b0 d1 0b b1 09 01 74 00
```

| Bytes | Meaning |
|---|---|
| `00` | This is about the document (`01` would be about cursors) |
| `02` | It's an update (`00` is step 1, `01` is step 2) |
| `19` | 25 bytes follow |
| `01` | Changes from one client |
| `01` | One item |
| `d2 85 d8 cc 04` | That client's number: 1,234,567,890 |
| `04` | It's the item number 4, so the fifth letter they typed |
| `c4` | Two flags and a type: "I had a left neighbour" (`80`), "and a right one" (`40`), "I am text" (`4`) |
| `d2 85 d8 cc 04` `03` | The left neighbour: the letter they typed just before |
| `95 d6 b0 d1 0b` `b1 09` | The right neighbour: letter 1,201 of client 3,123,456,789, which is the server (it loaded the file) |
| `01 74` | One letter: `t` |
| `00` | Nothing was deleted |

**28 bytes**, however large the file is. And there's no position in it. Only names.

*How does `d2 85 d8 cc 04` become 1,234,567,890?* Each byte carries 7 bits of the number, the lowest first. The highest bit says "another byte follows". So small numbers take one byte and big ones five. That's why a client's number is the most expensive part of the message.

### 5.7 A whole file, byte by byte

And this is what the server really sends when it loads a file into the document:

```
00 02 88 01   01 03   f6 ab f4 a0 02   00
27 01 05 f  i  l  e  s  08 /  m  a  i  n  .  p  y  02
04 00 f6 ab f4 a0 02 00   36 #  ␣  W  e  l  c  o  m  e  ␣  t  o  ␣ …
28 01 05 s  a  v  e  d  08 /  m  a  i  n  .  p  y  01 v 03 01 h w 0b 2 a 1 h …
00
```

Three items. In words:

1. "In the map called `files`, under the key `/main.py`, there is a new text."
2. "Its content: `# Welcome to Colab Code Editor…`"
3. "In the map called `saved`, under `/main.py`: the fingerprint `2a1h…`, Unix line endings, no BOM."

So a file arrives as **one item**, whatever its length, and with the fingerprint that tells your page it's already saved.

### 5.8 Maps are different, and that's where the danger is

Our document has a map `files`: path → text. For a *map*, "both changes survive" isn't possible. A key has one value. Yjs keeps a chain per key as well, places items with the same rule as in 5.3, and **the last one in the chain wins. All others are marked as deleted.**

Let two clients each add `/a.py`, and look:

```
client 5 adds /a.py with the text "five"
client 9 adds /a.py with the text "nine"
they exchange changes

client 5 now sees:                        "nine"
client 5's own text object:               deleted
client 5 types into its own object:       nothing happens to the file
```

The higher number wins. The number is **random**. So if two copies of the same file ever meet, one person's work disappears, and *which* one is a coin toss. No error, no warning.

This one fact explains three rules of our design:

- **Only the server may add a file.** Browsers ask for it. So there is one text object per file, and everyone types into the same one.
- When a browser comes back with an *older* object for the same file, the server decides before Yjs tosses the coin ([7.2](#72-the-laptop-that-slept)).
- Many of our tests run twice, with the higher number once on each side. Otherwise they'd pass half of the time.

### 5.9 Cursors live somewhere else

A cursor shouldn't be saved, and should vanish with its owner. Yjs has a second channel for that, **awareness**: each person has one small note (name, colour, open file, selection) with its own counter. A new note replaces the old one.

```json
{"user":{"name":"Asha","color":"#4ec9b0"},"activeFile":"/main.py",
 "selection":{"anchor":{"item":{"client":1234567890,"clock":0}}, "head":{…}}}
```

- **The selection names letters, not positions.** Asha's cursor stands before `world`. Somebody types `>>> ` at the start of the line. Her cursor was at 6 and is now at 10, and nobody had to correct it.
- Everyone renews their note every 15 seconds. A note that is 30 seconds old is removed. That's how the cursor of a crashed browser disappears.
- One cursor note is 334 bytes, **twelve times a keystroke**. While you type, the cursor moves with every letter. So we send at most one note every 80 milliseconds.

### 5.10 The bridge to the editor

Monaco (the editor) has its own idea of a text: lines, columns, offsets. Our binding ([`monacoBinding.ts`](../packages/client/src/collab/monacoBinding.ts)) translates both ways. Three traps in it:

**Several changes at once.** With three cursors, one keystroke makes three changes. If you apply the first one, the offsets of the others are wrong. So we go **from right to left**: a change never moves what's to its left.

```ts
[...event.changes].sort((a, b) => b.rangeOffset - a.rangeOffset).forEach(change => {
    ytext.delete(change.rangeOffset, change.rangeLength);
    ytext.insert(change.rangeOffset, change.text);
});
```

**Line endings.** Windows files end each line with two characters. If Monaco counts two and Yjs one, then every edit on line 100 lands 99 characters off. So the shared text contains only `\n`, always. The server remembers what the file used, and writes it back that way.

**Emoji.** JavaScript stores 😀 as *two* units. Suppose the server wants to replace one emoji by another, and finds that the first halves are the same. It would replace only the second half, and Yjs would turn the broken rest into `�`. (We tried it: delete half an emoji and you get `�`.) So [`editText`](../packages/server/src/collab/persistence.ts) checks for halves and moves the boundary:

```ts
if (start > 0 && isHighSurrogate(cur.charCodeAt(start - 1))) start--;
```

### 5.11 Why we wrote our own document server

y-websocket comes with a small example server. Ours ([`yws.ts`](../packages/server/src/collab/yws.ts), 290 lines) speaks the same protocol, so the browser's side is unchanged. Each difference is a lesson:

| The example server | Ours | Why |
|---|---|---|
| Sends your own letters back to you | Doesn't | You have them already |
| Checks no rights | Checks them when you connect *and* on every message | A changed role applies from the next letter on |
| One write to the network per message and person | In rooms of more than 10, collects messages for up to 25 ms and writes them together | Each write is a call into the operating system, and that was the largest part of the CPU time. In small rooms we send at once: there, waiting costs more than it saves |
| Refuses with an HTTP error | Accepts, then closes with a number | The page can read the number, and stops trying ([2.5](#25-websockets-byte-by-byte)) |
| Keeps any number of documents | At most 300, then "try again shortly" | 512 MB of memory |
| Forgets about a room's last save | Remembers it until it's done | So that a shutdown can wait for it |
| Waits for the browser's questions | With `open=1`, sends everything at once | [6.7](#67-sending-files-nobody-asked-for-yet) |

> **See it yourself.** In the project folder, start `node` and paste:
> ```js
> const Y = require('yjs');
> const a = new Y.Doc(), b = new Y.Doc(); a.clientID = 5; b.clientID = 9;
> a.getText('t').insert(0, 'cat');
> Y.applyUpdate(b, Y.encodeStateAsUpdate(a));                    // b has a copy
> a.getText('t').insert(3, ' sat'); b.getText('t').insert(3, ' ran');   // nobody talks
> Y.applyUpdate(a, Y.encodeStateAsUpdate(b)); Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
> console.log(a.getText('t').toString(), '|', b.getText('t').toString());
> ```
> Swap 5 and 9 and run it again.

---

## 6. Saving: the algorithm

Yjs keeps everyone's text the same. It doesn't save anything. This chapter is ours ([`persistence.ts`](../packages/server/src/collab/persistence.ts)), and it's the most carefully tested code in the project.

### 6.1 What the server remembers about each room

| Name in the code | What it is | Why it's needed |
|---|---|---|
| `dirty` | Files with changes that aren't saved | What to write next |
| `edited` | Files somebody has typed in since they were loaded | An untouched file may be replaced. An edited one never may |
| `written` | For each file: fingerprint, size and time of what *we* last wrote, and whether the database has it | To notice that someone *else* changed the file on disk |
| `saved` (in the document) | The fingerprint of what the **database** has | Your browser compares it with your text and shows the unsaved dot |
| `createdAt` | When this document came into memory | After a restart, to give others time to come back |

`dirty` and `edited` look the same, but after a save `dirty` is empty and `edited` is not. We needed the second one only after bug [7.3](#73-the-save-nobody-heard-about).

### 6.2 When to save

Every change goes through one observer. It ignores changes labelled "from the disk", because otherwise the server would save what it has just read. Then:

```ts
const wait = Math.max(0, Math.min(1000, state.firstDirtyAt + 5000 - now));
```

Read it as: *one second after the last letter, but never later than five seconds after the first one.* If you type without a pause for a minute, you're still saved every five seconds.

### 6.3 What to do with one file

This is the decision for every dirty file, in the order in which the code checks it. `text` is what's in memory, `disk` is what's in the folder:

| | Situation | What happens |
|--:|---|---|
| 1 | Same as what we last wrote, and the database has it | Nothing. You typed something and undid it |
| 2 | The file on disk still has the size and time we gave it | We don't read it. It's ours |
| 3 | An untouched copy, and the disk has the same (or no file at all) | Nothing. Never bring back a file that somebody deleted |
| 4 | The disk has something that is neither the last saved version, nor what we wrote, nor our text | **Someone else changed it.** Who is newer? ([6.5](#65-who-is-newer)) |
| 5 | An untouched copy that no longer matches the disk | The same question |
| 6 | Anything else | Write it to disk, then hand it to the database |

Situation 3 looks harmless and isn't. Without it, a browser that comes back with a file that was deleted an hour ago would create it again.

### 6.4 "Saved" is a promise

```ts
await store.upsertFile(ws, item.p, item.buf, item.authors);           // 1. the database has it
if (filesOf(doc).get(item.p) === item.ytext) {                        // 2. still the same file?
    savedOf(doc).set(item.p, { h: item.h, ...item.format });          // 3. only now: tell everyone
}
```

The dot on your tab goes away at step 3. Not when the server got your letters, and not when they're on its disk, because that disk will be wiped. When the database is down, the dot stays. That's not a bug. It's the truth.

Line 2 is for the case that somebody renamed or deleted the file while the save was on its way.

If it fails, the file goes back into `dirty`, and the next attempt comes after 1, 2, 4, 8… seconds, up to 30.

### 6.5 Who is newer?

The hardest question in the project. The server has a file, and your browser comes back with a different text. Is yours newer, because you kept typing while the server was away? Or is the file newer, because a Git pull changed it?

- **Compare the times?** Two computers' clocks differ, and typing has no single time.
- **Compare the texts?** That tells you *that* they differ. Not who is ahead.

Here the state vector comes back. Each time the autosave stores a file, it also stores **whose edits are in it**, in the column `File.stateVector`. For example:

```
the saved version contains:     { 5: 812,  9: 77 }
```

When a copy arrives, we ask: *does it contain every edit that went into the saved version?*

```ts
function hasSeen(vector, authors) {
    const have = Y.decodeStateVector(vector);
    return [...Y.decodeStateVector(authors)].every(([client, clock]) => (have.get(client) ?? 0) >= clock);
}
```

| Your copy has | Compared with `{5: 812, 9: 77}` | So |
|---|---|---|
| `{5: 812, 9: 77, 12: 40}` | Everything, plus 40 of your own letters | **Yours is newer.** Take it |
| `{5: 812, 9: 60}` | 17 letters of client 9 are missing | Client 9 will probably reconnect in a moment. **Wait up to 20 seconds.** If they don't come, the saved version wins |
| anything | The saved version has no such list | The editor didn't write it. It was a Git pull or an upload. **The file wins** |

That's three lines of code that replace every guess about clocks. Deletions aren't in a state vector, so in the worst case a deleted line comes back. We chose that side on purpose: showing too much is better than losing something.

### 6.6 The end of a room, and the end of the server

When the last person leaves, the server saves immediately and forgets the document. When the *server* is told to stop (a release, or falling asleep), the order matters:

1. The judge puts its submissions back into the queue, so the next server doesn't have to wait for them.
2. **Stop listening.** All connections are paused. This step was missing at first. Under load, the backlog of incoming letters kept the server so busy that it never got to the saving ([7.1](#71-half-the-typing-was-gone)).
3. Save every document, wait for the rooms whose last person has just left, and wait for the database queue.
4. Exit.

Nothing typed during these seconds is lost. It's still in your browser, which reconnects to the next server and hands it over.

And who says "stop"? The operating system sends the first process in the container a signal called `SIGTERM`. We start Node through a tiny program, `tini`, whose only job is to pass that signal on and to clean up finished processes. Stopping takes 0.4 seconds.

### 6.7 Sending files nobody asked for yet

A page that opens a room says so with `open=1`. The server then sends all of this, without waiting for a single question:

```
00 00 01 00         step 1: "this is what I have" (nobody was here, so: nothing)
00 02 02 00 00      the document as it is now (empty)
00 02 88 01 …       the files, as taken apart in 5.7: as many small ones as fit in 128 KB,
                    from the top of the tree down, and then the tabs you had open
00 01 02 00 00      step 2: "you're missing nothing". Your page now knows it is complete
```

That's why another file opens in 0.05 seconds. It was there before you clicked.

There's one exception, and we saw it by accident while preparing this page: right after starting the server, the message with the files was missing. That's correct. For its first three minutes, the server loads files only when somebody asks, because people are coming back with older copies, and [5.8](#58-maps-are-different-and-thats-where-the-danger-is) is easiest to avoid when there's nothing to collide with.

### 6.8 When an open file is renamed, or changed by Git

**Renaming.** The file's path is its *name* in the document. A map key can't be renamed, only removed and added. If we did just that, everything typed in the last second would be gone, because it isn't on disk yet. So the server does it in this order, all under one lock:

1. Take the file out of the document, and keep its text if it isn't saved yet (`detachPaths`).
2. Rename it on disk. If that fails, put the text back where it was.
3. Write the kept text to the *new* place (`writeDetached`).
4. Rename it in the database, and store the new text there.

**Pulling.** A Git pull changes files on disk while they're open. Replacing the whole text would work, but every cursor in the file would jump, because all the letters it was tied to would be gone. So `editText` changes as little as possible. It walks from the front until the two texts differ, then from the back, and replaces only what's in between:

```ts
while (start < max && cur.charCodeAt(start) === text.charCodeAt(start)) start++;
while (endCur > start && endNew > start && cur.charCodeAt(endCur - 1) === text.charCodeAt(endNew - 1)) { endCur--; endNew--; }
ytext.delete(start, endCur - start);
ytext.insert(start, text.slice(start, endNew));
```

If a pull changes line 40, your cursor on line 200 doesn't notice.

### 6.9 A disk that can't be trusted

The first time a room is used, `ensureOnDisk()` compares the list of files in the database with the folder and restores what's missing, at most 8 MB at a time. (All at once, a big workspace wouldn't fit into 512 MB of memory.)

For three minutes after the server's start it does more. During a release, the **old** server is still running and still saving. So the new one asks at every use: *what changed in the database since I last looked?* It must not mistake its own saves for the old server's. So it notes the exact time it stamped on everything it wrote itself:

```ts
const known = new Set<string>();                       // "room/path@time" of our own versions
if (!known.has(version(ws, row.path, row.updatedAt)))  // someone else wrote this: take it
```

After three minutes the old server is certainly gone, and the checking stops.

---

## 7. Eleven bugs that shaped the design

Most of the code in chapter 6 looks strange until you know what happened without it. These are the real ones: what we saw, what was going on, and what we learned.

### 7.1 Half the typing was gone

**What we saw.** We built simulated people who type like real ones, put 20 of them into one file on a server as small as Render's, and restarted it. Afterwards, about half of what they had typed around the restart was missing. Every time.

**What was going on:**

```
12:00:00  server A stores version 7 in the database
          and is just about to tell everyone: "saved = version 7"
12:00:00  server A is stopped. Nobody ever hears about version 7
12:00:01  people keep typing. Their copies: version 7 + new letters. They still believe "saved = version 6"
12:00:08  server B starts and restores version 7 from the database to its disk
12:00:09  people reconnect and bring their copies
          B: "the disk has something I can't explain (7, but they say 6 is saved).
              Somebody changed the file from outside. The disk wins."
          … and everything typed since version 7 is overwritten
```

Every single rule was reasonable. "If the file was changed outside, don't overwrite it" is what protects a Git pull. But the server mistook *its own predecessor* for a stranger.

**The fix** is the state vector of [6.5](#65-who-is-newer): each autosave records whose edits it contains. Now B can tell an unheard save from a stranger's change. And there was a second cause. Under load, server A never got to its last save, because 20 people kept sending letters. So on shutdown we stop *listening* before we start *saving*.

**What we learned.** "Something changed that I don't know about" has two very different reasons: a stranger, or myself before I lost my memory. A system that restarts must be able to recognise its own handwriting.

### 7.2 The laptop that slept

**What happens.** You close your laptop with a room open. Everybody else leaves, and the server forgets the document. An hour later a colleague opens the room and works. Then you open your laptop.

**What was going on.** The server had loaded the file *anew*, as a new text object with a new name. Your browser still had the old object. Two objects, one key: exactly the coin toss of [5.8](#58-maps-are-different-and-thats-where-the-danger-is). In half of the cases, your hour-old copy silently replaced your colleague's work.

**The fix.** The server unpacks what a returning browser brings *before* giving it to Yjs, compares the two objects, and decides:

- your copy is the current text plus your own unsaved typing → yours,
- otherwise → the current one stays.

Then it creates a **third** object with the winning text and puts it into the map after both. The newest entry always wins, so the coin toss can't happen any more.

**What we learned.** A library that resolves every conflict will also resolve the ones you wanted to hear about.

### 7.3 The save nobody heard about

A mixture of the first two, found much later:

```
Asha types, the server saves, and her Wi-Fi drops before she hears "saved"
she types on, offline
everyone has left. The server forgets the document
Ravi opens the room → the saved file is loaded as a new object. He only reads
Asha comes back
```

Her copy isn't "the current text plus her typing" *as far as she knows*, because she never heard about the save. So rule 7.2 said: the current one stays. Her offline typing was gone.

**The fix** needed a new fact: *has anybody typed in the current object since it was loaded?* That's what `edited` is for ([6.1](#61-what-the-server-remembers-about-each-room)). If nobody has, nothing of Ravi's can get lost, and the server takes the time to ask the database whether Asha's copy contains everything that was saved.

**What we learned.** Our first fix for this one was wrong too. It showed the undecided copy first and checked later, so for a moment people saw an older version. A second reviewer found it. Now the order is: *decide first, then change anything.*

### 7.4 The release that undid the last minute

**What was going on.** When we release, Render starts the new server while the old one still works. The new one filled its disk from the database at 12:00:05. The old one went on saving until 12:01:00. Then people moved over, and the new server compared their copies with its own disk, which was 55 seconds old.

**The fix** is [6.9](#69-a-disk-that-cant-be-trusted): for three minutes, don't trust your own disk.

**What we learned.** Our tests had always stopped the old server *before* starting the new one. The real world doesn't. When we finally wrote a test with both alive, it failed on code that had been live for weeks.

### 7.5 One cursor, twenty messages

**What we saw.** With 20 people in one file the server collapsed: 8 seconds until a letter arrived. The profiler pointed at the handling of messages, and most of them were cursors.

**What was going on.** The library in the browser listens for changes in its awareness and sends them to the server. *Every* change, including the ones it had just **received from** the server:

```
Asha moves her cursor             1 message to the server
the server tells all 20          20 messages
19 browsers send it back         19 more messages to the server, all of them old news
```

The server unpacks each one, sees from the note's counter that it's old, and throws it away. Harmless, but not free: if 20 people each move their cursor once, 400 messages arrive instead of 20.

**The fix** is one condition ([`presenceEcho.ts`](../packages/client/src/collab/presenceEcho.ts)): only send what changed *here*.

```ts
if (origin !== provider) send(changes, origin);
```

Together with collecting messages for 25 milliseconds in busy rooms, the server's work per keystroke fell from 4.3 to 1.8 milliseconds. 20 people went from "collapse" to 95% of letters arriving within 30 to 86 ms (local).

**What we learned.** With 3 people it's 9 messages instead of 3, and nobody notices. Problems that grow with the square of something hide in every small test.

### 7.6 The fast query that failed

**What we saw.** A correct SQL answer got "time limit exceeded". The limit was one second, and the query needed about a third of that.

**What was going on.** Our server gets a tenth of a CPU. In practice that means: it runs for 10 milliseconds, then stands still for 90. So the same work took **4.4 seconds** by the clock.

**The fix.** We don't look at the clock. The thread that runs the query asks the operating system how much CPU time it has *used* ([9.6](#96-sql-stopping-what-cant-be-stopped)). The query is now timed at 309 ms, and passes.

**What we learned.** "How long did it take?" and "how much work was it?" are different questions. Judging people needs the second one.

### 7.7 Java and Node refused to start

**What we saw.** In our runner's sandbox, every Java and JavaScript program died immediately. Python and C++ worked.

**What was going on.** We had limited each program's memory with the classic Unix limit on *address space*. But Java and Node reserve gigabytes of addresses when they start, without using them, like booking a whole hotel to sleep in one room. The limit counted the booking.

**The fix.** Linux's newer mechanism, **cgroups**, counts the memory that is really *used* ([9.4](#94-building-a-sandbox-step-by-step)).

### 7.8 The program that couldn't be stopped

**What we saw.** A program that crashed on purpose (`abort()`) just kept running. An endless loop ran past its CPU limit.

**What was going on.** To hide other processes from it, each program gets its own process list, in which it's number 1. But Linux protects number 1. It's normally the mother of the whole system, so **signals it hasn't prepared for are ignored**. Both `abort()` and the CPU limit work by sending a signal.

**The fix.** A small helper is number 1. The program is its child, an ordinary process that signals can hit.

**What we learned.** This one isn't in most tutorials. You find it when you test a sandbox with programs that *want* to misbehave.

### 7.9 The question that kept the database awake

The judge used to ask every 10 seconds: "is there something to judge?". The answer costs almost nothing. But our database goes to sleep when nobody uses it, and its waking hours are counted. A question every 10 seconds means it never sleeps.

Now the judge asks when there's a *reason*: a submission came in, a judge finished, a runner connected. One timer is left, and it only runs **while something is being judged**. An idle server makes zero queries, and a test counts them.

**What we learned.** Cost isn't only how expensive a question is. It's also what the question prevents.

### 7.10 The simulation that was too good

Before the last big release, we simulated the distance on one laptop: 260 ms for every trip. The result was wonderful: read your code after 0.4 seconds. The live site needed 1.1.

Our simulation treated a WebSocket like any request. In reality, opening one costs about three more trips ([2.2](#22-what-happens-before-the-first-byte)). We measured a WebSocket that never touches our database, to be sure that it wasn't our own code. Then we added the missing 700 ms to the simulation and ran the *already released* version again. It now showed 1.09 seconds, and the live site had shown 1.09. Only then did we trust it to judge the next idea.

That trust was earned. For the next release it said 0.42 seconds, and the live site shows 0.40 ([14.2](#142-was-the-prediction-right)).

**What we learned.** A simulation knows only what you tell it. Before you use it to predict the future, make it predict the past.

### 7.11 One room, two servers

**What we saw.** We were measuring the live site at the very moment a release went out. The test page created a file. Instead of the editor it got "Not connected to this workspace yet". It had been connected the whole time.

**What was going on.** A page has two lines to our server. For a moment in every release, they end at two different computers:

```
                  requests               ┌──────────────┐
              ┌────────────────────────► │  new server  │  "create new.py"  → done, saved
 Asha's page ─┤                          └──────────────┘  "open it for me" → "you aren't connected"
              │   WebSocket, still open  ┌──────────────┐
              └────────────────────────► │  old server  │  has her live document,
                                         └──────────────┘  and has never heard of new.py
```

Requests go to the new server from the first second. An open WebSocket can't be handed over, so it stays where it is until Render stops the old server. (Its documentation says 60 seconds later. In the two releases we timed, it was 10.) The new server told the truth: "you aren't connected *to me*".

**The first idea** was two lines long: when the server says that, hang up and connect again. The new connection reaches the new server, and unsaved typing comes along, because it's in the browser's copy of the document ([5.5](#55-what-do-you-have-in-a-few-bytes)).

For one person, that's all it takes. Then we tried it with two. Asha moves, Ravi stays, and they take turns typing in the same file, five lines each:

```
Asha's lines at the end:   none
Ravi's lines at the end:   all five, and four of them twice
```

Each server saves the file every few seconds, and each finds a version in the database that it can't explain. The new one waits up to 20 seconds for the people whose edits it's missing ([6.5](#65-who-is-newer)), but Ravi isn't coming yet. So it takes the saved version, and Asha's lines are gone. When he does come over, his browser brings letters that the new server has already copied from the database, under its own name. To Yjs, those are different letters ([5.2](#52-every-letter-is-an-object-with-a-name)). So they stay, twice.

Our two-line fix would have turned a harmless message into lost work.

**The fix** ([`openCollabFile.ts`](../packages/client/src/collab/openCollabFile.ts)): *the whole room moves together.* Before Asha's page hangs up, it leaves a mark in the shared document:

```ts
doc.getMap('meta').set('moved', Date.now()); // the old server passes it on to everyone in the room
reconnect(provider);                         // the new connection reaches the new server
```

The old server does what it does with every change: it passes it on. All other pages listen for the mark and follow:

```ts
if (keysChanged.has('moved') && !local && provider.synced) reconnect(provider);
```

Each condition has a reason:

- `'moved'`: the same small map carries other announcements too, such as "the list of files has changed". (Every page loads that list again when the map changes.)
- `!local`: whoever leaves the mark must not react to it. Their page would hang up *before* the mark is on its way, and nobody else would hear of it.
- `provider.synced`: the mark stays in the document. Whoever joins later gets it along with everything else, and for them it's history, not news.

There was a second trap. If Ravi reloads his page in that moment, he's on the new server already. Then the room *is* open there, and the new server would answer Asha: "done, it's open". It is, but the text goes to Ravi, and Asha waits for something that never comes. So in its first three minutes, the server also checks that **the person who asks** is connected to it.

**Then we watched it live.** We released the fix with two tabs open in a test room. In the first one, a file created 0.2 seconds after the new server took over opened by itself, in 1.9 seconds. But the second tab didn't show it in its list of files. On our laptop it always had.

A page was told about a new file once, and if that was a bad moment, nobody told it again. So now a page doesn't count on being told: whenever it *re*connects, it loads its list of files again ([`treeNews.ts`](../packages/client/src/collab/treeNews.ts)).

When we released that, we also wrote down every message of both tabs, and saw the bad moment. Once the new server had taken over, the second tab's line to the old one was still open, but silent: nothing of what the first tab typed or created came through. After 10 seconds the line closed. The tab reconnected, asked for the list, and there was the file, 11 seconds after it was created.

The first tab's line didn't last that long. It broke by itself 0.2 seconds after we typed something, and the page reconnected as it does after any lost connection. So nobody had to move the room this time. The mark is for a line that stays open. That's how this whole story began, but since then we've only seen it on our laptop.

**What's left.** The same split can happen without a new file. Someone's Wi-Fi drops in that moment, or they reload, and they come back on the new server while the others are still typing on the old one. If that goes on for more than 20 seconds in the same file, one side's typing is lost, just like above. It takes an old server that lives longer than those 20 seconds: the documented 60 would be enough, the 10 we measured are not. It isn't fixed yet ([17](#17-what-is-still-slow-and-what-comes-next)).

**What we learned.** "Are you connected?" is the wrong question. It has to be: connected *to whom*? And in an app made for several people, a fix that works for one proves very little.

---

## 8. Postgres: queue, referee and scoreboard

### 8.1 A queue in one statement

A contest needs a queue: people submit, judges take the oldest. Most projects add a queue product for this, such as Redis or RabbitMQ. We use the table `Submission` itself:

```sql
UPDATE "Submission" SET "status" = 'RUNNING', "startedAt" = $now, …
WHERE "id" = (
    SELECT s."id" FROM "Submission" s
    JOIN "Contest" c ON … JOIN "Problem" p ON …
    WHERE s."status" = 'QUEUED' AND …
    ORDER BY s."createdAt" ASC
    LIMIT 1
    FOR UPDATE OF s SKIP LOCKED
)
RETURNING "id", "contestId", "problemId"
```

**`FOR UPDATE`** means: I'm going to change this row, so lock it. Postgres writes the lock *into the row itself*. Another transaction that wants the same row waits until the first is finished.

**`SKIP LOCKED`** changes the waiting: if a row is locked, act as if it weren't there and take the next one.

We tried both with two judges at the same moment:

| Judge 2 asks with | It gets |
|---|---|
| `FOR UPDATE SKIP LOCKED` | The *second* oldest, immediately |
| `FOR UPDATE` | It waits until judge 1 is done, 0.8 s in our test, and then gets **the same row**. (Or none at all, if judge 1 has changed it so that it no longer matches) |

**`OF s`** is easy to miss. We join two other tables to check the problem's type. Without `OF s`, the contest and the problem would be locked as well, and all judges of one contest would wait for each other after all.

**How long is the lock held?** Not while judging! Only for the milliseconds of this one statement. After that, the row says `RUNNING`, and no other judge even looks at it. The lock protects the *moment* of taking. What protects the long time afterwards comes next.

> **See it yourself.** Open `psql` twice on your local database (with at least two rows in status `QUEUED`). In the first:
> ```sql
> BEGIN; SELECT id FROM "Submission" WHERE status = 'QUEUED' ORDER BY "createdAt" LIMIT 1 FOR UPDATE SKIP LOCKED;
> ```
> In the second, the same line. You get a different row. Now leave out `SKIP LOCKED` in the second: it hangs until you type `COMMIT;` in the first.

### 8.2 The ticket

A judge can die, or freeze for three minutes. So:

- While it works, it renews `updatedAt` every 30 seconds. A `RUNNING` row that hasn't been renewed for 2 minutes goes back to `QUEUED`.
- But what if the judge *wasn't* dead, only slow? Then two judges are working on the same submission, and the slow one could overwrite the result of the other.

That's why the time of the claim is a **ticket**. Every save asks for it:

```ts
prisma.submission.update({ where: { id, status: 'RUNNING', startedAt: claimedAt }, data })
```

If somebody else has taken over, `startedAt` is different. No row matches, the save does nothing, and the slow judge knows it has lost and stops. (Books call this a *fencing token*. You need one wherever "I have the lock" can become untrue while you aren't looking.)

### 8.3 What an index is worth

We filled the table with 200,000 submissions, 5 of them waiting, and asked for the oldest one:

| | Pages read | Time |
|---|--:|--:|
| Without an index | 2,667. It read all 200,000 rows and threw 199,995 away | **132 ms** |
| With our index on `(status, createdAt)` | 4 | **0.05 ms** |

The *order* of the two columns matters. The index is sorted by status first, and within one status by time. So all waiting ones are next to each other, oldest first. Postgres goes to the beginning of that stretch and takes one. With `(createdAt, status)`, the waiting ones would be scattered all over it.

Every index makes each insert a little slower, so we have one for each frequent question and no others.

### 8.4 The scoreboard, line by line

The leaderboard is one query ([`leaderboard.ts`](../packages/server/src/services/contest/leaderboard.ts)). Let's run it on a small contest:

```
asha   problem A   40 points  at 10:05
asha   problem A  100 points  at 10:20
asha   problem A  100 points  at 10:40
ravi   problem B  100 points  at 10:12
ravi   problem A    0 points  at 10:50
meera  joined, but hasn't submitted
```

**Step one: everybody's best submission for each problem.**

```sql
SELECT DISTINCT ON (s."userId", s."problemId") …
ORDER BY s."userId", s."problemId", s.score DESC, s."createdAt" ASC
```

`DISTINCT ON` is a Postgres speciality: *keep only the first row for each person and problem*. And `ORDER BY` decides which one is first: the highest score, and of equal scores the **earliest**. So Asha's 100 points from 10:20 count, not those from 10:40:

```
 asha | A | 100 | 10:20
 ravi | A |   0 | 10:50
 ravi | B | 100 | 10:12
```

**Step two: add up, and find out when each person reached their total.**

```sql
SUM(b.score)                                        AS total,
MAX(b."createdAt") FILTER (WHERE b.score > 0)       AS "reachedAt"
```

The `FILTER` is a small act of fairness. Without it, Ravi's useless attempt at 10:50 would count as the moment he reached his score, and he'd lose the tie against Asha.

**Step three: sort.** Higher total first, then whoever got there earlier:

```
 ravi  | 100 | 10:12
 asha  | 100 | 10:20
 meera |   0 |
```

Meera is there because of `LEFT JOIN`: start with all *participants* and add their results if there are any.

Finally, `reachedAt` uses the time of **submitting**, never the time of judging. If the judge was busy, that's our problem, not yours.

**Remembering it, carefully.** The result is kept for 5 seconds. But imagine: the query starts, a new verdict arrives, and then the query ends. We'd be storing a result that is already wrong. So each contest has a counter that goes up with every change. We only keep a result if the counter is the same after the query as before it.

### 8.5 Counting and deciding in one breath

In an exam, the third tab switch blocks a student. The obvious code is wrong:

```
read the count: 1        read the count: 1
add one: 2               add one: 2
write 2                  write 2           ← two switches, counted as one
```

Between reading and writing, another request can slip in. Our statement never reads the number into our program at all. The database counts and decides in one step:

```sql
UPDATE "ExamSession" SET
    "tabSwitchCount" = "tabSwitchCount" + 1,
    "isBlocked"      = "isBlocked" OR "tabSwitchCount" + 1 >= 3
…  RETURNING *
```

### 8.6 The time zone trap

Our library stores times in columns *without* a time zone, and always means UTC. If you write SQL by hand and use `now()`, Postgres converts it to the **time zone of the connection**. We tried it with a connection set to India:

```
now() was stored as        13:05:58
the real time in UTC was   07:35:58
```

Five and a half hours in the future. On our production database the connection's zone happens to be UTC, so the bug would never show there, only on a developer's laptop. That's why every handwritten statement in the project contains this strange piece:

```sql
$1::timestamptz AT TIME ZONE 'UTC'
```

### 8.7 Changing tables while people are using them

Each change is a file of SQL that runs once. A GitHub Action runs them *before* the new server starts. During a release the old server is still working, so there's one rule: **only add.** To rename a column, you'd add a new one, release, copy the data, release again, and only then remove the old one. If you just rename it, the running server crashes at its next query.

### 8.8 What's in the tables

| Table | One row is | Worth knowing |
|---|---|---|
| `User` | A registered person | The password only as a bcrypt hash. Guests have no row |
| `Workspace`, `File` | A workspace, and one file with its bytes | `sha1` to notice changes, `stateVector` for [6.5](#65-who-is-newer) |
| `IdeSession` | A room's saved tabs, name and extensions | One JSON column, because its shape changes often |
| `CollabRoom`, `CollabMember`, `CollabComment` | A room, a person's role in it, a comment | The key of a member is room *and* person, so the database itself makes it impossible to be in twice |
| `Exam`, `Room`, `ExamSession`, `ExamLog` | An exam, its code, a student's attempt, one logged event | |
| `Contest`, `Problem`, `TestCase` | A contest and its contents | The reference solutions are here and never leave the server |
| `ContestParticipant`, `Submission`, `ContestEvent` | A participant, one submission, one logged event | `Submission` is also the queue of [8.1](#81-a-queue-in-one-statement) |

`.git`, `node_modules` and files over 2 MB aren't stored. So after a restart a repository still has its files, but not its history.

---

## 9. Running strangers' programs

An editor has to run code written by people it doesn't know. That code may loop forever, eat all the memory, or go looking for our database password. So it never runs inside our server.

### 9.1 How one program runs another

Wandbox, the free service we use, accepts about 10 requests a minute. A submission with 10 tests used to need 10 of them. Our way out: send **one** request that contains the person's program *and a small program of ours*, the harness. The harness runs the person's program once per test and reports everything at the end ([`batch.ts`](../packages/server/src/services/execution/batch.ts)).

To see how that works, you need three old Unix ideas:

- **`fork`** makes an exact copy of the running program. Now there are two, and each knows whether it's the original or the copy.
- **`exec`** throws away the program that's running and becomes a different one, but keeps its open files and its limits.
- **`wait4`** waits for a child to end, and tells you *how* it ended and *what it used*.

Why two steps, instead of one "start this program"? Because of what you can do **between** them:

```python
pid = os.fork()
if pid == 0:                                              # I'm the copy
    os.dup2(os.open("in_3.txt", os.O_RDONLY), 0)          # my keyboard is now test 3's input
    os.dup2(os.open("o.txt", os.O_WRONLY | …), 1)         # my screen is now a file
    resource.setrlimit(resource.RLIMIT_CPU, (secs, secs + 1))        # I may use this much CPU
    resource.setrlimit(resource.RLIMIT_FSIZE, (out_bytes, out_bytes))  # and write this much
    os.execv(sys.executable, [sys.executable, "solution.py"])        # become the person's program

r, status, usage = os.wait4(pid, …)                       # I'm the original: how did it go?
```

The copy sets everything up *for itself* and then turns into the stranger. The stranger inherits limits that it can't raise again.

`usage` contains the CPU time, counted by the operating system, not by us. And `status` tells how it ended:

| The child ended by | Verdict |
|---|---|
| Normal exit, code 0 | Compare the output: accepted or wrong answer |
| Another exit code | Runtime error |
| Signal `SIGXCPU`: "your CPU time is used up" | Time limit exceeded |
| Signal `SIGXFSZ`: "your file is too big" | Output limit exceeded |
| Our own `SIGKILL`, because it slept past the real-time limit | Time limit exceeded |

Two details for the curious. The harness prints each result as one line that starts with an unusual byte (`0x1E`), so the server can tell it from anything else. And it packs the program's output in Base64, because a program can print *anything*, including text that looks like our report.

**One secret must not leak.** A program can print its input. If samples and hidden tests were in the same request, you could print the hidden ones into the sample's output, which you're allowed to see. So they travel separately. And the expected answers never leave our server at all.

### 9.2 The trick with C

For C and C++ there's a problem: the person's code has its own `main()`, and a program can have only one. We can't call it from ours either.

The way in is a feature that almost nobody uses on purpose: a function marked as **constructor** runs *before* `main`:

```c
__attribute__((constructor(101))) static void batch_harness(void) {
    for (i = 0; i < n; i++) {
        pid = fork();
        if (pid == 0) {
            /* redirect input and output, set the limits … */
            return;          /* the copy leaves this function, and goes on into the person's main() */
        }
        wait4(pid, &status, WNOHANG, &ru);   /* the original waits, and reports */
    }
    _exit(0);                /* the original never reaches main at all */
}
```

Compiled once, together with the person's file. For every test, a fresh copy walks out of our function straight into their `main`, with fresh global variables, as if it had just been started. Ten tests, one compilation, one request.

### 9.3 Our own runner calls us

The [runner](runner.md) is a small Go program that you can start on any computer with Docker. The clever part is the direction: **the runner calls the server**, over a WebSocket, and waits for work. A laptop at home or a lab PC behind a firewall can't be *reached* from outside. But it can call.

The server gives each job to the least busy runner that knows the language. *Least busy* is a share, not a number: 3 of 8 slots is less busy than 1 of 2.

Every job has a **lease**: its own time limits plus 90 seconds. If the runner doesn't finish by then, or its connection drops, the job fails with the note *worth trying again*, and the judge puts the submission back into the queue. Without a lease, one frozen laptop would hold a contest's verdict forever.

### 9.4 Building a sandbox, step by step

This is what happens on a runner between "run this" and the first line of the stranger's code ([`sandbox_linux.go`](../packages/runner/internal/sandbox/sandbox_linux.go)):

```
runner (root)
  │  clone() with five flags: a new network, new process list, new mounts, new host name, new shared memory.
  │  And put it into a cgroup: this much memory, at most 128 processes
  ▼
helper: it's process number 1 in its new, empty world
  │  1. mount a fresh /proc                 → `ps` shows only this world
  │  2. give up all groups, then become user 61000, for good
  │  3. "kill me if my parent dies"
  ▼  fork
child
  │  4. set the limits: CPU, file size, open files. No crash dumps
  ▼  exec
the stranger's program
```

The order matters. Mounting needs root, so it comes before step 2. And step 2 can't be undone: a normal user can't become root again.

- **A new network** doesn't mean "no internet". It means a network with *nothing in it*, not even `localhost`. A firewall rule can be wrong. An empty network can't.
- **A new process list**: the program can't see other people's programs, so it can't stop them either. When number 1 ends, the kernel ends everything in that world. A program can't leave anything running behind its back.
- **Why the helper in the middle?** Because number 1 is protected from signals ([7.8](#78-the-program-that-couldnt-be-stopped)).
- **cgroups** count the memory that's really used, of *all* the program's processes together. Afterwards they tell us the peak, and whether the kernel had to step in. That's how "memory limit exceeded" differs from "it crashed".

### 9.5 Output that arrives in pieces

On a runner, output appears while the program runs. It's sent every 30 milliseconds or every 16 KB, whichever comes first.

There's a trap. The letter `é` is two bytes, and `नमस्ते` is eighteen. A piece can end in the *middle* of a letter, and you'd see `�`. So before sending, the runner looks at the last bytes, keeps an unfinished letter back, and sends it with the next piece ([`job.go`](../packages/runner/internal/agent/job.go), `completeUTF8`).

### 9.6 SQL: stopping what can't be stopped

SQL problems run in SQLite, compiled to WebAssembly, inside our own server, in two extra threads. Every test gets a brand-new database in memory. It's fast (milliseconds) and closed off: WebAssembly can only touch what we hand to it, and we hand it no files and no network.

But how do you stop a query like this one?

```sql
WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n) SELECT count(*) FROM n;
```

It never ends, and it never looks up from its work. Sending the thread a message doesn't help: it won't read it. There's only one way: **end the whole thread**, and start a new one.

And when is it time? Not when the clock says so ([7.6](#76-the-fast-query-that-failed)). The main thread asks how much CPU the *other* thread has used:

```
at the deadline:  how much CPU has it really used?
    all of its budget         → end it: time limit exceeded
    less (it had to wait)     → look again when the rest could be used up
    ten times the deadline has passed on the clock → end it anyway
```

A last detail: WebAssembly's memory can grow but **never shrink**. After one greedy query, the thread would keep that memory forever. So a thread that has grown past 96 MB is replaced after its job.

### 9.7 Ten runs a minute, shared fairly

All our users together may run about 10 programs a minute on Wandbox. The class `RateGate` in [`executionService.ts`](../packages/server/src/services/executionService.ts) decides who's next. Its rules:

1. At most 9 in any 60 seconds. (One less than allowed, to be safe.)
2. People waiting at a terminal go before the contest judge.
3. **But**: if the judge has had fewer than 3 in the last minute and something is waiting for it, it goes first.
4. If 30 people are waiting already, the next one gets "busy" at once, instead of a five-minute wait.

Rule 2 alone would let one busy room stop a whole contest. We let it run with 12 terminal runs and then 5 judge requests:

```
minute 1:  run1 run2 run3 run4 run5 run6 run7 run8 run9        ← they came first
minute 2:  judge1 judge2 judge3  run10 run11 run12  judge4 judge5
           └── the reserved three  └── people first   └── the rest
```

And if you close the page while you're waiting, your place is given to the next one.

### 9.8 From Submit to verdict

Now you know all the parts. This is how they work together when somebody submits an answer to an SQL problem:

| | What happens | Trips to the database |
|--:|---|--:|
| 1 | `POST /contests/:id/submit` asks five things side by side: the contest, are you in it, the problem, how many tests, and is an earlier submission of yours still running | 1 |
| 2 | It stores the submission as `QUEUED` and answers you | 1 |
| 3 | `pumpJudge()` wakes up and claims the oldest one ([8.1](#81-a-queue-in-one-statement)). The claim brings the contest's and the problem's id back with it | 1 |
| 4 | So the judge can load everything it needs side by side | 1 |
| 5 | The tests run, a few milliseconds each | 0 |
| 6 | The result is saved, with the ticket of [8.2](#82-the-ticket) | 1 |
| 7 | The verdict is pushed to your page, with all its details | 0 |

Five trips of 50 ms, one trip for your request, half a trip for the push. That's nearly all of the time you wait. Before, it was about three times as much for the same milliseconds of work.

**The pump has a trap** that you've met before. Suppose it looks into the queue, finds nothing, and is just about to go to sleep. In that instant your submission arrives and calls `pumpJudge()`. "I'm already running", says the pump, and then goes to sleep. Your submission waits until somebody else submits. So a call that comes too early leaves a note:

```ts
if (pumping) { pumpAgain = true; return; }      // "look once more before you go"
```

**One kind of judge per contest.** The same program takes 1.9 seconds on one machine and 2.1 on another. If half of a contest ran on a fast runner and half on Wandbox, the same answer would pass for one person and fail for the next. So a contest keeps the judge it started with. If that judge goes offline, submissions *wait*. Waiting is fairer than a different ruler.

### 9.9 In your own browser

Python and JavaScript don't need any of this. They run in *your* browser, in a **Web Worker**: a second thread that can't touch the page or read your login token. Python is the real CPython, compiled to WebAssembly.

The same problem comes back: how do you stop an endless loop? And the same answer: `worker.terminate()`, after ten seconds.

Exams are the exception. There, every run has to be logged with its code, and we can't trust a browser to report on itself.

---

## 10. Live updates

### 10.1 Asking costs more than telling

"Has my submission been judged?" With 100 people asking every second, a small server spends its day saying "no". Now the server says it when it happens.

The core is 40 lines ([`hub.ts`](../packages/server/src/events/hub.ts)): a map from a **topic** to the pages that want to hear about it.

```ts
export function publish(key: string, data: unknown) {
    topics.get(key)?.forEach((clientTopic, subscriber) => subscriber.deliver(clientTopic, data));
}
```

If nobody listens to a topic, publishing is one look into a map. It never touches the database. So the rest of the code can call it freely.

| Topic | Who may listen |
|---|---|
| `user` | You, about yourself |
| `contest:<id>` | The organizer and participants |
| `contest-admin:<id>` | The organizer |
| `exam:<id>` | Admins |

The right to listen is checked once, when a page subscribes, with the same rule as the page itself.

### 10.2 "Something changed", not "here is the change"

A message normally says only *what* changed: `{"type":"leaderboard"}`. The page then loads it with the request it uses anyway. That's one more trip. Why do it?

- **One source.** If messages carried data, there would be two places that decide what you're allowed to see. One day they'd disagree.
- **Lost messages don't matter.** After every reconnect, the page loads everything once. It doesn't need to know what it missed.

There's one exception. The final verdict of a submission carries all its details, because that's the moment people are staring at the screen.

### 10.3 Fifty changes, one message

A class of 50 joins an exam. That's 50 changes in a second, and the proctor's page shouldn't reload 50 times. So the server collects:

```ts
const entry = pending.get(key);
if (entry) { entry.what.add(what); return; }        // a message is already on its way: add to it
const timer = setTimeout(() => publish(key, build([...what])), ms);
```

One second for monitors, three for leaderboards. The *first* change starts the clock and later ones just join. If every change restarted the clock, a busy contest would never update at all. (That is the difference between *throttling* and *debouncing*.)

### 10.4 A list that was old when it arrived

When you enter a room, the server loads its comments and sends them. Loading takes 50 ms. What if somebody writes a comment *during* those 50 ms?

```
server asks the database for the comments …
          Ravi posts "hello" → everyone gets it, you too
… the answer comes back. It was read before "hello" existed
you receive the list, your page replaces what it has, and "hello" is gone
```

So each connection has a small flag, *stale*. It's cleared before the question, and set whenever a comment changes. If it's set when the answer comes, the server simply asks again:

```ts
do {
    conn.staleComments = false;
    comments = await recentComments(roomId);
} while (conn.staleComments);
```

This pattern (read, check whether something changed meanwhile, repeat) turns up everywhere once you've learned to see it. The leaderboard's counter in [8.4](#84-the-scoreboard-line-by-line) is the same idea.

---

## 11. Inside the browser

### 11.1 One thread, and how we share it

A page has **one** thread for everything: our code, your clicks, and drawing. It takes one job after another, and between jobs, about 60 times a second, it may draw:

```
[ job ][ job ][ rAF │ draw ][ job ][    a long job: nothing is drawn, no click works    ][ rAF │ draw ]
```

Starting Monaco is one long job: 0.3 to 0.5 seconds. If it starts at the moment your code arrives, the code is *in memory* but not on the screen, and you look at nothing for half a second.

So we need to say: *first draw, then start*. JavaScript has no such command. But `requestAnimationFrame` runs just **before** a drawing, and a `setTimeout` inside it runs just **after** it:

```ts
export const startEditor = () =>
    new Promise<void>(resolve => {
        requestAnimationFrame(() => setTimeout(resolve));   // before the drawing → after the drawing
        setTimeout(resolve, 200);                           // unless nothing is ever drawn
    }).then(() => import('./Editor'));
```

And the second line? A tab in the background isn't drawn, so `requestAnimationFrame` never fires there. If you opened a room with Ctrl+click and looked at it a minute later, the editor only *began* to start. Now it's ready.

We found that by accident, while looking for the reason why a test page seemed to hang.

### 11.2 Downloading isn't running

Monaco is 3.6 MB of JavaScript (0.9 MB compressed). Our app is split into files, and each page loads only its own:

| File | Compressed | When |
|---|--:|---|
| The app: home, sign-in, room list | 81 KB | Always |
| Yjs | 24 KB | Pages with an editor |
| The room page | 29 KB | Rooms and exams |
| Monaco | 926 KB | Soon before an editor is needed |
| Monaco's TypeScript helper | 1.5 MB | JavaScript and TypeScript files, in a thread of its own |

The browser can download a script **without running it** (`<link rel="modulepreload">`). That's perfect for us. While you're still looking at the room list, the editor's files are already on their way, and nothing is held up.

Only the build knows the files' names, because each name contains a fingerprint of its content (`index-Dk8pl4kS.js`). So a small plugin in [`vite.config.ts`](../packages/client/vite.config.ts) writes them into the page. The fingerprint is also why a file can be kept for a year: if its content changes, its name does too.

**The other side of that coin:** you have the page open, we release a new version, and you click something that loads a file whose old name no longer exists. The page notices, reloads itself *once*, and remembers that it did, so a file that's really broken can't cause an endless loop.

### 11.3 Calls made before anyone asked

`startPage()` makes the join call before React has even started. Half a second later, the room page wants to make the same call. How does it get the answer that's already on its way?

[`api.ts`](../packages/client/src/api.ts) keeps early calls in a map. The key is the whole call: token, method, address and body.

```ts
const fetch = (input, init) => {
    const call = [localStorage.getItem('token'), init?.method ?? 'GET', input, init?.body ?? ''].join(' ');
    const waiting = early.get(call);
    if (waiting) { early.delete(call); return waiting; }      // someone has asked this already
    const answer = send(input, init);
    if (!starting) return answer;
    early.set(call, answer);
    setTimeout(() => early.delete(call), 15_000);             // nobody came for it: too old now
    return answer.then(res => res.clone());                   // ← why a clone?
};
```

The last line looks odd. A `Response` in the browser is a *stream*: its body can be read **once**. The early caller reads it, and later the page wants to read it too. Without `clone()` the page would get an error. So the early caller gets a copy, and the original waits.

Because the key contains the *body*, the room page must make exactly the same call: the same name, the same session title. If one letter differs, it asks again. Slower, but never wrong.

### 11.4 The text before the editor

In the order in which you see it. These steps are simulated, for a reload; on the live site you can read after 0.40 s and type after 1.07 s:

```
0.42 s   the join answer arrives with the first 100 lines
         → drawn as plain text: YOU CAN READ
         → drawn, so now start Monaco
0.75 s   Monaco runs. Create an empty editor behind the text
1.06 s   the document arrives. Put the file into the waiting editor, take the text away
1.11 s   YOU CAN TYPE
```

The plain text must sit exactly where the editor will put it, or the page jumps. We measured Monaco with a ruler, so to speak: 67 pixels from the left, 18 from the top, 19 per line.

The step at 0.75 seconds came last, and it's instructive. In our first attempt we only started *loading* Monaco early. Typing didn't get any faster! It turned out that **creating** the editor takes another 0.35 seconds, and that still waited for the document. We only found it because we measured the change instead of assuming it.

### 11.5 A gap between looking and listening

React draws the page, and *afterwards* starts to listen for changes. What if a file arrives in between?

```
React looks: is the file there? No.  → draws "Opening file…"
                                        the file arrives. Nobody is listening yet
React starts to listen for changes.  → nothing changes any more. "Opening file…" stays
```

The gap is a few milliseconds, but a first-time visitor's file arrives at about that moment. React has a tool made for it. `useSyncExternalStore` **looks a second time right after it has started to listen**:

```ts
return useSyncExternalStore(listen, () => (path && ws?.files.get(path)) || null);
```

It's the pattern from [10.4](#104-a-list-that-was-old-when-it-arrived) again, this time built into a library.

### 11.6 Not drawing what hasn't changed

- **The cursor position** ("Ln 12, Col 8") changes with every key. If it were ordinary React state of the page, every key would redraw the whole page. It lives in a tiny store outside React, and only the status bar listens to it.
- **The unsaved dots** compare fingerprints of texts. We only compute the fingerprint again if *that* text has changed. Before, one letter made every browser in the room compute the fingerprints of all open files, several times a second.
- **Countdowns** are small components of their own. And they use the *server's* clock: every contest answer carries its time, and the page corrects for the difference. Setting your computer's clock back doesn't give you more time.

---

## 12. Security from the inside

### 12.1 Who may do what

A room has five roles in a strict order: view, comment, edit, co-owner, owner. The rules are in one file ([`rooms.ts`](../packages/server/src/collab/rooms.ts)), and the central one is short: **you can only act on people below you.**

"Owner" isn't simply a column in a table. If the owner goes offline, somebody should be able to let people in. So the *acting* owner is computed each time:

```
the owner is connected (or was, less than 8 seconds ago)?   → the owner
otherwise: the co-owner who was promoted first, among those who are connected
otherwise: nobody
```

Nothing is written down when that changes. So there's nothing to repair when the owner comes back. They simply are the owner again. (The 8 seconds are for reloading a page. Without them, every F5 would hand over the room.)

Every check happens on the server, and for editing it happens **on every single message**. A document connection carries a flag:

```ts
if (conn.readOnly && changesDocument(message)) return;     // dropped, silently
```

Change someone's role, and the flag on their open connection changes. Their next letter already doesn't count. The same flag blocks a student in an exam, and ends a contest for everyone at the same moment.

### 12.2 Paths

A file's name comes from the browser. What if it's `../../../etc/passwd`? We don't search for dots, because there are too many ways to write them. We ask the operating system where the path *ends up*, and check that it's still inside:

```ts
const resolved = path.resolve(wsDir, filePath.replace(/^[\\/]+/, ''));
const relative = path.relative(wsDir, resolved);
if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Path traversal detected…');
```

The older version compared the beginnings of the two texts. That has a famous hole: `/data/room-1` is also the beginning of `/data/room-10`.

### 12.3 Passwords and tokens

- **Passwords** are stored as bcrypt hashes. bcrypt is slow *on purpose*: 105 ms for one on our laptop. For signing in, that's nothing. For someone who has stolen the table and wants to try a billion passwords, it's three years on that machine. And each hash contains its own random salt, so two people with the same password have different hashes.
- **Runners** prove themselves with a long random token. The server stores only its SHA-256 hash, so reading our settings doesn't let anyone in. It's compared with `timingSafeEqual`. An ordinary comparison stops at the first wrong character, and how long it takes tells an attacker how many were right.

### 12.4 Small files that become large

A ZIP file of 40 KB can unpack to gigabytes. So the server first adds up the sizes that the archive declares and refuses more than 100 MB. And because an archive can lie, it counts again while unpacking. On a server with 512 MB, anything without a limit is a way to crash it:

| Limit | Why this number |
|---|---|
| 2 MB per file in the editor | The same as what the database keeps. If the editor allowed more, you could edit a file whose changes are lost at the next restart |
| 12 million characters in one live document | A browser that reconnects may send its whole document in one message |
| 32 MB for one WebSocket message | So this has to be larger than the line above |
| 20 MB and 2,000 files stored per workspace | The database's free plan holds about 500 MB for everybody |
| 500 search results, 4 seconds | A search for `e` shouldn't stop the server |
| 384 MB for JavaScript objects | Node then cleans up *before* it reaches the 512 MB at which Render would kill it |

### 12.5 Trade-offs we accept

- **The login token is in `localStorage`.** Other websites can't reach it there ([2.4](#24-how-we-avoid-the-extra-trip)), but a script injected into *our own* page could. So we never insert HTML that users have written: contest descriptions are Markdown, with raw HTML switched off.
- **Exam rules in a browser can be bypassed** by a determined student. They make cheating visible, not impossible. That's why there's a log for a person to judge.
- **The runner needs a privileged container**, because building sandboxes needs rights that a normal container doesn't have. Run it on a machine that does nothing else.

---

## 13. Every improvement, before and now

Everything we changed, in the order we changed it: what it was like before, what it's like now, and where this page explains it. The re-architecture of 1 and 2 December had phases 0 to 7. The load test followed on 10 December, and the work on distance on 31 December.

### Phase 0: a safety net first

You can't change a system safely if you can't tell whether you broke it.

| What | Why |
|---|---|
| Automated tests against a **real** Postgres | The dangerous bugs are about timing, locks and the database. A fake database would hide them |
| `/internal/metrics`: delays, memory, database queries per minute | "It feels faster" isn't a measurement |
| A local database for development | Before, a laptop and the live site shared one queue, and the live server judged submissions made during development |

### Phase 1: stop wasting

| Problem | Change | Result |
|---|---|---|
| The judge asked the database every 10 seconds, day and night | It sleeps until something wakes it ([7.9](#79-the-question-that-kept-the-database-awake)) | 0 queries in 40 idle seconds |
| The schema tool ran at every start | Migrations run once, before a release | Seconds less at every wake-up |
| Frequent queries read whole tables | Indexes for exactly those queries ([8.3](#83-what-an-index-is-worth)) | |
| Every file request asked the database twice whether you may do that | A room's members are remembered in memory for 30 seconds, and forgotten at once when a role changes | About two queries less per request |
| One busy room could use up all code runs | A fair queue ([9.7](#97-ten-runs-a-minute-shared-fairly)) | |
| Some answers and uploads had no upper limit | Pages, caps, and streams instead of "load it all" | Memory stays bounded |
| Two quick tab switches in an exam could count as one | Counting and blocking in one SQL statement | Correct also when requests overlap |

### Phase 2: a lighter page

| Problem | Change |
|---|---|
| The page waited for all of Monaco before it showed anything | Monaco loads after the page's frame |
| Every keystroke redrew the whole editor page | [11.6](#116-not-drawing-what-hasnt-changed) |
| Fonts came from another company's server and blocked the first paint | We serve the font ourselves |
| A sleeping server looked like a broken site | A notice after 2.5 seconds, time limits, and readable errors |

### Phase 3: push instead of polling

Contest pages and both monitors used to ask every few seconds. Now one WebSocket per tab brings the news ([10](#10-live-updates)). Blocks and the end of a contest reach open pages immediately.

### Phase 4: our own document server, and honest saving

| Problem | Change |
|---|---|
| The example server echoed your typing, let refused pages try again forever, and had no limits | Our own server ([5.11](#511-why-we-wrote-our-own-document-server)) |
| A slow database blocked everyone in the room | The lock is released before the database write ([3.4](#34-why-the-database-has-its-own-queue)) |
| "Saved" meant "written to a disk that will be wiped" | "Saved" means that Postgres has it |
| Stopping the server cut off the last saves | On shutdown: stop accepting changes, save everything, then exit |

### Phase 5: running code

| Problem | Change | Result |
|---|---|---|
| One request per test, 10 requests a minute | Many tests in one request ([9.1](#91-how-one-program-runs-another)) | A 10-test problem needs 1 or 2 requests |
| Every `print("hi")` used the shared service | Python and JavaScript run in the browser | Instant after the first time |
| Programs could only have one file | The files next to it are sent along | `import utils` works |

### Phase 6: runners

Our own sandboxed runner in Go ([9.3](#93-our-own-runner-calls-us)). In an end-to-end test, a submission with 12 tests was judged in about 0.25 seconds.

### Phase 7: the platform

| Change | Why | Result |
|---|---|---|
| Node 20 → 24 | Node 20 is no longer supported | 1.5 to 2 times as many requests per second (local) |
| `tini` starts Node | "Please stop" reaches Node, so it can save | Stops cleanly in 0.4 s |
| Heap limit of 384 MB | Node cleans up before it reaches the 512 MB where Render would kill it | |
| SQL time limits count CPU time | On a tenth of a CPU, a fast query took 4.4 s by the clock and "failed" | The same query: 309 ms, passed |
| Prisma 7 | We tried it and [left it out](#153-measured-then-rejected) | |

### The load test: what breaks first?

We wrote simulated people who type like real ones, and put 20 of them into one file on a server as small as Render's. It collapsed. We profiled it and changed three things:

| Change | Why it was expensive |
|---|---|
| Stop sending cursors back ([7.5](#75-one-cursor-twenty-messages)) | Every cursor move reached the server N times in a room of N |
| Write to each connection at most every 25 ms in busy rooms | Each write is a call into the operating system |
| Prepare the token's key once | The library guessed the key's type on every check: 86 µs, now 15 µs |

| People in one file, a tenth of a CPU (local) | Before | After |
|---|---|---|
| 10 | 95% of changes within 170 to 520 ms | within **10 ms** |
| 20 | collapsed | within 30 to 86 ms |
| 30 | not reachable | within 62 to 89 ms |
| 40 | not reachable | within 1.1 s: this is the limit |

The test also restarted the server while people were typing, and found the most serious bug of all: with 20 typists, about half of the typing in that time was lost. That led to [7.1](#71-half-the-typing-was-gone).

### Phase 8: distance

After all of this the server was fast, and the site still felt slow. That was the puzzle of 31 December. The measurements said: the server isn't the problem, **the number of trips to it is**.

| Problem | Change | Trips saved |
|---|---|---|
| Nearly every call had a preflight | Plain-text calls ([2.3](#23-cors-what-the-browser-really-does)) | Half |
| Opening a room was 20 requests in a staircase | One join answer with everything ([4](#4-opening-a-room-millisecond-by-millisecond)) | 16 requests |
| Requests started after the page's code | `startPage.ts` ([11.3](#113-calls-made-before-anyone-asked)) | The waits overlap |
| Every file was asked for separately | `open=1` ([6.7](#67-sending-files-nobody-asked-for-yet)) | 2 per file |
| After every change, the file tree was fetched again | The answer has the new tree | 2 per change |
| "Your verdict is ready" → "please give it to me" | The message has it inside | 2 per submission |
| Database queries waited for each other | `Promise.all` wherever they don't depend on each other | 50 ms each |
| Starting Monaco froze the page just when the code arrived | Text first ([11.4](#114-the-text-before-the-editor)) | |

### After measuring the live site

The live site was faster, but less than we had predicted ([7.10](#710-the-simulation-that-was-too-good)). Looking for the reason led to five more changes:

| What we found | Change | Effect |
|---|---|---|
| A WebSocket takes 1 s to connect, and your code came over it | The beginning of your file comes with the join answer | Reading after a reload, live: 1.08 → 0.40 s |
| The editor was created only when the document arrived | It is created during the wait | Typing after a reload, live: 1.48 → 1.07 s |
| Creating a room made 10 trips to the database | One SQL statement, plus one for the session | Live, it takes 0.52 s now. That is about 0.4 s less than before (calculated: 8 trips of 50 ms) |
| A room opened in a background tab started its editor only when you looked at it. We wait until the text has been drawn, and a hidden tab is never drawn | A time limit: after 0.2 s it starts anyway | The editor is ready when you switch to the tab |
| A file that arrived in the tiny moment between drawing the page and listening for changes could be missed | React's `useSyncExternalStore`, which looks again right after it starts listening | The file always shows. We found this one by reading the code, not by measuring |

Measuring the second release brought up one more. Creating a file in the minute after a release ended in an error, because the page was still connected to the previous server. Now the whole room moves to the new one together ([7.11](#711-one-room-two-servers)).

---

## 14. The numbers

### 14.1 On the live site

Measured on 31 December 2026, in Chrome on a laptop in India, against the real server. There were two releases that day. The first one saved trips ([phase 8](#phase-8-distance)). The second one came from measuring the first ([chapter 13](#after-measuring-the-live-site)).

| | Before | First release | Now | Before → now |
|---|--:|--:|--:|--:|
| Open a room by its link: you can read your code | 3.33 s | 1.15 s | **0.62 s** | 5.4× |
| Open a room by its link: you can type | 3.33 s | 1.67 s | **1.27 s** | 2.6× |
| Open a room from the list: read | 2.77 s | 1.08 s | **0.42 s** | 6.7× |
| Open a room from the list: type | 2.77 s | 1.59 s | **1.10 s** | 2.5× |
| Reload a room: read | 2.37 s | 1.08 s | **0.40 s** | 6.0× |
| Reload a room: type | 2.37 s | 1.48 s | **1.07 s** | 2.2× |
| Open another file | 0.61 s | 0.05 s | **0.05 s** | 13× |
| Create a file | 1.55 s | 0.37 s | **0.35 s** | 4.4× |
| First visit ever, by a link: read | | 1.32 s | **0.81 s** | |
| First visit ever, by a link: type | | 1.84 s | **1.49 s** | |
| Requests to open a room | 20 | 4 | **4** | |

- Each number is the middle one of 2 to 8 runs (the median). "First release" and "Now" ran in turns in the afternoon, so that a busy moment hits both. "Before" ran the same way in the morning, in turns with the first release.
- A first visit varies the most, from 0.68 to 1.56 s for reading, because everything has to be downloaded. Its "First release" numbers are from the morning.
- "Before" and "First release" ran against a newer server than they had in real life, and their files came from the same laptop. In reality they were a little slower.
- All of this is with the server awake. After 15 quiet minutes it sleeps, and the first answer takes 12.4 s, up to a minute ([15.4](#154-things-we-took-back-out)).
- Contests weren't measured live. That needs a real account and a contest in the live database.

### 14.2 Was the prediction right?

Before the second release went live, we simulated it, with the delays we had measured on the live site. This is what the simulation said, and what the live site then showed:

| | Simulated | Live |
|---|--:|--:|
| Reload a room: read | 0.42 s | 0.40 s |
| Reload a room: type | 1.11 s | 1.07 s |
| Open by link: read | 0.54 s | 0.62 s |
| Open by link: type | 1.28 s | 1.27 s |
| Open from the list: read | 0.46 s | 0.42 s |
| Open from the list: type | 1.18 s | 1.10 s |
| First visit ever, by a link: read | 0.74 s | 0.81 s |
| Open another file | 0.05 s | 0.05 s |
| Create a file | 0.41 s | 0.35 s |

Nowhere more than a tenth of a second apart. That's what repairing the simulation ([7.10](#710-the-simulation-that-was-too-good)) was good for: you can try an idea on a laptop, and trust the answer before anyone's page changes.

It also helps where we can't measure. For contests we only have these **simulated** numbers:

| | First release | Now |
|---|--:|--:|
| Contest: read the problem | 0.75 s | 0.84 s |
| Contest: type in the editor | 1.80 s | **1.41 s** |
| Contest: submit to verdict (SQL, 5 tests) | 1.33 s | **1.02 s** |

### 14.3 The server by itself

On one machine, without internet (**local**, 10 December):

| | |
|---|---|
| People typing in one file, a tenth of a CPU | 30 people: 95% of changes arrive within 62 to 89 ms |
| The same with one whole CPU | 30 people: 55 ms. 75 people: 231 ms |
| 30 people submit in a contest in the same second, judged by one runner | All 30 correct, half within 19.5 s, all within 23.7 s |
| An organizer ends a contest with 100 listeners | All 100 hear it, half within 16 ms, all within 89 ms |
| A restart with 20 or 30 people typing | Nothing lost |

These show that our own code is not what you wait for. More in [Load test](load-test.md).

### 14.4 Is it faster than other editors?

We don't know, and this page won't claim it. We haven't measured Google Docs, Replit, CodeSandbox or VS Code Live Share next to ours. They have large teams, and servers in many cities, so for someone near one of those servers, a trip takes 20 ms where ours takes 260. If a comparison matters to you, measure both from the same laptop on the same day.

What we can say:

- **Against ourselves**, it's 2.2 to 13 times faster than it was, measured on the live site.
- **For its hosting**, it does very well. When a trip takes 260 ms and you can read your code after about 0.4 s, there is almost nothing left but a single trip.
- **The ideas are the ones the big products use:** edits that merge, one call per page, starting early, showing text before the editor, pushing instead of asking. What they have in addition is servers close to you, and that's our next step ([17](#17-what-is-still-slow-and-what-comes-next)).

---

## 15. Decisions: chosen and rejected

A design is mostly a list of trade-offs. For each big decision: what else was possible, why we chose this, and what it costs us.

### 15.1 What we chose

| Decision | Instead of | Why | What it costs us |
|---|---|---|---|
| **One server process** | Several small services | Live documents are in its memory; no network between the parts; it fits a free plan | We can't just add a second server |
| **The server owns the document** | Browsers talking directly to each other | Someone must check roles and save, also when everyone has left | All typing goes through the server |
| **One Yjs document per workspace** | One per file | One connection, instant switching between files | More memory per room |
| **Files in Postgres** | A file storage service such as S3 | We already have Postgres, and a file and its metadata change together in one step | 2 MB per file |
| **The queue is a table** | Redis, RabbitMQ | A submission can't get lost between two systems ([8.1](#81-a-queue-in-one-statement)) | It isn't made for millions of jobs a day, which we don't have |
| **Signed tokens (JWT)** | Sessions in the database | No database question per request | A token can't be taken back before it expires (7 days) |
| **Messages say *what* changed** | Messages that carry all the data | One source of truth; missed messages don't matter | One more trip, except for verdicts |
| **Monaco** | CodeMirror 6 | People know it from VS Code | 0.9 MB, and all the work in chapter [11](#11-inside-the-browser) |
| **Plain-text calls** | A proxy that puts the page and the API on one address | It needs no new part and no new host | Our calls look unusual in the Network tab |
| **TypeScript everywhere, Go for the runner only** | Go or Rust for the server | The browser and the server share the document library. The sandbox needs Linux features that Go reaches easily | Two languages in one repository |
| **A real database in tests** | Fakes | The bugs we fear live in the database | Tests need Postgres and take a minute |

### 15.2 What we decided not to build

| Idea | Why not (yet) |
|---|---|
| Store every single edit, for a full history | It costs storage and CPU. We'd build it if saving whole files ever became too slow. The numbers don't show that |
| A document server in Rust | Only if the CPU per document becomes the limit. Today it's the distance |
| A search index | A workspace has at most 20 MB. Reading it takes milliseconds |
| Contest samples in the browser | A sample must behave exactly like the judge |
| Several servers | We don't need it yet, and it would make every live feature harder ([17](#17-what-is-still-slow-and-what-comes-next)) |

### 15.3 Measured, then rejected

**Prisma 7** promised less memory and a faster start. We upgraded, all tests passed, and then we measured at a tenth of a CPU:

| | Prisma 5 | Prisma 7 |
|---|---|---|
| Memory when idle | 40 MB | 56 to 59 MB |
| Time to start | 5.3 to 5.6 s | 9.5 to 10.2 s |
| Requests per second | 19 to 23 | 22 |

More memory, twice the start time, nothing gained. So we stayed with version 5. The lesson: **"newer" and "faster" are claims, and claims can be measured.**

### 15.4 Things we took back out

**The keep-alive ping.** For a few hours on 31 December, the server requested its own address every 10 minutes, so that Render wouldn't put it to sleep. It worked: after 18 quiet minutes, the first answer took 0.4 s instead of 12.4 s.

We removed it the same day. Sleeping is part of what the free plan is. Working around it isn't a fair way to use a free service, and an account in trouble would cost far more than a slow first visit. Instead:

- a real visitor's page starts waking the server the moment it opens, while they are still looking at the home page;
- the page says what's happening;
- the server starts quickly: about 5 seconds at a tenth of a CPU.

If the first visit ever has to be fast, the honest solution is Render's paid plan, which doesn't sleep.

---

## 16. When things go wrong

| What happens | What you notice | What the system does | Is typing lost? |
|---|---|---|---|
| Your internet drops | You can keep typing | Your browser keeps your changes, reconnects, and sends the difference | No |
| The database is slow or down | The unsaved dot stays | The server keeps your text in memory and on disk, and tries again: after 1, 2, 4… up to 30 s | No, unless the server also stops |
| The server restarts | A short pause | It saves everything before it stops. Your browser reconnects ([7.1](#71-half-the-typing-was-gone)) | No |
| The server crashes without warning | A short pause | Your browser still has your typing and hands it over when it reconnects | Only if everyone also closes the page before then: the last seconds |
| The server fell asleep | The first page waits, up to a minute | It wakes up. Files come back from Postgres | No |
| A new release | Usually nothing | Two servers for a minute ([7.4](#74-the-release-that-undid-the-last-minute)) | Only if someone reloads or reconnects just then, others keep typing in the same file, and the old server lives longer than 20 seconds ([7.11](#711-one-room-two-servers)) |
| You create a file at the moment of a release | It opens a little later than usual | Your page finds out that it's still connected to the old server, and the whole room moves to the new one ([7.11](#711-one-room-two-servers)) | No |
| You return with an old copy | Your text joins the current one, or the current one stays | [7.2](#72-the-laptop-that-slept) | In one rare case: several people return with typing in the same old copy |
| You're removed from a room while typing | A page that says so | Your connection is closed with a code your browser understands | Your last letters aren't accepted |
| A runner loses its connection while judging | The verdict takes longer | The submission goes back to the queue and keeps its place | |
| Wandbox doesn't answer | The verdict takes longer | Tries again after 3 and 15 seconds, then reports "the judge couldn't run it". That never counts against you | |
| A program or a query never ends | "Time limit exceeded" | It is stopped from outside: the kernel, a new thread, or a new worker | |
| Too many rooms at once | The room takes longer to open | Browsers retry by themselves. In our test, waiting rooms got in 2 seconds after places became free | |
| Your page is older than the server | Nothing | Old calls keep working | |
| Your page is newer than the server | "The server is being updated" for a few minutes | It falls back to ordinary calls where it can. That's why we always release the server first | |

---

## 17. What is still slow, and what comes next

**1. The distance.** This is the biggest remaining piece by far. Every trip is 260 ms, and every database trip 50 ms, because of *where* the free servers are. Moving the server and its database into the same region near the users would shrink nearly every number on this page. With a server 75 ms away and its database next to it, a request with one database trip would take about 80 ms instead of 310, and a WebSocket about 0.3 s instead of 1 s (calculated). It needs no code, only new free services in another region: the steps are in [Deployment](deployment.md#where-to-host). If only one thing can move, move the database next to the server.

**2. The first visit after a quiet time.** 12 seconds, up to a minute. That's the price of free hosting ([15.4](#154-things-we-took-back-out)).

**3. Typing waits for the WebSocket.** You can read after 0.4 s, but type only after 1.1 s, when the document has arrived. Sending the document itself with the first answer would fix that. It needs new rules for documents that nobody is connected to yet ([4](#4-opening-a-room-millisecond-by-millisecond)).

**4. One server.** At a tenth of a CPU it handled 30 people typing in one file, and 30 people in rooms of five (local; we didn't test more there). To go far beyond that, we'd need a second server, and with it:

- a rule for which workspace lives on which server, because a document can only be in one memory,
- a way for the servers to tell each other about events (Postgres can do that, or Redis),
- a disk that isn't wiped.

**5. A restart with 30 people in one file.** Nothing is lost, but on a tenth of a CPU the server is slow for a while as everyone comes back at once.

**6. Git history on the free plan.** Files survive a restart, commits don't. A permanent disk would fix it.

**7. The minute with two servers.** Someone who reloads or reconnects right after a release can be on another server than the rest of the room. If the old server lives longer than 20 seconds, typing can get lost ([7.11](#711-one-room-two-servers)). The old server should send its people over as soon as it notices that somebody else is saving the same file.

---

## 18. Reference: what each call costs

A call costs about **0.3 s** (the trip, and a little for the server) plus **50 ms for each database trip** that waits for another. We counted the trips by putting the database 100 ms away and timing every call.

| Call | When the app makes it | Database trips |
|---|---|--:|
| `GET /healthz` | A page opens | 0 |
| `POST /collab/rooms` | Creating a room | 2 |
| `POST /collab/rooms/:id/join` | Opening a room | 1 |
| `POST /git/enter/:id` | Opening an exam, or a room after being let in | 1 |
| `GET /git/tree/:id` | Somebody else changed the file tree | 0 |
| `GET /git/file/:id/*` | Downloading a file, the terminal's `cat` | 0 |
| `GET /git/search/:id` | Typing in the search panel | 0 |
| `POST /git/open/:id/*` | Opening a file that didn't come with the connection | 0 |
| `POST /git/file/:id/*` | Creating a file or folder | 1 |
| `PATCH /git/file/:id` | Renaming or moving | 3 |
| `DELETE /git/file/:id/*` | Deleting | 1 |
| `POST /git/flush/:id` | Ctrl+S | 0, plus 1 per file with unsaved changes |
| `POST /collab/rooms/:id/comments` | Posting a comment | 1 |
| `GET /sessions` | The room list | 1 |
| `PUT /sessions/:id` | 1.5 s after you open, close or switch tabs, if something changed | 2 |
| `GET /contests/resolve/:code` | The contest lobby reloads | 1 |
| `POST /contests/enter` | Opening a contest | 2 |
| `POST /contests/:id/submit` | Submitting | 2 |
| `GET /contests/:id/leaderboard` | Opening the leaderboard, or when it changed | 1 |
| `GET /exam/resolve/:code` | Opening an exam | 2 |
| `POST /exam/:id/join` | Once, when an exam starts. Nobody waits for it | 3 |

Zeros mean that the answer comes from the server's memory or disk. Once a workspace is in use, most file work never asks the database.

The first call of its kind after a restart costs one more trip, because the query has to be prepared.

All endpoints with their parameters are in the [API reference](api.md).

---

## 19. Glossary

| Word | Meaning |
|---|---|
| **Awareness** | Yjs's channel for things that aren't saved: names, colours, cursors |
| **bcrypt** | A way to store passwords that is slow on purpose, so guessing is slow too |
| **Binding** | The code that translates between Yjs and the Monaco editor |
| **Cache** | A copy kept close by, so you don't have to fetch it again |
| **CDN, edge** | Copies of files, or open connections to a server, kept in many cities. Yours is the nearest one |
| **Client** | The program in your browser. Also: one browser tab as seen by Yjs, with its own number |
| **Cold start** | The wait while a sleeping server starts |
| **CORS** | The browser's rules for calls from one site to another ([2.3](#23-cors-what-the-browser-really-does)) |
| **CRDT** | A data structure whose copies can be changed separately and always merge to the same result ([5](#5-yjs-from-the-inside)) |
| **Debounce** | Wait until things are quiet for a moment, then act once |
| **Fingerprint, hash** | A short value computed from a text. Same text, same fingerprint |
| **Flush** | Write what is waiting in memory to its permanent place now |
| **Heartbeat** | A regular "I'm still here" |
| **Index** | A sorted helper that lets a database find rows without reading them all |
| **JWT** | A signed text that says who you are ([3.2](#32-a-login-token-taken-apart)) |
| **Latency** | How long until the first byte arrives. Not the same as bandwidth ([2.1](#21-why-260-ms)) |
| **Lock** | "Only one at a time" |
| **Main thread** | The one thread that runs a page's code and draws it |
| **Migration** | One recorded change to the database's tables |
| **Model** | Monaco's word for the text of one open file |
| **Origin** | Protocol, host and port of a site together |
| **p95** | 95% of the measurements were at least this good. It shows the bad moments that an average hides |
| **Polling** | Asking again and again whether something changed |
| **Pool** | A few connections to the database that are kept open and shared |
| **Preflight** | The browser's question for permission before some cross-origin calls ([2.3](#23-cors-what-the-browser-really-does)) |
| **Push** | The server tells you, without being asked |
| **Round trip, trip** | A message there and its answer back |
| **Runner** | Our Go program that runs people's code in a sandbox |
| **Sandbox** | A closed-off place where a program can't do harm |
| **Session** | A room's saved tabs and settings |
| **Simple request** | A cross-origin request that needs no preflight |
| **State vector** | "How much I have from each client" ([5](#5-yjs-from-the-inside)) |
| **TLS** | The encryption behind `https` |
| **Transaction** | Several database changes that happen completely or not at all |
| **WebAssembly** | A format that lets browsers and Node run programs written in C and other languages, closed off from the rest |
| **WebSocket** | A connection that stays open, on which both sides can speak at any time ([2.5](#25-websockets-byte-by-byte)) |
| **Web Worker** | A second thread in the browser, without access to the page |
| **Workspace** | One folder of files with its live document: a room, a student's exam, or a participant's contest |
