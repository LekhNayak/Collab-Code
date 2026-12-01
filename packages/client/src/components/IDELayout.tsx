import { useState, useCallback, useEffect, useRef, useMemo, lazy, Suspense } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import type * as Y from 'yjs';
import { motion } from 'framer-motion';
import Modal from './ui/Modal';
import {
    Files,
    Search,
    GitBranch,
    PanelBottomOpen,
    PanelBottomClose,
    Maximize2,
    Minimize2,
    Users,
    Share2,
    Copy,
    FilePlus2,
    FolderPlus,
    Plus,
    X,
    Puzzle,
    Upload,
    FolderArchive,
    Download, // Added Download icon
    LogOut,
    Lock,
    ShieldOff,
    MessageSquare,
} from 'lucide-react';
import FileExplorer, { type FileNode } from './FileExplorer';
import IconTile from './ui/IconTile';
import ThemeToggle from './ThemeToggle';
import Button from './ui/Button';
import EditorTabs, { type TabInfo } from './EditorTabs';
import { getLanguageFromFilename } from '../editorLanguages';
import { createCursorStore } from '../cursorStore';
import { useEventTopic } from '../events';
import StatusBar from './StatusBar';
import SearchPanel from './SearchPanel';
import Terminal from './Terminal';
import GitPanel from './GitPanel';
import ExtensionPanel from './ExtensionPanel';
import UserPresence from './UserPresence';
import RoomGate from './RoomGate';
import RoomMembers from './RoomMembers';
import CommentsPanel from './CommentsPanel';
import { useRoomAccess } from '../collab/useRoomAccess';
import { ROLE_LABEL } from '../roomApi';
import { useDialog } from '../contexts/dialog';
import { useCollabWorkspace, useDirtyPaths, useOnlineCount, useTreeChanges, openCollabFile } from '../collab/useCollabWorkspace';
import { getTokenUser } from '../auth';
import { recordRecent } from '../recent';
import { useProctoring } from '../hooks/useProctoring';
import { useToast } from '../contexts/toast';
import ProctoringOverlay from './ProctoringOverlay';
import { getFileTree, readFile, flushWorkspace, initWorkspace, createFile as apiCreateFile, moveFile as apiMoveFile, deleteFile as apiDeleteFile, getSession, saveSession, createSession, getExtensions, uploadZip, uploadFolder, joinExam, downloadWorkspace, resolveExamRoom, sendTabSwitch, sendFullscreenExit, sendExamAlert, getMyExamSession, type SessionInfo, type ExtensionInfo, type ExamRoom } from '../api';
import '../ide.css';

type SidebarPanel = 'explorer' | 'search' | 'git' | 'users' | 'comments' | 'extensions';

// Monaco is several MB. The room gate, file tree and panels render without it; the editor chunk starts
// downloading as soon as the IDE mounts (see the prefetch below) and appears when a file is open.
const loadEditor = () => import('./Editor');
const CodeEditor = lazy(loadEditor);

// Bottom panel height limits, for dragging, the keyboard and maximize
const PANEL_MIN = 100;
const PANEL_MAX = 600;

export default function IDELayout({ isExamMode: manualExamMode }: { isExamMode?: boolean }) {
    const { roomId } = useParams<{ roomId?: string }>();
    const navigate = useNavigate();
    const username = localStorage.getItem('collab-username') || 'Anonymous';

    const isExamMode = manualExamMode || (roomId && roomId.startsWith('EX-'));
    const [roomBlocked, setRoomBlocked] = useState(false);
    const [roomBlockReason, setRoomBlockReason] = useState('');
    const roomBlockedRef = useRef(roomBlocked);
    useEffect(() => { roomBlockedRef.current = roomBlocked; }, [roomBlocked]);
    const [editorAlert, setEditorAlert] = useState<string | null>(null);

    // User ID from the JWT, for per-student workspace isolation
    const currentUserId = getTokenUser()?.id ?? null;

    // In exam mode, workspace must be isolated per student
    // Each student gets their own workspace: EX-a1b2c3d4__userId
    const workspaceId = isExamMode && roomId && currentUserId
        ? `${roomId}__${currentUserId}`
        : (roomId || 'default');

    // Where this person stands in a collab room: waiting to be let in, inside with a role, or removed.
    // Exams and the room-less editor have no such rules ('off').
    const toast = useToast();
    const access = useRoomAccess(roomId, username, !!roomId && !isExamMode);
    const roomReady = access.status === 'off' || access.status === 'active';
    const readOnly = !access.canWrite;
    const canWriteRef = useRef(access.canWrite);
    useEffect(() => { canWriteRef.current = access.canWrite; }, [access.canWrite]);
    const dialog = useDialog();

    // Shared editor doc for this workspace: one WebSocket for the whole session, file contents
    // loaded and autosaved by the server. It only connects once the person is inside the room.
    const collab = useCollabWorkspace(roomId, { name: username, id: currentUserId }, !roomBlocked && roomReady);

    // Moving between read-only and editing changes which of this client's updates the server accepts. Reconnecting the
    // document socket re-syncs both sides, so edits dropped while read-only can't leave later ones stuck.
    // Only while still inside: when someone is removed, write access also flips, but their connection is being torn
    // down, and reconnecting it would bring back a provider that is no longer in use.
    const wasWriter = useRef(access.canWrite);
    useEffect(() => {
        if (wasWriter.current === access.canWrite) return;
        wasWriter.current = access.canWrite;
        if (access.status !== 'active') return;
        collab?.provider.disconnect();
        collab?.provider.connect();
    }, [access.canWrite, access.status, collab]);

    // Tell owners and co-owners when someone asks to join
    const waitingCount = access.state?.members.filter(m => m.status === 'PENDING').length ?? 0;
    const lastWaiting = useRef(0);
    useEffect(() => {
        if (access.canManage && waitingCount > lastWaiting.current) {
            toast.info('Someone wants to join', 'Open Collaborators to let them in.');
        }
        lastWaiting.current = waitingCount;
    }, [waitingCount, access.canManage, toast]);

    const [activePanel, setActivePanel] = useState<SidebarPanel>('explorer');
    const [sidebarVisible, setSidebarVisible] = useState(true);
    const [tabs, setTabs] = useState<TabInfo[]>([]);
    const [activeTab, setActiveTab] = useState<string>('');
    const [panelOpen, setPanelOpen] = useState(false);
    const [panelHeight, setPanelHeight] = useState(200);
    // Cursor position lives outside React state: only the status bar subscribes to it
    const cursorStore = useMemo(createCursorStore, []);
    const handleCursorChange = useCallback((line: number, column: number) => cursorStore.set(line, column), [cursorStore]);
    useEffect(() => {
        void loadEditor(); // fetch Monaco in parallel with the room/tree requests
    }, []);
    const [copied, setCopied] = useState(false);
    const [files, setFiles] = useState<FileNode[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [creatingFile, setCreatingFile] = useState<'file' | 'folder' | null>(null);
    const [newFileName, setNewFileName] = useState('');

    const [resolvedExamId, setResolvedExamId] = useState<string | null>(null);

    const [examData, setExamData] = useState<ExamRoom | null>(null);
    const [timeLeft, setTimeLeft] = useState<string>('');
    // Spoken at a few milestones only; the visible clock ticks every second and is not a live region
    const [timeNotice, setTimeNotice] = useState('');
    const lastTimeNotice = useRef<number | null>(null);

    // Session & Extensions state
    const [sessionData, setSessionData] = useState<SessionInfo | null>(null);
    const [allExtensions, setAllExtensions] = useState<ExtensionInfo[]>([]);
    const sessionSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

    // Files that couldn't be opened (binary, too large, missing...), shown in place of the editor
    const [openErrors, setOpenErrors] = useState<Record<string, string>>({});
    // Bumped when files are added to / removed from the shared doc, so the active file re-renders
    const [filesVersion, setFilesVersion] = useState(0);
    // Paths this client is renaming; their tabs follow the rename instead of closing
    const movingPaths = useRef(new Set<string>());
    // Files currently being loaded into the shared doc, per workspace connection
    const loadingFiles = useRef<{ collab: typeof collab; paths: Set<string> }>({ collab: null, paths: new Set() });

    // Resolve exam room code -> exam metadata
    useEffect(() => {
        if (isExamMode && roomId && roomId.startsWith('EX-')) {
            resolveExamRoom(roomId)
                .then(({ exam }) => {
                    setResolvedExamId(exam.id);
                    setExamData(exam);
                })
                .catch(err => {
                    console.error('Failed to resolve exam room:', err);
                    setRoomBlocked(true);
                    setRoomBlockReason('This exam room code is invalid or does not exist in the system.');
                });
        }
    }, [isExamMode, roomId]);

    // Timer logic
    useEffect(() => {
        if (!examData || !examData.endTime) return;

        const updateTimer = () => {
            const end = new Date(examData.endTime!).getTime();
            const now = Date.now();
            const diff = end - now;

            if (diff <= 0) {
                setTimeLeft('00:00:00 - Time is up!');
                if (lastTimeNotice.current !== 0) {
                    lastTimeNotice.current = 0;
                    setTimeNotice('Time is up.');
                }
                if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
                return;
            }

            // Milestones at 30, 10, 5 and 1 minute(s) left; one already passed when the page loaded isn't spoken
            const minutesLeft = Math.ceil(diff / 60000);
            const milestone = [1, 5, 10, 30].find(m => minutesLeft <= m) ?? Infinity;
            if (lastTimeNotice.current === null) {
                lastTimeNotice.current = milestone;
            } else if (milestone < lastTimeNotice.current) {
                lastTimeNotice.current = milestone;
                setTimeNotice(`${milestone} minute${milestone === 1 ? '' : 's'} left in the exam.`);
            }

            const hours = Math.floor(diff / (1000 * 60 * 60));
            const mins = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
            const secs = Math.floor((diff % (1000 * 60)) / 1000);

            setTimeLeft(`${hours.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`);
        };

        updateTimer();
        const interval = setInterval(updateTimer, 1000);
        return () => clearInterval(interval);
    }, [examData]);

    // An admin's block, unblock or removal reaches the student right away (before, only on their next tab
    // switch or reload). Unblocking reloads the page: the exam starts again on a fresh connection.
    useEventTopic(isExamMode && resolvedExamId ? 'user' : null, data => {
        if (data?.type !== 'exam-status' || data.examId !== resolvedExamId) return;
        if (data.blocked) {
            setRoomBlocked(true);
            setRoomBlockReason(data.removed
                ? 'You have been removed from this exam.'
                : data.reason || 'You are blocked from this exam.');
        } else if (roomBlockedRef.current) {
            window.location.reload();
        }
    });

    // Exit fullscreen whenever the student is kicked/blocked or leaves exam
    useEffect(() => {
        if (roomBlocked && document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
        }
    }, [roomBlocked]);

    // Notify backend when student joins exam
    useEffect(() => {
        if (isExamMode && resolvedExamId) {
            joinExam(resolvedExamId).catch(err => console.error('Failed to log join event:', err));
        }
    }, [isExamMode, resolvedExamId]);

    // Anti-cheat restrictions (copy-paste + tab-switch + fullscreen + keyboard blocking)
    const proctoring = useProctoring({
        enabled: !!isExamMode && !!resolvedExamId && !roomBlocked,
        sessionKey: resolvedExamId,
        adapter: {
            tabSwitch: async () => {
                const data = await sendTabSwitch(resolvedExamId!);
                if (!data.session) return null;
                return {
                    blocked: !!data.session.isBlocked,
                    count: data.session.tabSwitchCount,
                    reason: 'You have been blocked from the exam for exceeding the maximum allowed tab switches (3).',
                };
            },
            fullscreenExit: () => sendFullscreenExit(resolvedExamId!),
            clipboard: (_kind, length, sample) => sendExamAlert(resolvedExamId!, length, sample),
            status: async () => {
                const data = await getMyExamSession(resolvedExamId!);
                return { blocked: !!data?.isBlocked, reason: data?.blockedReason || 'You are blocked from this exam.' };
            },
        },
        onBlocked: (reason) => {
            setRoomBlocked(true);
            setRoomBlockReason(reason || 'You are blocked from this exam.');
        },
    });


    // ── Room Type Validation Guard ──
    useEffect(() => {
        if (!roomId) return;

        // Enforce prefix-based access at the routing level
        if (isExamMode && !roomId.startsWith('EX-')) {
            setRoomBlocked(true);
            setRoomBlockReason('This is not a valid Exam room code. Exam codes start with EX-.');
            return;
        }
        if (!isExamMode && roomId.startsWith('EX-')) {
            setRoomBlocked(true);
            setRoomBlockReason('Cannot open an Exam room in Collaboration mode. Go to the Hub and select "Take an Exam".');
            return;
        }
    }, [roomId, isExamMode]);

    // Multi-terminal state
    const [terminals, setTerminals] = useState([{ id: 'term-1', label: 'Terminal 1' }]);
    const [activeTerminal, setActiveTerminal] = useState('term-1');
    const terminalCounter = useRef(1);

    // Upload state
    const [uploadMenuOpen, setUploadMenuOpen] = useState(false);
    const [uploadStatus, setUploadStatus] = useState<{ type: 'uploading' | 'success' | 'error'; message: string } | null>(null);
    const uploadMenuRef = useRef<HTMLDivElement>(null);
    const zipInputRef = useRef<HTMLInputElement>(null);
    const folderInputRef = useRef<HTMLInputElement>(null);

    // Drag resize refs
    const isDraggingPanel = useRef(false);
    const dragStartY = useRef(0);
    const dragStartHeight = useRef(0);

    // Panel drag resize handlers
    const handlePanelDragStart = useCallback((e: React.MouseEvent) => {
        e.preventDefault();
        isDraggingPanel.current = true;
        dragStartY.current = e.clientY;
        dragStartHeight.current = panelHeight;

        const handleMouseMove = (ev: MouseEvent) => {
            if (!isDraggingPanel.current) return;
            const delta = dragStartY.current - ev.clientY;
            const newHeight = Math.max(PANEL_MIN, Math.min(PANEL_MAX, dragStartHeight.current + delta));
            setPanelHeight(newHeight);
        };

        const handleMouseUp = () => {
            isDraggingPanel.current = false;
            document.removeEventListener('mousemove', handleMouseMove);
            document.removeEventListener('mouseup', handleMouseUp);
            document.body.style.userSelect = '';
            document.body.style.cursor = '';
        };

        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'ns-resize';
        document.addEventListener('mousemove', handleMouseMove);
        document.addEventListener('mouseup', handleMouseUp);
    }, [panelHeight]);

    const addTerminal = useCallback(() => {
        terminalCounter.current += 1;
        const id = `term-${terminalCounter.current}`;
        setTerminals(prev => [...prev, { id, label: `Terminal ${terminalCounter.current}` }]);
        setActiveTerminal(id);
    }, []);

    const closeTerminal = useCallback((id: string) => {
        setTerminals(prev => {
            const next = prev.filter(t => t.id !== id);
            if (next.length === 0) {
                setPanelOpen(false);
                return prev;
            }
            if (activeTerminal === id) {
                setActiveTerminal(next[next.length - 1].id);
            }
            return next;
        });
    }, [activeTerminal]);

    // Load file tree from backend
    useEffect(() => {
        if (!roomReady) return;
        const loadFileTree = async () => {
            setLoading(true);
            setError('');
            try {
                // Initialize workspace if needed (that writes, so people who can only read leave it to someone who can)
                if (canWriteRef.current) await initWorkspace(workspaceId);
                const tree = await getFileTree(workspaceId);
                // Map backend format to FileNode format
                const mapTree = (nodes: any[]): FileNode[] =>
                    nodes.map((n: any) => ({
                        name: n.name,
                        path: n.path,
                        type: n.type === 'directory' ? 'folder' : 'file',
                        children: n.children ? mapTree(n.children) : undefined,
                    }));
                setFiles(mapTree(tree));
            } catch (err: any) {
                console.error('Failed to load file tree:', err);
                setError(err.message || 'Failed to load files');
            } finally {
                setLoading(false);
            }
        };
        loadFileTree();
    }, [workspaceId, roomReady]);

    // Load session data + extensions on mount
    useEffect(() => {
        if (!roomReady) return;
        const loadSession = async () => {
            // Load extensions registry first
            let extsList: ExtensionInfo[] = [];
            try {
                extsList = await getExtensions();
                setAllExtensions(extsList);
            } catch {
                // extensions endpoint may not be ready yet
            }

            // Load or auto-create session
            let session: SessionInfo | null = null;
            try {
                session = await getSession(workspaceId);
            } catch {
                // Session doesn't exist yet — auto-create one
                try {
                    session = await createSession(
                        `Session ${new Date().toLocaleDateString()}`,
                        workspaceId,
                        workspaceId,
                        username
                    );
                } catch {
                    // silent
                }
            }

            if (session) {
                setSessionData(session);
                applyThemeFromSession(session, extsList);

                // Restore previously open tabs; their contents stream in through the shared doc
                if (session.openTabs && session.openTabs.length > 0) {
                    const restoredTabs: TabInfo[] = session.openTabs.map(path => ({
                        path,
                        name: path.split('/').pop() || path,
                        language: getLanguageFromFilename(path.split('/').pop() || ''),
                    }));

                    setTabs(restoredTabs);
                    const savedActive = session.activeTab && session.openTabs.includes(session.activeTab)
                        ? session.activeTab
                        : restoredTabs[0].path;
                    setActiveTab(savedActive);
                }
            }
        };
        loadSession();
    }, [workspaceId, username, roomReady]);

    // Remember this room for the Hub's "Jump back in" list (collab rooms only, not exams)
    const sessionName = sessionData?.name;
    useEffect(() => {
        if (isExamMode || !roomId) return;
        recordRecent({ kind: 'room', id: roomId, title: sessionName || roomId });
    }, [isExamMode, roomId, sessionName]);

    // Auto-save session state (open tabs, active tab) shortly after it changes, so a reload
    // reopens what you were looking at. Typing doesn't change tabs, so this stays infrequent.
    useEffect(() => {
        if (!sessionData) return;
        if (sessionSaveTimer.current) clearTimeout(sessionSaveTimer.current);
        sessionSaveTimer.current = setTimeout(async () => {
            try {
                await saveSession(workspaceId, {
                    openTabs: tabs.map(t => t.path),
                    activeTab,
                });
            } catch {
                // silent
            }
        }, 1500);
        return () => {
            if (sessionSaveTimer.current) clearTimeout(sessionSaveTimer.current);
        };
    }, [tabs, activeTab, workspaceId, sessionData]);

    // Close tabs for these paths (and anything under them), moving focus like handleTabClose does
    const closeTabs = useCallback((paths: string[]) => {
        const isClosed = (p: string) => paths.some(x => p === x || p.startsWith(x + '/'));
        setTabs(prev => {
            const next = prev.filter(t => !isClosed(t.path));
            if (next.length === prev.length) return prev;
            setActiveTab(active => (isClosed(active) ? (next.length > 0 ? next[next.length - 1].path : '') : active));
            return next;
        });
    }, []);

    // Track files entering/leaving the shared doc. A file removed by the server (deleted or
    // renamed, possibly by a collaborator) closes its tab.
    useEffect(() => {
        if (!collab) return;
        const onFilesChange = (event: Y.YMapEvent<Y.Text>) => {
            const removed: string[] = [];
            event.changes.keys.forEach((change, key) => {
                if (change.action === 'delete') removed.push(key);
            });
            const moving = [...movingPaths.current];
            const closed = removed.filter(p => !moving.some(m => p === m || p.startsWith(m + '/')));
            if (closed.length > 0) closeTabs(closed);
            setFilesVersion(v => v + 1);
        };
        collab.files.observe(onFilesChange);
        return () => collab.files.unobserve(onFilesChange);
    }, [collab, closeTabs]);

    // Load open tabs into the shared doc, active tab first. Instant when anyone already opened the
    // file this session; otherwise the server reads it from disk once.
    useEffect(() => {
        if (!collab) return;
        if (loadingFiles.current.collab !== collab) loadingFiles.current = { collab, paths: new Set() };
        const loading = loadingFiles.current.paths;
        tabs.map(t => t.path)
            .filter(p => !collab.files.has(p) && !loading.has(p) && !(p in openErrors))
            .sort((a, b) => Number(b === activeTab) - Number(a === activeTab))
            .forEach(p => {
                loading.add(p);
                openCollabFile(collab, workspaceId, p)
                    .catch((err: Error) => {
                        if (loadingFiles.current.collab === collab) setOpenErrors(prev => ({ ...prev, [p]: err.message }));
                    })
                    .finally(() => loading.delete(p));
            });
    }, [collab, tabs, activeTab, workspaceId, openErrors, filesVersion]);

    // Apply theme from installed theme extensions — takes extensions list as param to avoid stale closure
    const applyThemeFromSession = useCallback((session: SessionInfo, extsList?: ExtensionInfo[]) => {
        const themeExt = session.extensions.find(e => e.extensionId.startsWith('theme-'));
        if (!themeExt) {
            // Reset to defaults when no theme is installed
            const root = document.documentElement;
            root.style.removeProperty('--bg-primary');
            root.style.removeProperty('--bg-secondary');
            root.style.removeProperty('--bg-elevated');
            root.style.removeProperty('--bg-active');
            root.style.removeProperty('--text-primary');
            root.style.removeProperty('--text-secondary');
            root.style.removeProperty('--text-muted');
            root.style.removeProperty('--accent-primary');
            root.style.removeProperty('--accent-primary-rgb');
            root.style.removeProperty('--accent-secondary');
            root.style.removeProperty('--accent-error');
            root.style.removeProperty('--border-subtle');
            return;
        }
        // Use passed list or fall back to state
        const list = extsList || allExtensions;
        const ext = list.find(e => e.id === themeExt.extensionId);
        const config = ext?.config || themeExt.config;
        if (!config) return;
        const root = document.documentElement;
        if (config.bgPrimary) root.style.setProperty('--bg-primary', config.bgPrimary);
        if (config.bgSecondary) root.style.setProperty('--bg-secondary', config.bgSecondary);
        if (config.bgElevated) root.style.setProperty('--bg-elevated', config.bgElevated);
        if (config.bgActive) root.style.setProperty('--bg-active', config.bgActive);
        if (config.textPrimary) root.style.setProperty('--text-primary', config.textPrimary);
        if (config.textSecondary) root.style.setProperty('--text-secondary', config.textSecondary);
        if (config.textMuted) root.style.setProperty('--text-muted', config.textMuted);
        if (config.accentPrimary) {
            root.style.setProperty('--accent-primary', config.accentPrimary);
            // The tinted fills (rgba(var(--accent-primary-rgb), .1)) follow the theme's accent
            const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(config.accentPrimary);
            if (hex) root.style.setProperty('--accent-primary-rgb', hex.slice(1).map(h => parseInt(h, 16)).join(', '));
        }
        if (config.accentSecondary) root.style.setProperty('--accent-secondary', config.accentSecondary);
        if (config.accentError) root.style.setProperty('--accent-error', config.accentError);
        if (config.borderSubtle) root.style.setProperty('--border-subtle', config.borderSubtle);
    }, [allExtensions]);

    // Handle extension install/uninstall callback
    const handleExtensionChange = useCallback((updatedSession: SessionInfo) => {
        setSessionData(updatedSession);
        applyThemeFromSession(updatedSession);
    }, [applyThemeFromSession]);

    const fetchTree = useCallback(async () => {
        try {
            const tree = await getFileTree(workspaceId);
            const mapTree = (nodes: any[]): FileNode[] =>
                nodes.map((n: any) => ({
                    name: n.name,
                    path: n.path,
                    type: n.type === 'directory' ? 'folder' : 'file',
                    children: n.children ? mapTree(n.children) : undefined,
                }));
            setFiles(mapTree(tree));
        } catch (err) {
            console.error('Failed to refresh tree:', err);
        }
    }, [workspaceId]);

    // One tree request at a time: calls made while one is running share it, plus one more fetch afterwards
    // (the running one may have started before their change). Awaiting it means the tree includes the change.
    const treeFetch = useRef<{ running: Promise<void> | null; again: boolean; lastStart: number }>({ running: null, again: false, lastStart: 0 });
    const refreshTree = useCallback((): Promise<void> => {
        const state = treeFetch.current;
        if (state.running) {
            state.again = true;
            return state.running;
        }
        state.running = (async () => {
            do {
                state.again = false;
                state.lastStart = Date.now();
                await fetchTree();
            } while (state.again);
            state.running = null;
        })();
        return state.running;
    }, [fetchTree]);

    // Other people's file changes show up here without a reload, and so does the head count in the status bar.
    // Our own changes are announced too; skip those when a fetch started after the announcement (it has them).
    useTreeChanges(collab, announcedAt => {
        if (treeFetch.current.lastStart >= announcedAt) return;
        void refreshTree();
    });
    const onlineCount = useOnlineCount(collab);

    const handleCreateFile = useCallback(async (name: string, isFolder: boolean) => {
        if (!name.trim()) return;
        try {
            const path = '/' + name.trim();
            await apiCreateFile(workspaceId, path, isFolder);
            await refreshTree();
            setCreatingFile(null);
            setNewFileName('');
            // Auto-open the new file
            if (!isFolder) {
                const lang = getLanguageFromFilename(name);
                setTabs(prev => [...prev, { path, name: name.trim(), language: lang }]);
                setActiveTab(path);
            }
            toast.success(isFolder ? 'Folder created' : 'File created', path);
        } catch (err: any) {
            console.error('Failed to create:', err);
            toast.error(`Could not create ${name.trim()}`, err.message);
        }
    }, [workspaceId, refreshTree, toast]);

    const handleNestedCreateFile = useCallback(async (parentPath: string, name: string, isFolder: boolean) => {
        if (!name.trim()) return;
        try {
            const fullPath = parentPath === '/' ? `/${name.trim()}` : `${parentPath}/${name.trim()}`;
            await apiCreateFile(workspaceId, fullPath, isFolder);
            await refreshTree();
            if (!isFolder) {
                const lang = getLanguageFromFilename(name);
                setTabs(prev => [...prev, { path: fullPath, name: name.trim(), language: lang }]);
                setActiveTab(fullPath);
            }
            toast.success(isFolder ? 'Folder created' : 'File created', fullPath);
        } catch (err: any) {
            console.error('Failed to create:', err);
            toast.error(`Could not create ${name.trim()}`, err.message);
        }
    }, [workspaceId, refreshTree, toast]);

    const handleDownloadFile = useCallback(async (path?: string) => {
        try {
            await downloadWorkspace(workspaceId, path);
        } catch (err: any) {
            toast.error('Download failed', err.message);
        }
    }, [workspaceId, toast]);

    const handleMoveFile = useCallback(async (oldPath: string, newPath: string) => {
        movingPaths.current.add(oldPath);
        try {
            await apiMoveFile(workspaceId, oldPath, newPath);
            await refreshTree();
            // Update tabs if the moved file was open (they re-open from the new path)
            setTabs(prev => prev.map(t => {
                if (t.path === oldPath || t.path.startsWith(oldPath + '/')) {
                    const relativePart = t.path.slice(oldPath.length);
                    const updatedPath = newPath + relativePart;
                    const updatedName = updatedPath.split('/').pop() || t.name;
                    return { ...t, path: updatedPath, name: updatedName, language: getLanguageFromFilename(updatedName) };
                }
                return t;
            }));
            setActiveTab(prev => {
                if (prev === oldPath) return newPath;
                if (prev.startsWith(oldPath + '/')) return newPath + prev.slice(oldPath.length);
                return prev;
            });
            const parent = (p: string) => p.slice(0, p.lastIndexOf('/'));
            const renamed = parent(oldPath) === parent(newPath);
            toast.success(renamed ? 'Renamed' : 'Moved', `${oldPath.split('/').pop()} → ${renamed ? newPath.split('/').pop() : newPath}`);
        } catch (err: any) {
            console.error('Failed to move:', err);
            toast.error(`Could not move ${oldPath.split('/').pop()}`, err.message);
        } finally {
            movingPaths.current.delete(oldPath);
        }
    }, [workspaceId, refreshTree, toast]);

    const handleDeleteFile = useCallback(async (path: string) => {
        try {
            await apiDeleteFile(workspaceId, path);
            await refreshTree();
            // Close tab if open
            closeTabs([path]);
            toast.success(`Deleted ${path.split('/').pop()}`, path);
        } catch (err: any) {
            console.error('Failed to delete:', err);
            toast.error(`Could not delete ${path.split('/').pop()}`, err.message);
        }
    }, [workspaceId, refreshTree, closeTabs, toast]);

    const handleRenameFile = useCallback(async (oldPath: string, newName: string) => {
        const parentDir = oldPath.substring(0, oldPath.lastIndexOf('/'));
        const newPath = parentDir ? `${parentDir}/${newName}` : `/${newName}`;
        await handleMoveFile(oldPath, newPath);
    }, [handleMoveFile]);

    // Close upload menu when clicking outside
    useEffect(() => {
        const handleClick = (e: MouseEvent) => {
            if (uploadMenuRef.current && !uploadMenuRef.current.contains(e.target as Node)) {
                setUploadMenuOpen(false);
            }
        };
        if (uploadMenuOpen) {
            document.addEventListener('mousedown', handleClick);
            return () => document.removeEventListener('mousedown', handleClick);
        }
    }, [uploadMenuOpen]);

    const handleUploadZip = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        e.target.value = '';
        setUploadMenuOpen(false);
        setUploadStatus({ type: 'uploading', message: 'Uploading ZIP...' });
        try {
            const result = await uploadZip(workspaceId, file);
            await refreshTree();
            toast.success('ZIP uploaded', `${result.uploaded} files extracted from ${file.name}`);
        } catch (err: any) {
            toast.error('ZIP upload failed', err.message);
        } finally {
            setUploadStatus(null);
        }
    }, [workspaceId, refreshTree, toast]);

    const handleUploadFolder = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
        const files = e.target.files;
        if (!files || files.length === 0) return;
        e.target.value = '';
        setUploadMenuOpen(false);
        setUploadStatus({ type: 'uploading', message: `Uploading ${files.length} files...` });
        try {
            const result = await uploadFolder(workspaceId, files);
            await refreshTree();
            toast.success('Folder uploaded', `${result.uploaded} files uploaded`);
        } catch (err: any) {
            toast.error('Folder upload failed', err.message);
        } finally {
            setUploadStatus(null);
        }
    }, [workspaceId, refreshTree, toast]);

    // ---- Terminal file-system callbacks ----
    const flattenTree = useCallback((nodes: FileNode[], result: { name: string; path: string; type: string }[] = []) => {
        for (const n of nodes) {
            result.push({ name: n.name, path: n.path, type: n.type });
            if (n.children) flattenTree(n.children, result);
        }
        return result;
    }, []);

    const terminalCreateFile = useCallback(async (path: string, isFolder: boolean) => {
        await apiCreateFile(workspaceId, path, isFolder);
        await refreshTree();
    }, [workspaceId, refreshTree]);

    const terminalDeleteFile = useCallback(async (path: string) => {
        await apiDeleteFile(workspaceId, path);
        await refreshTree();
        closeTabs([path]);
    }, [workspaceId, refreshTree, closeTabs]);

    const terminalMoveFile = useCallback(async (oldPath: string, newPath: string) => {
        await apiMoveFile(workspaceId, oldPath, newPath);
        await refreshTree();
    }, [workspaceId, refreshTree]);

    const terminalReadFile = useCallback(async (path: string): Promise<string> => {
        const content = await readFile(workspaceId, path);
        return content;
    }, [workspaceId]);

    const terminalListFiles = useCallback(() => {
        return flattenTree(files);
    }, [files, flattenTree]);

    // Opening only updates tab state; the load effect above brings the content into the shared doc
    const handleFileSelect = useCallback((file: FileNode) => {
        if (file.type !== 'file') return;

        if (!tabs.find((t) => t.path === file.path)) {
            const lang = getLanguageFromFilename(file.name);
            setTabs((prev) => [...prev, { path: file.path, name: file.name, language: lang }]);
        }
        setActiveTab(file.path);

        // Re-selecting a file that failed to open retries it
        setOpenErrors(prev => {
            if (!(file.path in prev)) return prev;
            const next = { ...prev };
            delete next[file.path];
            return next;
        });
    }, [tabs]);

    // A search result: open its file (as from the tree) and put the cursor on the match
    const [reveal, setReveal] = useState<{ path: string; line: number; column: number; key: number } | null>(null);
    const openSearchResult = useCallback((path: string, line: number, column: number) => {
        handleFileSelect({ name: path.split('/').pop() || path, path, type: 'file' });
        setReveal({ path, line, column, key: Date.now() });
    }, [handleFileSelect]);

    const handleTabClose = useCallback((path: string) => {
        setTabs((prev) => {
            const newTabs = prev.filter((t) => t.path !== path);
            if (activeTab === path && newTabs.length > 0) {
                setActiveTab(newTabs[newTabs.length - 1].path);
            } else if (newTabs.length === 0) {
                setActiveTab('');
            }
            return newTabs;
        });
    }, [activeTab]);

    // Ctrl+S: the server autosaves within a second or two anyway; this saves pending edits right away.
    // The tab dot clears once the server has stored them.
    useEffect(() => {
        const handleKeyDown = async (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 's') {
                e.preventDefault();
                try {
                    const { saved } = await flushWorkspace(workspaceId);
                    if (!saved) {
                        setError('Some changes could not be saved yet. Retrying automatically.');
                        setTimeout(() => setError(''), 4000);
                    }
                } catch (err: any) {
                    console.error('Failed to save:', err);
                }
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [workspaceId]);

    const toggleSidebar = (panel: SidebarPanel) => {
        if (activePanel === panel && sidebarVisible) {
            setSidebarVisible(false);
        } else {
            setActivePanel(panel);
            setSidebarVisible(true);
        }
    };

    // Leave the room: save edits from the last moment first (the server autosaves anyway, so this never
    // waits more than a few seconds), then go back to the room list
    const [leaving, setLeaving] = useState(false);
    const handleLeaveRoom = async () => {
        if (leaving) return;
        const room = access.state;
        if (room && room.me.userId === room.ownerId) {
            const hasCoOwner = room.members.some(m => m.status === 'ACTIVE' && m.role === 'CO_OWNER');
            const othersHere = room.members.some(m => m.userId !== room.me.userId && m.online);
            if (!hasCoOwner && othersHere) {
                const leave = await dialog.confirm({
                    title: 'Leave without a co-owner?',
                    message: 'While you are away nobody can accept new people, change roles or remove anyone. Make someone a co-owner from Collaborators first so they can look after the room.',
                    confirmLabel: 'Leave anyway',
                    cancelLabel: 'Stay',
                    tone: 'danger',
                });
                if (!leave) return;
            }
        }
        setLeaving(true);
        await Promise.race([
            flushWorkspace(workspaceId).catch(() => undefined),
            new Promise(resolve => setTimeout(resolve, 3000)),
        ]);
        toast.success(`Left ${sessionName || roomId}`, 'Your work is saved. Reopen it anytime from your recent sessions.');
        navigate('/collab');
    };

    const handleCopyRoomLink = () => {
        const link = `${window.location.origin}/room/${roomId}`;
        navigator.clipboard.writeText(link);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    // Panel size from the keyboard (the handle is a separator) and with one click (maximize/restore), not only by dragging
    const resizePanelBy = (delta: number) => setPanelHeight(h => Math.max(PANEL_MIN, Math.min(PANEL_MAX, h + delta)));
    const panelMaximized = panelHeight >= PANEL_MAX;
    const sidebarTitle =
        activePanel === 'explorer' ? 'Explorer'
        : activePanel === 'search' ? 'Search'
        : activePanel === 'git' ? 'Source control'
        : activePanel === 'users' ? 'Collaborators'
        : activePanel === 'comments' ? 'Comments'
        : 'Extensions';

    const activeYText = (activeTab && collab?.files.get(activeTab)) || null;
    const activeLanguage = tabs.find((t) => t.path === activeTab)?.language || 'plaintext';

    const tabPaths = useMemo(() => tabs.map(t => t.path), [tabs]);
    const dirtyPaths = useDirtyPaths(collab, tabPaths);
    const displayTabs = useMemo(
        () => tabs.map(t => ({ ...t, isModified: dirtyPaths.has(t.path) })),
        [tabs, dirtyPaths],
    );

    // Read by terminal commands at run time, so it always sees the latest edits
    const getActiveCode = useCallback(
        () => (activeTab ? collab?.files.get(activeTab)?.toString() ?? '' : ''),
        [collab, activeTab],
    );

    const collabRoomId = roomId;

    // ── Not (yet) inside the room: waiting for approval, removed, declined, or offline ──
    if (roomId && !isExamMode && access.status !== 'off' && access.status !== 'active') {
        return (
            <RoomGate
                status={access.status}
                roomId={roomId}
                error={access.error}
                onRetry={access.retry}
                onLeave={() => navigate('/collab')}
            />
        );
    }

    // ── Room type mismatch / exam block screen ──
    if (roomBlocked) {
        return (
            <main id="main-content" tabIndex={-1} className="flex h-screen w-full items-center justify-center bg-canvas p-8 focus:outline-none">
                <motion.div
                    className="ui-card w-full max-w-md p-8 text-center"
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.25, ease: [0.22, 1, 0.36, 1] }}
                >
                    <IconTile tone="danger" size={48} className="mx-auto mb-5"><ShieldOff size={22} /></IconTile>
                    <h1 className="mb-2 text-lg font-semibold tracking-tight text-fg">Access denied</h1>
                    <p className="mb-7 text-sm leading-relaxed text-fg-2">
                        {roomBlockReason}
                    </p>
                    <Button variant="secondary" size="lg" className="w-full" onClick={() => navigate('/')}>
                        Return to hub
                    </Button>
                </motion.div>
            </main>
        );
    }

    return (
        <div className="editor-root" style={{ width: '100%', height: '100%', position: 'relative' }}>

            {/* Exam timer bar */}
            {isExamMode && timeLeft && (
                <header className="exam-banner">
                    <Lock size={13} aria-hidden />
                    <span>Exam in progress</span>
                    <span className="exam-banner-sep" aria-hidden>·</span>
                    <span>Time remaining: <strong>{timeLeft}</strong></span>
                </header>
            )}
            {isExamMode && <div className="sr-only" role="status">{timeNotice}</div>}

            <div className={`ide-layout${!sidebarVisible ? ' sidebar-collapsed' : ''}`} style={{ height: isExamMode && timeLeft ? 'calc(100% - 32px)' : '100%' }}>
                {/* Activity Bar */}
                <nav className="activity-bar" aria-label="Views">
                    <button
                        type="button"
                        className={`activity-bar-icon${activePanel === 'explorer' && sidebarVisible ? ' active' : ''}`}
                        onClick={() => toggleSidebar('explorer')}
                        title="Explorer"
                        aria-label="Explorer"
                        aria-pressed={activePanel === 'explorer' && sidebarVisible}
                    >
                        <Files size={24} />
                    </button>
                    <button
                        type="button"
                        className={`activity-bar-icon${activePanel === 'search' && sidebarVisible ? ' active' : ''}`}
                        onClick={() => toggleSidebar('search')}
                        title="Search"
                        aria-label="Search"
                        aria-pressed={activePanel === 'search' && sidebarVisible}
                    >
                        <Search size={24} />
                    </button>
                    <button
                        type="button"
                        className={`activity-bar-icon${activePanel === 'git' && sidebarVisible ? ' active' : ''}`}
                        onClick={() => toggleSidebar('git')}
                        title="Source control"
                        aria-label="Source control"
                        aria-pressed={activePanel === 'git' && sidebarVisible}
                    >
                        <GitBranch size={24} />
                    </button>

                    {!isExamMode && (
                        <button
                            type="button"
                            className={`activity-bar-icon${activePanel === 'users' && sidebarVisible ? ' active' : ''}`}
                            onClick={() => toggleSidebar('users')}
                            title="Collaborators"
                            aria-label={access.canManage && waitingCount > 0 ? `Collaborators, ${waitingCount} waiting to join` : 'Collaborators'}
                            aria-pressed={activePanel === 'users' && sidebarVisible}
                        >
                            <Users size={24} />
                            {access.canManage && waitingCount > 0 && <span className="rbac-count" aria-hidden>{waitingCount}</span>}
                        </button>
                    )}

                    {!isExamMode && roomId && (
                        <button
                            type="button"
                            className={`activity-bar-icon${activePanel === 'comments' && sidebarVisible ? ' active' : ''}`}
                            onClick={() => toggleSidebar('comments')}
                            title="Comments"
                            aria-label="Comments"
                            aria-pressed={activePanel === 'comments' && sidebarVisible}
                        >
                            <MessageSquare size={24} />
                        </button>
                    )}

                    <button
                        type="button"
                        className={`activity-bar-icon${activePanel === 'extensions' && sidebarVisible ? ' active' : ''}`}
                        onClick={() => toggleSidebar('extensions')}
                        title="Extensions"
                        aria-label="Extensions"
                        aria-pressed={activePanel === 'extensions' && sidebarVisible}
                    >
                        <Puzzle size={24} />
                    </button>
                    <div className="activity-bar-bottom">
                        <ThemeToggle variant="bare" className="activity-bar-icon" />
                    </div>
                </nav>

                {/* Sidebar */}
                {sidebarVisible && (
                    <aside className="sidebar" aria-labelledby="sidebar-title">
                        <div className="sidebar-header">
                            <h2 id="sidebar-title" className="sidebar-title">{sidebarTitle}</h2>
                            {isExamMode && (
                                <div className="sidebar-header-actions exam-mode-label">
                                    Exam mode
                                </div>
                            )}
                            {roomId && !isExamMode && (
                                <div className="sidebar-header-actions">
                                    <button onClick={handleCopyRoomLink} title="Copy room link" aria-label="Copy room link">
                                        {copied ? <span style={{ fontSize: 10 }}>Copied!</span> : <Share2 size={14} aria-hidden />}
                                    </button>
                                    <span className="sr-only" role="status">{copied ? 'Room link copied' : ''}</span>
                                </div>
                            )}
                        </div>
                        <div className="sidebar-content">
                            {activePanel === 'explorer' && (
                                loading ? (
                                    <div style={{ padding: '12px' }}>
                                        {[1, 2, 3, 4, 5].map((i) => (
                                            <motion.div
                                                key={i}
                                                initial={{ opacity: 0.5 }}
                                                animate={{ opacity: [0.5, 1, 0.5] }}
                                                transition={{ duration: 1.5, repeat: Infinity, delay: i * 0.1 }}
                                                style={{
                                                    height: 16,
                                                    marginBottom: 10,
                                                    borderRadius: 4,
                                                    background: 'var(--bg-active)',
                                                    width: `${Math.max(40, 100 - i * 10)}%`
                                                }}
                                            />
                                        ))}
                                    </div>
                                ) : error ? (
                                    <div style={{ padding: '12px', color: 'var(--accent-error)', fontSize: 12 }}>
                                        {error}
                                    </div>
                                ) : (
                                    <>
                                        <div className="explorer-actions">
                                            {!readOnly && (
                                                <>
                                            <button
                                                className="explorer-action-btn"
                                                onClick={() => { setCreatingFile('file'); setNewFileName(''); }}
                                                title="New file"
                                                aria-label="New file"
                                            >
                                                <FilePlus2 size={14} />
                                            </button>
                                            <button
                                                className="explorer-action-btn"
                                                onClick={() => { setCreatingFile('folder'); setNewFileName(''); }}
                                                title="New folder"
                                                aria-label="New folder"
                                            >
                                                <FolderPlus size={14} />
                                            </button>
                                                </>
                                            )}
                                            {/* Upload button */}

                                            <button
                                                className="explorer-action-btn"
                                                onClick={() => handleDownloadFile()}
                                                title="Download workspace"
                                                aria-label="Download workspace"
                                            >
                                                <Download size={14} />
                                            </button>
                                            {!readOnly && (
                                            <div className="upload-menu-wrapper" ref={uploadMenuRef}>
                                                <button
                                                    className="explorer-action-btn"
                                                    onClick={() => setUploadMenuOpen(v => !v)}
                                                    title="Upload folder or ZIP"
                                                    aria-label="Upload folder or ZIP"
                                                    aria-haspopup="true"
                                                    aria-expanded={uploadMenuOpen}
                                                    aria-controls="upload-menu"
                                                >
                                                    <Upload size={14} />
                                                </button>
                                                {uploadMenuOpen && (
                                                    <div
                                                        id="upload-menu"
                                                        className="upload-dropdown"
                                                        onKeyDown={(e) => {
                                                            if (e.key !== 'Escape') return;
                                                            e.stopPropagation();
                                                            setUploadMenuOpen(false);
                                                            uploadMenuRef.current?.querySelector<HTMLButtonElement>('.explorer-action-btn')?.focus();
                                                        }}
                                                    >
                                                        <button
                                                            className="upload-dropdown-item"
                                                            onClick={() => { setUploadMenuOpen(false); folderInputRef.current?.click(); }}
                                                        >
                                                            <FolderArchive size={13} />
                                                            Upload Folder
                                                        </button>
                                                        <button
                                                            className="upload-dropdown-item"
                                                            onClick={() => { setUploadMenuOpen(false); zipInputRef.current?.click(); }}
                                                        >
                                                            <Upload size={13} />
                                                            Upload ZIP
                                                        </button>
                                                    </div>
                                                )}
                                            </div>
                                            )}

                                            {/* Hidden file inputs */}
                                            <input
                                                ref={zipInputRef}
                                                type="file"
                                                accept=".zip"
                                                style={{ display: 'none' }}
                                                onChange={handleUploadZip}
                                            />
                                            <input
                                                ref={folderInputRef}
                                                type="file"
                                                style={{ display: 'none' }}
                                                // @ts-ignore – webkitdirectory is non-standard but works in all modern browsers
                                                webkitdirectory=""
                                                multiple
                                                onChange={handleUploadFolder}
                                            />
                                        </div>
                                        {/* Upload status bar */}
                                        {/* Always present, so a new message is announced */}
                                        <div role="status">
                                            {uploadStatus && (
                                                <div className={`upload-status upload-status--${uploadStatus.type}`}>
                                                    {uploadStatus.type === 'uploading' && (
                                                        <span className="upload-spinner" aria-hidden />
                                                    )}
                                                    {uploadStatus.message}
                                                </div>
                                            )}
                                        </div>
                                        {creatingFile && (
                                            <form
                                                className="new-file-form"
                                                onSubmit={(e) => {
                                                    e.preventDefault();
                                                    handleCreateFile(newFileName, creatingFile === 'folder');
                                                }}
                                            >
                                                <input
                                                    autoFocus
                                                    className="new-file-input"
                                                    aria-label={creatingFile === 'folder' ? 'New folder name' : 'New file name'}
                                                    placeholder={creatingFile === 'folder' ? 'folder name...' : 'filename.ext...'}
                                                    value={newFileName}
                                                    onChange={(e) => setNewFileName(e.target.value)}
                                                    onBlur={() => { setCreatingFile(null); setNewFileName(''); }}
                                                    onKeyDown={(e) => { if (e.key === 'Escape') { setCreatingFile(null); setNewFileName(''); } }}
                                                />
                                            </form>
                                        )}
                                        <FileExplorer
                                            files={files}
                                            onFileSelect={handleFileSelect}
                                            selectedPath={activeTab}
                                            onMoveFile={readOnly ? undefined : handleMoveFile}
                                            onCreateFile={readOnly ? undefined : handleNestedCreateFile}
                                            onDeleteFile={readOnly ? undefined : handleDeleteFile}
                                            onRenameFile={readOnly ? undefined : handleRenameFile}
                                            onDownloadFile={handleDownloadFile}
                                        />
                                    </>
                                )
                            )}
                            {activePanel === 'search' && (
                                <SearchPanel workspaceId={workspaceId} onOpen={openSearchResult} />
                            )}
                            {activePanel === 'git' && (
                                <GitPanel
                                    workspaceId={workspaceId}
                                    username={username}
                                    onRefreshTree={refreshTree}
                                />
                            )}
                            {activePanel === 'extensions' && (
                                <ExtensionPanel
                                    sessionId={workspaceId}
                                    installedExtensions={sessionData?.extensions.map(e => e.extensionId) || []}
                                    onExtensionChange={handleExtensionChange}
                                />
                            )}
                            {activePanel === 'comments' && roomId && <CommentsPanel access={access} />}
                            {activePanel === 'users' && (
                                <>
                                    {roomId && (
                                        <div className="room-info-panel">
                                            <div className="room-info-row">
                                                <span className="room-info-label">Room ID</span>
                                                <code className="room-info-value">{roomId}</code>
                                                <button className="room-info-copy" onClick={handleCopyRoomLink} aria-label="Copy room link" title="Copy room link">
                                                    <Copy size={12} />
                                                </button>
                                            </div>
                                            <div className="room-info-row">
                                                <span className="room-info-label">You</span>
                                                <span className="room-info-value">{username}</span>
                                            </div>
                                        </div>
                                    )}
                                    {roomId && !isExamMode && <RoomMembers access={access} />}
                                    <UserPresence provider={collab?.provider ?? null} currentUser={username} />
                                    {!roomId && (
                                        <div style={{ padding: '12px', color: 'var(--text-secondary)', fontSize: 12 }}>
                                            <p>Not in a room. <a href="#" onClick={(e) => { e.preventDefault(); navigate('/'); }} style={{ color: 'var(--accent-primary)' }}>Create or join a room</a> to collaborate.</p>
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                    </aside>
                )}

                {/* Main Editor Area */}
                <div className="main-area" id="main-content" role="main" tabIndex={-1} style={{ outline: 'none' }}>
                    <h1 className="sr-only">
                        {isExamMode ? `Exam${examData?.title ? `: ${examData.title}` : ''}` : `Room ${sessionName || roomId || ''}`}
                    </h1>
                    <div className="editor-topbar">
                        <EditorTabs
                            tabs={displayTabs}
                            activeTab={activeTab}
                            onTabSelect={setActiveTab}
                            onTabClose={handleTabClose}
                        />
                        <div className="user-badge">
                            <div className="user-badge-avatar" aria-hidden>
                                {username.charAt(0).toUpperCase()}
                            </div>
                            <span className="user-badge-name">{username}</span>
                        </div>
                        {!isExamMode && roomId && access.state && (
                            <span className="role-badge" data-role={access.state.me.role} title="What you can do in this room">
                                <span className="role-badge-dot" aria-hidden />
                                {ROLE_LABEL[access.state.me.role]}
                            </span>
                        )}
                        {!isExamMode && roomId && (
                            <button
                                type="button"
                                className="leave-room-btn"
                                onClick={handleLeaveRoom}
                                disabled={leaving}
                                title="Leave this room (your work is saved)"
                                aria-label={`Leave room ${sessionName || roomId}`}
                            >
                                <LogOut size={14} aria-hidden="true" />
                                {leaving ? 'Leaving…' : 'Leave'}
                            </button>
                        )}
                    </div>
                    <div className="editor-content">
                        {activeTab ? (
                            <>
                                <Suspense fallback={<div role="status" style={{ color: 'var(--text-secondary)', padding: 20, fontFamily: 'var(--font-mono)' }}>Loading editor...</div>}>
                                    <CodeEditor
                                        path={activeTab}
                                        language={activeLanguage}
                                        ytext={activeYText}
                                        openPaths={tabPaths}
                                        awareness={collab?.provider.awareness ?? null}
                                        roomId={collabRoomId}
                                        readOnly={readOnly}
                                        examId={resolvedExamId || undefined}
                                        onCursorChange={handleCursorChange}
                                        onAlert={setEditorAlert}
                                        reveal={reveal}
                                    />
                                </Suspense>
                                {!activeYText && (
                                    <div className={`editor-status-overlay${openErrors[activeTab] ? ' error' : ''}`}>
                                        {openErrors[activeTab] ?? 'Opening file…'}
                                    </div>
                                )}
                            </>
                        ) : (
                            <div className="editor-welcome">
                                <h2>Colab Code Editor</h2>
                                {roomId ? (
                                    <>
                                        <p>Room: <code style={{ color: 'var(--accent-primary)' }}>{roomId}</code></p>
                                        <p>Open a file from the Explorer to start editing</p>
                                    </>
                                ) : (
                                    <p>Open a file from the Explorer to start editing</p>
                                )}
                                <p>
                                    <kbd>Ctrl</kbd> + <kbd>S</kbd> Save File
                                </p>
                                <p>
                                    <kbd>Ctrl</kbd> + <kbd>`</kbd> Toggle Terminal
                                </p>
                            </div>
                        )}
                    </div>

                    {/* Bottom Panel */}
                    {panelOpen && (
                        <div className="bottom-panel" style={{ height: panelHeight }}>
                            {/* Resize: drag it, or focus it and use the arrow keys (Home/End for the extremes) */}
                            <div
                                className="panel-resize-handle"
                                role="separator"
                                aria-orientation="horizontal"
                                aria-label="Resize terminal panel"
                                aria-valuenow={panelHeight}
                                aria-valuemin={PANEL_MIN}
                                aria-valuemax={PANEL_MAX}
                                tabIndex={0}
                                onMouseDown={handlePanelDragStart}
                                onKeyDown={(e) => {
                                    const step = e.shiftKey ? 80 : 20;
                                    if (e.key === 'ArrowUp') { e.preventDefault(); resizePanelBy(step); }
                                    else if (e.key === 'ArrowDown') { e.preventDefault(); resizePanelBy(-step); }
                                    else if (e.key === 'Home') { e.preventDefault(); setPanelHeight(PANEL_MIN); }
                                    else if (e.key === 'End') { e.preventDefault(); setPanelHeight(PANEL_MAX); }
                                }}
                            />
                            <div className="panel-header">
                                <div className="panel-terminal-tabs">
                                    {terminals.map(t => (
                                        <div
                                            key={t.id}
                                            className={`panel-terminal-tab${t.id === activeTerminal ? ' active' : ''}`}
                                        >
                                            <button
                                                type="button"
                                                className="panel-terminal-tab-label"
                                                aria-pressed={t.id === activeTerminal}
                                                onClick={() => setActiveTerminal(t.id)}
                                            >
                                                {t.label}
                                            </button>
                                            <button
                                                type="button"
                                                className="panel-terminal-tab-close"
                                                onClick={(e) => { e.stopPropagation(); closeTerminal(t.id); }}
                                                title="Close terminal"
                                                aria-label={`Close ${t.label}`}
                                            >
                                                <X size={12} aria-hidden />
                                            </button>
                                        </div>
                                    ))}
                                    <button
                                        type="button"
                                        className="panel-terminal-add"
                                        onClick={addTerminal}
                                        title="New terminal"
                                        aria-label="New terminal"
                                    >
                                        <Plus size={14} aria-hidden />
                                    </button>
                                </div>
                                <button
                                    type="button"
                                    className="panel-toggle"
                                    onClick={() => setPanelHeight(panelMaximized ? 200 : PANEL_MAX)}
                                    title={panelMaximized ? 'Restore panel size' : 'Maximize panel'}
                                    aria-label={panelMaximized ? 'Restore panel size' : 'Maximize panel'}
                                >
                                    {panelMaximized ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
                                </button>
                                <button
                                    type="button"
                                    className="panel-toggle"
                                    onClick={() => setPanelOpen(false)}
                                    title="Close panel"
                                    aria-label="Close panel"
                                >
                                    <PanelBottomClose size={16} aria-hidden />
                                </button>
                            </div>
                            <div className="panel-content">
                                {terminals.map(t => (
                                    <div
                                        key={t.id}
                                        style={{ display: t.id === activeTerminal ? 'contents' : 'none' }}
                                    >
                                        <Terminal
                                            id={t.id}
                                            examId={isExamMode ? resolvedExamId || undefined : undefined}
                                            workspaceId={workspaceId}
                                            activeFile={activeTab}
                                            getActiveCode={getActiveCode}
                                            activeLanguage={activeLanguage}
                                            onCreateFile={terminalCreateFile}
                                            onDeleteFile={terminalDeleteFile}
                                            onMoveFile={terminalMoveFile}
                                            onReadFile={terminalReadFile}
                                            onListFiles={terminalListFiles}
                                        />
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {!panelOpen && (
                        <div
                            style={{
                                position: 'absolute',
                                bottom: 'var(--status-bar-height)',
                                right: 8,
                                zIndex: 5,
                            }}
                        >
                            <button
                                type="button"
                                className="panel-toggle"
                                onClick={() => setPanelOpen(true)}
                                title="Open terminal"
                                aria-label="Open terminal"
                                style={{ background: 'var(--bg-tertiary)', padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border-color)' }}
                            >
                                <PanelBottomOpen size={16} />
                            </button>
                        </div>
                    )}
                </div>

                {/* Status Bar */}
                <StatusBar
                    language={activeLanguage}
                    cursor={cursorStore}
                    branch="main"
                    connectedUsers={onlineCount}
                />
            </div>

            {/* ── Exam anti-cheat overlay ── */}
            <ProctoringOverlay overlay={isExamMode ? proctoring.overlay : null} onDismiss={proctoring.dismissOverlay} />

            {/* ── Editor alert (copy/paste violation) ── */}
            <Modal
                isOpen={!!editorAlert}
                title="Exam restriction"
                icon={<IconTile tone="warning"><ShieldOff size={20} /></IconTile>}
                actions={[{ label: 'Dismiss', variant: 'primary', onClick: () => setEditorAlert(null) }]}
                onClose={() => setEditorAlert(null)}
            >
                {editorAlert}
            </Modal>
        </div>
    );
}
