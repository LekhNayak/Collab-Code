// Getting a file into the shared document.
// (Imports no packages at run time: the server's tests use this same file.)

import type * as Y from 'yjs';
import type { WebsocketProvider } from 'y-websocket';
import { openFile as apiOpenFile } from '../api';
import type { CollabWorkspace } from './useCollabWorkspace';

// Render's free plan can take ~a minute to wake up
const CONNECT_TIMEOUT_MS = 60000;
const OPEN_TIMEOUT_MS = 15000;

function waitForSync(provider: WebsocketProvider): Promise<void> {
    if (provider.synced) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            provider.off('sync', onSync);
            reject(new Error('Could not connect to the collaboration server'));
        }, CONNECT_TIMEOUT_MS);
        const onSync = (isSynced: boolean) => {
            if (!isSynced) return;
            clearTimeout(timer);
            provider.off('sync', onSync);
            resolve();
        };
        provider.on('sync', onSync);
    });
}

function waitForKey<T>(map: Y.Map<T>, key: string, timeoutMs: number): { promise: Promise<void>; cancel: () => void } {
    let cancel = () => {};
    const promise = new Promise<void>((resolve, reject) => {
        if (map.has(key)) return resolve();
        const timer = setTimeout(() => {
            cancel();
            reject(new Error('Timed out loading the file'));
        }, timeoutMs);
        const onChange = () => {
            if (!map.has(key)) return;
            cancel();
            resolve();
        };
        cancel = () => {
            clearTimeout(timer);
            map.unobserve(onChange);
        };
        map.observe(onChange);
    });
    return { promise, cancel };
}

// A release replaces the server without a pause, so for up to a minute there are two. What a page asks for goes to the
// new one, but its connection stays with the previous one until that stops. The new server then says that we aren't
// connected. Connecting again reaches it, and what was typed comes along: it is in our copy of the document.
function reconnect(provider: WebsocketProvider) {
    provider.disconnect();
    provider.connect();
}

// Everyone in the room moves together, and hears it through the document. If some stayed, they wouldn't see what the
// others type, and the two servers would keep replacing each other's version of a file.
function moveToNewServer({ doc, provider }: CollabWorkspace) {
    doc.getMap('meta').set('moved', Date.now());
    reconnect(provider);
}

export function followMoves({ doc, provider }: CollabWorkspace) {
    doc.getMap('meta').observe(({ keysChanged }, { local }) => {
        // Before we're in sync, it is something that happened before we came
        if (keysChanged.has('moved') && !local && provider.synced) reconnect(provider);
    });
}

// Makes sure a file is in the shared doc. Instant if it came with the connection or anyone already opened it this
// session; otherwise the server loads it from disk and it arrives over the WebSocket.
// `load` asks the server to do that where the file may not exist yet (contests use their own route, which creates it), so
// it isn't worth waiting for the connection first: the server does the waiting.
export async function openCollabFile(
    ws: CollabWorkspace,
    workspaceId: string,
    path: string,
    load?: () => Promise<unknown>,
): Promise<void> {
    const { files, provider } = ws;
    const ask = load ?? (() => apiOpenFile(workspaceId, path));
    if (!load) await waitForSync(provider);
    for (let tries = 1; !files.has(path); tries++) {
        // Subscribe before asking: the update can arrive before the HTTP response
        const arrival = waitForKey(files, path, load ? CONNECT_TIMEOUT_MS : OPEN_TIMEOUT_MS);
        const connection = provider.synced ? provider.ws : null;
        try {
            await ask();
            return await arrival.promise;
        } catch (err) {
            arrival.cancel();
            const elsewhere = connection && (err as { status?: number }).status === 409;
            // Three tries are enough: not connected yet, connected to the previous server, moved. One more in case someone
            // else's move came in between.
            if (tries === 4 || (connection && !elsewhere)) throw err;
            // Several files can be on their way at once: only the first one to hear this moves the connection
            if (elsewhere && provider.ws === connection) moveToNewServer(ws);
            // Without a connection, ours just took longer than the server waits for one
            await waitForSync(provider);
        }
    }
}
