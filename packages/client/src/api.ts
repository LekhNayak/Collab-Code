import { API_BASE } from './config';

// Before a cross-origin call with an Authorization or JSON header, or a method other than GET and POST, the browser asks
// the server for permission (a CORS preflight): one more round trip on nearly every call. A plain-text POST needs none, so
// calls travel as one, "<method> <token>" on the first line and the JSON body after it, and the server turns them back
// into the call they stand for (server: middleware/plainRequests.ts). Uploads and large bodies go the ordinary way.
const MAX_PLAIN_BODY = 64 * 1024;
let serverReadsPlain = true;

const send = async (input: RequestInfo | URL, init?: RequestInit) => {
    const token = localStorage.getItem('token');
    const body = init?.body ?? '';
    const ordinary = () => window.fetch(input, {
        ...init,
        headers: { ...(init?.headers as Record<string, string>), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    const plain = serverReadsPlain && token && typeof body === 'string' && body.length <= MAX_PLAIN_BODY;

    let response = await (plain
        ? window.fetch(input, { ...init, method: 'POST', headers: undefined, body: `${init?.method ?? 'GET'} ${token}\n${body}` })
        : ordinary());
    // While a release rolls out, this page can be newer than the server, which then sees a call without a token
    if (plain && response.status === 401 && (await response.clone().text()).includes('No token provided')) {
        serverReadsPlain = false;
        response = await ordinary();
    }

    if (response.status === 401) {
        // If we get an unauthorized error, the token is likely invalid or expired
        console.warn('Unauthorized access - clearing token');
        localStorage.removeItem('token');
        if (!window.location.pathname.startsWith('/login')) {
            window.location.href = '/login';
        }
    }

    return readableErrors(response);
};

// Answers to calls made before the page that needs them had loaded (see startEarly)
const early = new Map<string, Promise<Response>>();
let starting = false;

const fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call = [localStorage.getItem('token'), init?.method ?? 'GET', input, init?.body ?? ''].join(' ');
    const waiting = early.get(call);
    if (waiting) {
        early.delete(call);
        return waiting;
    }
    const answer = send(input, init);
    if (!starting) return answer;
    early.set(call, answer);
    setTimeout(() => early.delete(call), 15_000); // nobody came for it: a later call wants a fresh answer
    return answer.then(res => res.clone());
};

/** Makes a call that a page still loading is about to make. When it does, it gets this answer instead of asking again. */
export function startEarly(call: () => Promise<unknown>) {
    starting = true;
    call().catch(() => {}); // whoever takes the answer reports what went wrong
    starting = false;
}

// Callers read errors with `(await res.json()).error`. A failure that didn't come from the API itself (the
// platform's page while the free-plan server starts, a proxy error) is HTML, and parsing it would throw a
// SyntaxError instead of telling the user anything. Turn those into the same { error } shape.
async function readableErrors(response: Response): Promise<Response> {
    if (response.status < 400 || (response.headers.get('content-type') ?? '').includes('application/json')) return response;
    const text = await response.text().catch(() => '');
    const starting = response.status === 502 || response.status === 503 || response.status === 504;
    const error = starting
        ? 'The server is starting up. Try again in a moment.'
        // Our own 404s are JSON: this server doesn't know the call, because this page is newer (a release is rolling out)
        : response.status === 404 ? 'The server is being updated. Try again in a few minutes.'
        : /^\s*</.test(text) || !text.trim()
            ? `Request failed (${response.status})`
            : text.trim().slice(0, 300);
    return new Response(JSON.stringify({ error }), {
        status: response.status,
        statusText: response.statusText,
        headers: { 'Content-Type': 'application/json' },
    });
}

// Authenticated fetch for API modules other than this one (e.g. contestApi.ts)
export const apiFetch = fetch;

// ---- Git / File API ----

export async function cloneRepository(repoUrl: string, workspaceId: string) {
    const res = await fetch(`${API_BASE}/git/clone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoUrl, workspaceId }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export interface SearchMatch {
    line: number;
    column: number;
    length: number;
    preview: string;
    previewStart: number;
}
export interface SearchResponse {
    files: Array<{ path: string; matches: SearchMatch[] }>;
    totalMatches: number;
    truncated: boolean;
}

export async function searchWorkspace(
    workspaceId: string,
    query: string,
    options: { regex: boolean; matchCase: boolean },
    signal?: AbortSignal,
): Promise<SearchResponse> {
    const params = new URLSearchParams({ q: query, regex: options.regex ? '1' : '0', case: options.matchCase ? '1' : '0' });
    const res = await fetch(`${API_BASE}/git/search/${workspaceId}?${params}`, { signal });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export interface FileTreeNode {
    name: string;
    path: string;
    type: 'file' | 'directory';
    children?: FileTreeNode[];
}

// Everything the editor page needs to open a workspace
export interface WorkspaceStart {
    tree: FileTreeNode[];
    session: SessionInfo;
    /** The beginning of the file to show first, for until the shared document has arrived */
    preview?: { path: string; text: string };
}

// Gets the workspace ready (first files, saved session) and returns both in one trip
export async function enterWorkspace(workspaceId: string, name: string, sessionName: string): Promise<WorkspaceStart> {
    const res = await fetch(`${API_BASE}/git/enter/${workspaceId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, sessionName }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function getFileTree(workspaceId: string): Promise<FileTreeNode[]> {
    const res = await fetch(`${API_BASE}/git/tree/${workspaceId}`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function readFile(workspaceId: string, filePath: string) {
    // Remove leading slash
    const cleanPath = filePath.replace(/^\//, '');
    const res = await fetch(`${API_BASE}/git/file/${workspaceId}/${cleanPath}`);
    if (!res.ok) throw new Error((await res.json()).error);
    const data = await res.json();
    return data.content as string;
}

// Ask the server to load a file into the workspace's shared editor doc (content arrives over the WebSocket)
export async function openFile(workspaceId: string, filePath: string) {
    const cleanPath = filePath.replace(/^\//, '');
    const res = await fetch(`${API_BASE}/git/open/${workspaceId}/${cleanPath}`, { method: 'POST' });
    if (!res.ok) throw Object.assign(new Error((await res.json()).error), { status: res.status });
    return res.json();
}

// Save pending editor changes now; `saved` is false if the server couldn't persist everything yet
export async function flushWorkspace(workspaceId: string): Promise<{ saved: boolean }> {
    const res = await fetch(`${API_BASE}/git/flush/${workspaceId}`, { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function saveFile(workspaceId: string, filePath: string, content: string) {
    const cleanPath = filePath.replace(/^\//, '');
    const res = await fetch(`${API_BASE}/git/file/${workspaceId}/${cleanPath}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

// File changes answer with the tree as it is afterwards
type TreeChange = { tree: FileTreeNode[] };

// `open` also loads the new file into the live document
export async function createFile(workspaceId: string, filePath: string, isDirectory: boolean, content?: string, open?: boolean): Promise<TreeChange> {
    const cleanPath = filePath.replace(/^\//, '');
    const res = await fetch(`${API_BASE}/git/file/${workspaceId}/${cleanPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isDirectory, content, open }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function deleteFile(workspaceId: string, filePath: string): Promise<TreeChange> {
    const cleanPath = filePath.replace(/^\//, '');
    const res = await fetch(`${API_BASE}/git/file/${workspaceId}/${cleanPath}`, {
        method: 'DELETE',
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function moveFile(workspaceId: string, oldPath: string, newPath: string): Promise<TreeChange> {
    const res = await fetch(`${API_BASE}/git/file/${workspaceId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            oldPath: oldPath.replace(/^\//, ''),
            newPath: newPath.replace(/^\//, ''),
        }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

// ---- Code Execution API ----

export interface ExecutionResult {
    jobId: string;
    status: 'queued' | 'running' | 'completed' | 'failed';
    stdout?: string;
    stderr?: string;
    exitCode?: number;
    error?: string;
    executionTime?: number;
}

// Which workspace file is being run, so the server can send the files next to it (multi-file programs)
export interface RunSource {
    workspaceId: string;
    path: string;
}

export async function executeCode(code: string, language: string, stdin?: string, source?: RunSource): Promise<ExecutionResult> {
    const res = await fetch(`${API_BASE}/execute/run/direct`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, language, stdin, ...source }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

// The files next to a workspace file that a run would include, for a run that happens in the browser
export async function getRunCompanions(source: RunSource, language: string): Promise<Array<{ file: string; code: string }>> {
    const params = new URLSearchParams({ workspaceId: source.workspaceId, path: source.path, language });
    const res = await fetch(`${API_BASE}/execute/companions?${params}`);
    if (!res.ok) throw new Error((await res.json()).error);
    return (await res.json()).files;
}

export async function executeCodeQueued(code: string, language: string, stdin?: string): Promise<string> {
    const res = await fetch(`${API_BASE}/execute/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, language, stdin }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    const data = await res.json();
    return data.jobId;
}

export async function getExecutionResult(jobId: string): Promise<ExecutionResult> {
    const res = await fetch(`${API_BASE}/execute/result/${jobId}`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

// ---- Git Source Control API ----

export interface GitStatusResult {
    isRepo: boolean;
    status: Array<{ file: string; status: string }>;
    branch: string;
    branches: string[];
    remotes: Array<{ remote: string; url: string }>;
}

export interface GitCommitLog {
    oid: string;
    fullOid: string;
    message: string;
    author: string;
    email: string;
    timestamp: number;
    date: string;
}

export async function gitInitRepo(workspaceId: string) {
    const res = await fetch(`${API_BASE}/git/repo/init/${workspaceId}`, { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function gitStatus(workspaceId: string): Promise<GitStatusResult> {
    const res = await fetch(`${API_BASE}/git/status/${workspaceId}`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function gitAdd(workspaceId: string, files: string[] | 'all') {
    const res = await fetch(`${API_BASE}/git/add/${workspaceId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function gitUnstage(workspaceId: string, files: string[]) {
    const res = await fetch(`${API_BASE}/git/unstage/${workspaceId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function gitCommit(workspaceId: string, message: string, authorName?: string, authorEmail?: string) {
    const res = await fetch(`${API_BASE}/git/commit/${workspaceId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message, authorName, authorEmail }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function gitPush(workspaceId: string, remote?: string, branch?: string) {
    const res = await fetch(`${API_BASE}/git/push/${workspaceId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remote, branch }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function gitPull(workspaceId: string, remote?: string, branch?: string) {
    const res = await fetch(`${API_BASE}/git/pull/${workspaceId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remote, branch }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function saveGithubCredentials(githubUsername: string, githubPat: string) {
    const res = await fetch(`${API_BASE}/auth/github-credentials`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ githubUsername, githubPat }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function gitLog(workspaceId: string, depth: number = 20): Promise<GitCommitLog[]> {
    const res = await fetch(`${API_BASE}/git/log/${workspaceId}?depth=${depth}`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function gitBranches(workspaceId: string): Promise<{ branches: string[]; current: string }> {
    const res = await fetch(`${API_BASE}/git/branches/${workspaceId}`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function gitCheckout(workspaceId: string, branch: string) {
    const res = await fetch(`${API_BASE}/git/checkout/${workspaceId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function gitCreateBranch(workspaceId: string, branch: string, checkout: boolean = true) {
    const res = await fetch(`${API_BASE}/git/branch/${workspaceId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch, checkout }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function gitAddRemote(workspaceId: string, name: string, url: string) {
    const res = await fetch(`${API_BASE}/git/remote/${workspaceId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, url }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

// ---- Sessions & Extensions API ----

export interface ExtensionInfo {
    id: string;
    name: string;
    description: string;
    category: 'theme' | 'snippets' | 'formatter' | 'keybindings' | 'visual' | 'tool';
    icon: string;
    author: string;
    version: string;
    config?: Record<string, any>;
}

export interface SessionExtension {
    extensionId: string;
    installedAt: string;
    config?: Record<string, any>;
}

export interface SessionInfo {
    id: string;
    name: string;
    roomId: string;
    workspaceId: string;
    owner: string;
    openTabs: string[];
    activeTab: string;
    settings: Record<string, any>;
    extensions: SessionExtension[];
    createdAt: string;
    updatedAt: string;
}

export async function getExtensions(): Promise<ExtensionInfo[]> {
    const res = await fetch(`${API_BASE}/sessions/extensions`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function createSession(name: string, roomId: string, workspaceId: string, owner: string): Promise<SessionInfo> {
    const res = await fetch(`${API_BASE}/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, roomId, workspaceId, owner }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function getSessions(owner?: string, roomId?: string): Promise<SessionInfo[]> {
    const query = new URLSearchParams();
    if (owner) query.set('owner', owner);
    if (roomId) query.set('roomId', roomId);
    const qs = query.toString();
    const res = await fetch(`${API_BASE}/sessions${qs ? `?${qs}` : ''}`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function saveSession(id: string, data: Partial<Pick<SessionInfo, 'name' | 'openTabs' | 'activeTab' | 'settings' | 'extensions'>>): Promise<SessionInfo> {
    const res = await fetch(`${API_BASE}/sessions/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function deleteSession(id: string) {
    const res = await fetch(`${API_BASE}/sessions/${id}`, { method: 'DELETE' });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function installExtension(sessionId: string, extensionId: string): Promise<SessionInfo> {
    const res = await fetch(`${API_BASE}/sessions/${sessionId}/extensions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ extensionId }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function uninstallExtension(sessionId: string, extensionId: string): Promise<SessionInfo> {
    const res = await fetch(`${API_BASE}/sessions/${sessionId}/extensions/${extensionId}`, {
        method: 'DELETE',
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

// ---- Custom Extensions ----

export async function createCustomExtension(ext: Omit<ExtensionInfo, 'custom'>): Promise<ExtensionInfo> {
    const res = await fetch(`${API_BASE}/sessions/extensions/custom`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(ext),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function deleteCustomExtension(id: string) {
    const res = await fetch(`${API_BASE}/sessions/extensions/custom/${id}`, {
        method: 'DELETE',
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function importExtensionFromUrl(url: string): Promise<ExtensionInfo> {
    // Someone else's server: not through the wrapper above, which would send it the user's token
    const res = await window.fetch(url);
    if (!res.ok) throw new Error('Failed to fetch extension from URL');
    const ext = await res.json();
    return createCustomExtension(ext);
}

// ---- Directory / ZIP Upload ----

export async function uploadZip(workspaceId: string, file: File): Promise<TreeChange & { uploaded: number; message: string }> {
    const formData = new FormData();
    formData.append('mode', 'zip');
    formData.append('file', file, file.name);
    const res = await fetch(`${API_BASE}/git/upload/${workspaceId}`, {
        method: 'POST',
        body: formData,
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({ error: 'Upload failed' }));
        throw new Error(err.error || 'Upload failed');
    }
    return res.json();
}

export async function uploadFolder(workspaceId: string, files: FileList): Promise<TreeChange & { uploaded: number; message: string }> {
    const formData = new FormData();
    formData.append('mode', 'folder');
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        formData.append('files', file, file.name);
        // send the relative path so the server can reconstruct the directory structure
        formData.append('paths', (file as any).webkitRelativePath || file.name);
    }
    const res = await fetch(`${API_BASE}/git/upload/${workspaceId}`, {
        method: 'POST',
        body: formData,
    });
    if (!res.ok) {
        const err = await res.json().catch(() => ({ error: 'Upload failed' }));
        throw new Error(err.error || 'Upload failed');
    }
    return res.json();
}

export async function downloadWorkspace(workspaceId: string, filePath?: string) {
    const url = new URL(`${API_BASE}/git/download/${workspaceId}`);
    if (filePath) {
        url.searchParams.append('path', filePath);
    }
    const token = localStorage.getItem('token');
    const headers: Record<string, string> = {};
    if (token) {
        headers['Authorization'] = `Bearer ${token}`;
    }

    const res = await window.fetch(url.toString(), { headers });
    if (!res.ok) {
        let text = 'Download failed';
        try {
            const errJson = await res.json();
            text = errJson.error || text;
        } catch {
            text = await res.text() || text;
        }
        throw new Error(text);
    }

    const blob = await res.blob();
    const downloadUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.style.display = 'none';
    a.href = downloadUrl;

    // Read filename from Content-Disposition header if possible
    const contentDisposition = res.headers.get('Content-Disposition');
    let filename = `${workspaceId}.zip`;
    if (contentDisposition) {
        const match = contentDisposition.match(/filename="([^"]+)"/);
        if (match && match[1]) filename = match[1];
    } else if (filePath) {
        // Fallback for files
        filename = filePath.split('/').pop() || filename;
    }

    a.download = filename;
    document.body.appendChild(a);
    a.click();
    window.setTimeout(() => {
        window.URL.revokeObjectURL(downloadUrl);
        a.remove();
    }, 100);
}

// ---- Exam Portal API ----

export interface ExamRoom {
    id: string;
    title: string;
    ownerId: string;
    startTime: string;
    endTime: string | null;
    roomCode?: string; // EX-xxxx shareable code
}

export interface ExamLog {
    id: string;
    examId: string;
    userId: string;
    eventType: string;
    codeSnapshot: string | null;
    details: string | null;
    createdAt: string;
    user?: { username: string; email: string };
}

export async function createExam(title: string, startTime: string): Promise<ExamRoom> {
    const res = await fetch(`${API_BASE}/exam/create`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title, startTime }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function getExams(): Promise<ExamRoom[]> {
    const res = await fetch(`${API_BASE}/exam`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function getExam(examId: string): Promise<ExamRoom> {
    const res = await fetch(`${API_BASE}/exam/${examId}/meta`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function joinExam(examId: string) {
    const res = await fetch(`${API_BASE}/exam/${examId}/join`, {
        method: 'POST',
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function getExamLogs(examId: string): Promise<ExamLog[]> {
    const res = await fetch(`${API_BASE}/exam/${examId}/logs`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function executeExamCode(examId: string, code: string, language: string, stdin?: string, source?: RunSource): Promise<ExecutionResult> {
    const res = await fetch(`${API_BASE}/exam/${examId}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, language, stdin, ...source }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function sendExamAlert(examId: string, pastedLength: number, content: string) {
    const res = await fetch(`${API_BASE}/exam/${examId}/alert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pastedLength, content }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function deleteExam(examId: string) {
    const res = await fetch(`${API_BASE}/exam/${examId}`, {
        method: 'DELETE',
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function resolveExamRoom(roomCode: string): Promise<{ room: { id: string; name: string; type: string }; exam: ExamRoom }> {
    const res = await fetch(`${API_BASE}/exam/resolve/${roomCode}`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function sendTabSwitch(examId: string) {
    const res = await fetch(`${API_BASE}/exam/${examId}/tab-switch`, { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function sendFullscreenExit(examId: string) {
    const res = await fetch(`${API_BASE}/exam/${examId}/fullscreen-exit`, { method: 'POST' });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function getMyExamSession(examId: string) {
    const res = await fetch(`${API_BASE}/exam/${examId}/my-session`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function getExamSessions(examId: string) {
    const res = await fetch(`${API_BASE}/exam/${examId}/sessions`);
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function blockStudent(examId: string, userId: string, reason?: string) {
    const res = await fetch(`${API_BASE}/exam/${examId}/block`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, reason }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function unblockStudent(examId: string, userId: string) {
    const res = await fetch(`${API_BASE}/exam/${examId}/unblock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

export async function removeStudent(examId: string, userId: string) {
    const res = await fetch(`${API_BASE}/exam/${examId}/remove-student`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    return res.json();
}

