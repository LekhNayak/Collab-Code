// The address already says which room, exam or contest is being opened. Its page takes a while to load and start (the
// editor alone is several MB), and only then asks the server for what it needs. Ask for it now instead, side by side.
import { getTokenUser } from './auth';
import { enterWorkspace, resolveExamRoom, startEarly } from './api';
import { contestApi } from './contestApi';
import { defaultSessionName, joinRoom } from './roomApi';

// Pages people open an editor from
const LOBBY = /^\/(collab|contests|take-exam)\/?$/;

const loadPages = () => {
    import('./components/IDELayout').catch(() => {});
    import('./pages/ContestArena').catch(() => {});
};

// Downloads Monaco without starting it, which would hold up the page (components/startEditor.ts does that when it's
// time). The build lists its files in index.html (vite.config.ts).
function downloadEditor() {
    const files = document.querySelector<HTMLMetaElement>('meta[name="editor-files"]');
    files?.content.split(' ').forEach(href => {
        document.head.append(Object.assign(document.createElement('link'), { rel: 'modulepreload', href }));
    });
    files?.remove(); // once is enough
}

export function startPage(path = window.location.pathname) {
    if (LOBBY.test(path)) {
        loadPages();
        downloadEditor();
        return;
    }
    const [, page, id] = /^\/(room|e|c)\/([\w-]+)\/?$/.exec(path) ?? [];
    const user = getTokenUser();
    if (!page || !user) return;

    // The same names the pages use, or their calls wouldn't match these
    const name = localStorage.getItem('collab-username') || 'Anonymous';
    if (page === 'room') {
        startEarly(() => joinRoom(id, name, defaultSessionName()));
    } else if (page === 'e') {
        startEarly(() => resolveExamRoom(id));
        startEarly(() => enterWorkspace(`${id}__${user.id}`, name, defaultSessionName()));
    } else {
        startEarly(() => contestApi.enter(id));
    }

    // The document's connection too. The server refuses it to people who aren't in (yet); the page then connects when they are.
    import('./collab/useCollabWorkspace')
        .then(m => m.connectEarly(id, { name: page === 'c' ? user.username : name, id: user.id }))
        .catch(() => {});

    loadPages();
    downloadEditor();
}
