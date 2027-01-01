// When to load the list of files again.
// (Imports no packages at run time: the server's tests use this same file.)

import type { CollabWorkspace } from './useCollabWorkspace';

/** Calls `onNews` when files may have been added, removed or renamed. Returns how to stop it. */
export function watchTree({ doc, provider }: CollabWorkspace, onNews: () => void): () => void {
    // The server announces changes here. The first value that arrives on connect counts too: it covers anything that
    // happened between loading the tree over HTTP and the live connection coming up.
    const meta = doc.getMap('meta');
    meta.observe(onNews);
    // Connecting again counts as well: a new server can't announce what changed there before we came
    let connectedBefore = provider.synced;
    const onSync = (synced: boolean) => {
        if (synced && connectedBefore) onNews();
        connectedBefore ||= synced;
    };
    provider.on('sync', onSync);
    return () => {
        meta.unobserve(onNews);
        provider.off('sync', onSync);
    };
}
