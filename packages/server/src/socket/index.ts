import { Server } from 'http';
import { WebSocketServer } from 'ws';
import { setupWSConnection } from '../collab/yws';
import prisma from '../db';
import { verifyToken } from '../config/jwt';
import { metrics } from '../metrics';
import { initCollabPersistence, docNameFor, isLive } from '../collab/persistence';
import { isValidWorkspaceId } from '../services/WorkspaceStore';
import { phaseOf } from '../services/contest/access';
import { attachControl, attachDocSocket, documentAccess, mayListen } from '../collab/rooms';
import { armContestEnd, contestKey, examKey, registerDocSocket } from './registry';
import { attachEvents } from '../events/socket';
import { runnerHub, RUNNER_PATH } from '../services/execution/runnerHub';
import { attachRunSocket } from '../services/execution/runSocket';

const LOG_CONNECTIONS = (process.env.LOG_REQUESTS ?? (process.env.NODE_ENV === 'production' ? 'errors' : 'all')) === 'all';

// The largest message a client may send. A client reconnecting to a restarted server sends its whole document
// in one message, so this sits above the document size limit (DOC_MAX_CHARS, 12M characters).
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;

export const setupWebSocket = (server: Server) => {
    initCollabPersistence();
    const wss = new WebSocketServer({
        noServer: true,
        maxPayload: MAX_MESSAGE_BYTES,
        // Compress only large messages (a document's first sync, a big paste): keystrokes are a few bytes and
        // not worth the CPU. No context takeover keeps memory per connection small.
        perMessageDeflate: {
            threshold: 1024,
            zlibDeflateOptions: { level: 1, memLevel: 7 },
            serverNoContextTakeover: true,
            clientNoContextTakeover: true,
            serverMaxWindowBits: 10,
            concurrencyLimit: 2,
        },
    });

    wss.on('connection', (ws: any, req: any, socketConfig: any) => {
        const { docName, userId, isReadOnly, collab, kind, registryKey, events, run, opening } = socketConfig as any;
        metrics.wsOpened(kind);
        ws.on('close', () => metrics.wsClosed(kind));

        // "This changed" notifications for contest, exam and personal topics (events/socket.ts)
        if (events) {
            attachEvents(ws, events);
            return;
        }

        // The terminal's streamed, interactive runs (services/execution/runSocket.ts)
        if (run) {
            attachRunSocket(ws, run.userId);
            return;
        }

        // The control channel carries room events (who is here, requests, roles, comments), not the document
        if (collab?.control) {
            attachControl(ws, collab.roomId, collab.userId);
            return;
        }

        ws.userId = userId;
        // Read-only connections receive the document but their edits are dropped (collab/yws.ts checks
        // ws.readOnly on every message, so a role change or a block applies without reconnecting)
        ws.readOnly = !!isReadOnly;
        if (collab) attachDocSocket(ws, collab.roomId, collab.userId, !!isReadOnly);
        if (registryKey) registerDocSocket(registryKey, ws);
        setupWSConnection(ws, docName, opening);
    });

    server.on('upgrade', async (request, socket, head) => {
        // A refused connection is accepted and then closed with 4000 + the HTTP status (4401, 4403, 4404...).
        // Browsers can't read the status of a refused upgrade, so clients used to retry forever; a close code
        // they can see, and they stop.
        const refuse = (status: number, reason: string) => {
            wss.handleUpgrade(request, socket, head, ws => ws.close(4000 + status, reason));
        };
        try {
            const url = new URL(request.url || '', 'ws://localhost');
            // Runner agents prove themselves with their own token, not a user's (services/execution/runnerHub.ts)
            if (url.pathname === RUNNER_PATH) {
                runnerHub.handleUpgrade(request, socket, head);
                return;
            }
            const token = url.searchParams.get('token');

            if (!token) {
                console.error('[WS Upgrade] Missing token');
                return refuse(401, 'Unauthorized');
            }

            const decoded: any = verifyToken(token);

            // Get mode and IDs from query params (explicit) or fallback to URL path
            const mode = url.searchParams.get('mode');
            const pathRoomId = url.pathname.substring(1); // strip leading /

            // Each doc mirrors one workspace: ws-<workspaceId>, the same id the REST API uses
            let docName: string;
            let isReadOnly = false;
            let collab: { roomId: string; userId: string; control?: boolean } | undefined;
            let kind = 'collab';                    // for metrics
            let registryKey: string | undefined;    // exam/contest sockets a block or the contest end can reach
            // The page is opening the workspace, not reconnecting. Ignored for monitors, which only watch: opening
            // loads files into the document.
            const opening = url.searchParams.has('open') && !mode;

            // The events socket needs only the token; topics are authorized one by one when subscribed.
            // Checked before everything else: its path (/_/events) isn't a room id.
            if (mode === 'events') {
                const events = { id: String(decoded.id), role: decoded.role };
                wss.handleUpgrade(request, socket, head, ws => {
                    wss.emit('connection', ws, request, { kind: 'events', events });
                });
                return;
            }
            if (mode === 'run') {
                wss.handleUpgrade(request, socket, head, ws => {
                    wss.emit('connection', ws, request, { kind: 'run', run: { userId: String(decoded.id) } });
                });
                return;
            }

            if (mode === 'admin-monitor' || pathRoomId.startsWith('EX-')) {
                // Exam modes need the real user (role, exam session); collab only needs the token
                const [user, room] = await Promise.all([
                    prisma.user.findUnique({ where: { id: decoded.id } }),
                    mode === 'admin-monitor' ? null : prisma.room.findFirst({ where: { name: pathRoomId } }),
                ]);
                if (!user) {
                    return refuse(401, 'Unauthorized');
                }

                if (mode === 'admin-monitor') {
                    // ── ADMIN MONITOR: admin viewing a specific student's live doc ──
                    const examId = url.searchParams.get('examId');
                    const studentId = url.searchParams.get('studentId');

                    if (!examId || !studentId) {
                        return refuse(400, 'Bad Request');
                    }
                    if ((user as any).role !== 'ADMIN') {
                        return refuse(403, 'Forbidden');
                    }

                    // An exam can have several room codes; use the one the student is connected through
                    const rooms = await prisma.room.findMany({ where: { examId, type: 'EXAM' } });
                    const workspaceIds = rooms.filter(r => r.name).map(r => `${r.name}__${studentId}`);
                    if (workspaceIds.length === 0) {
                        return refuse(404, 'Not Found');
                    }
                    docName = docNameFor(workspaceIds.find(isLive) ?? workspaceIds[0]);
                    isReadOnly = true;
                    kind = 'admin-monitor';
                } else {
                    // ── EXAM mode: student or admin entering an exam room ──
                    if (!room || room.type !== 'EXAM') {
                        console.error(`[WS] Room not found or not EXAM: ${pathRoomId}`);
                        return refuse(404, 'Not Found');
                    }

                    const [exam, session] = await Promise.all([
                        prisma.exam.findUnique({ where: { id: room.examId as string } }),
                        prisma.examSession.findFirst({
                            orderBy: { startTime: 'asc' }, // a student can have duplicate sessions (no unique key); always use the oldest
                            where: { examId: room.examId as string, userId: user.id }
                        }),
                    ]);
                    if (!exam) {
                        return refuse(404, 'Not Found');
                    }

                    if ((user as any).role !== 'ADMIN') {
                        // Auto-create session if needed
                        if (!session) {
                            await prisma.examSession.create({
                                data: { examId: exam.id, userId: user.id, status: 'ACTIVE' }
                            });
                        } else if (session.status === 'REMOVED') {
                            return refuse(403, 'Forbidden');
                        } else if (session.isBlocked) {
                            // Still sees their code, can't change it until an admin unblocks them
                            isReadOnly = true;
                        }
                        registryKey = examKey(exam.id, user.id);
                    }

                    // Per-user isolation: each student (and the admin) gets their own workspace
                    docName = docNameFor(`${pathRoomId}__${user.id}`);
                    kind = 'exam';
                }
            } else if (mode === 'contest-monitor') {
                // ── CONTEST MONITOR: the organizer watching one participant's code (read-only) ──
                const contestId = url.searchParams.get('contestId');
                const participantId = url.searchParams.get('participantId');
                const contest = contestId ? await prisma.contest.findUnique({ where: { id: contestId } }) : null;
                if (!contest || !participantId) {
                    return refuse(404, 'Not Found');
                }
                if (contest.ownerId !== decoded.id) {
                    return refuse(403, 'Forbidden');
                }
                docName = docNameFor(`${contest.code}__${participantId}`);
                isReadOnly = true;
                kind = 'contest-monitor';
            } else if (pathRoomId.startsWith('CT-')) {
                // ── CONTEST: a participant's own workspace; editable only while the contest is live ──
                const [contest, participant] = await Promise.all([
                    prisma.contest.findUnique({ where: { code: pathRoomId } }),
                    prisma.contestParticipant.findFirst({ where: { userId: String(decoded.id), contest: { code: pathRoomId } } }),
                ]);
                if (!contest) {
                    return refuse(404, 'Not Found');
                }
                const phase = phaseOf(contest);
                if (contest.ownerId !== decoded.id) {
                    const allowed = participant
                        && (phase === 'LIVE' ? participant.status === 'ACTIVE' : phase === 'ENDED' && participant.status !== 'REMOVED');
                    if (!allowed) {
                        return refuse(403, 'Forbidden');
                    }
                    isReadOnly = phase === 'ENDED';
                    registryKey = contestKey(contest.id, String(decoded.id));
                    // Open documents become read-only the moment the contest ends
                    if (phase === 'LIVE') armContestEnd(contest.id, contest.endsAt);
                }
                docName = docNameFor(`${contest.code}__${decoded.id}`);
                kind = 'contest';
            } else {
                // ── COLLAB mode: shared workspace per room; guests are allowed ──
                // (ex-/ct- in any case are reserved so a collab room can't alias an exam or contest workspace)
                if (!isValidWorkspaceId(pathRoomId) || /^(ex|ct)-/i.test(pathRoomId)) {
                    return refuse(400, 'Bad Request');
                }
                docName = docNameFor(pathRoomId);

                // Rooms that have been set up admit only people who were let in, and only editors may change the doc.
                // A room nobody has set up yet has no rules and stays open.
                const userId = String(decoded.id);
                if (mode === 'collab-control') {
                    if (!(await mayListen(pathRoomId, userId))) {
                        return refuse(403, 'Forbidden');
                    }
                    collab = { roomId: pathRoomId, userId, control: true };
                    kind = 'collab-control';
                } else {
                    const access = await documentAccess(pathRoomId, userId);
                    if (access && !access.allowed) {
                        return refuse(403, 'Forbidden');
                    }
                    isReadOnly = !!access?.readOnly;
                    // Registered even if nobody has set the room up yet: once someone does, its roles apply here too
                    collab = { roomId: pathRoomId, userId };
                }
            }

            if (LOG_CONNECTIONS) {
                console.log(`[WS] user=${decoded.username} role=${decoded.role || 'GUEST'} path=${pathRoomId} mode=${mode || 'normal'} → doc="${docName}" readOnly=${isReadOnly}`);
            }

            wss.handleUpgrade(request, socket, head, (ws) => {
                wss.emit('connection', ws, request, { docName, userId: String(decoded.id), isReadOnly, collab, kind, registryKey, opening });
            });
        } catch (err: any) {
            console.error('[WS Upgrade] Error:', err.message);
            refuse(401, 'Unauthorized');
        }
    });

    console.log('WebSocket Server Initialized for Dual Mode');
};
