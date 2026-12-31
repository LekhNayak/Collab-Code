// Everything a page needs to open a workspace, gathered in one request: the file tree and the saved session.

import fs from 'fs';
import { gitService } from './GitService';
import * as store from './WorkspaceStore';
import { SessionService, type Session } from './sessionService';
import { getExtension } from './extensionRegistry';
import { inWorkspace, persist } from '../collab/workspace';

const sessions = new SessionService();

export const cleanSessionName = (name: unknown): string => (typeof name === 'string' ? name.trim().slice(0, 120) : '');

/** Gives an empty workspace its first file. Call inside inWorkspace. */
export async function seedWorkspace(workspaceId: string): Promise<void> {
    const seeded = gitService.initWorkspace(workspaceId);
    if (!seeded) return;
    const buf = fs.readFileSync(gitService.resolveFilePath(workspaceId, seeded));
    await persist(workspaceId, () => store.upsertFile(workspaceId, seeded, buf));
}

// The registry's config for an extension is newer than the copy saved when it was installed. Not written back.
const withCurrentConfig = (session: Session): Session => ({
    ...session,
    extensions: (session.extensions ?? []).map(e => ({ ...e, config: getExtension(e.extensionId)?.config ?? e.config })),
});

/** The caller must already have checked that this person may read the workspace. */
export async function enterWorkspace(workspaceId: string, opts: { name: string; canWrite: boolean; sessionName?: unknown }) {
    const [tree, session] = await Promise.all([
        inWorkspace(workspaceId, async () => {
            if (opts.canWrite) await seedWorkspace(workspaceId);
            return gitService.getFileTree(workspaceId);
        }),
        sessions.openSession(workspaceId, cleanSessionName(opts.sessionName), opts.name),
    ]);
    return { tree, session: withCurrentConfig(session) };
}
