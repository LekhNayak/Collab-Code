import { Router, Request, Response } from 'express';
import { enqueueExecution, getExecutionResult, executeDirectly } from '../services/executionService';
import { executionLimiter } from '../middleware/rateLimiter';
import { companionFiles, supportsCompanions } from '../services/execution/companions';
import { isValidWorkspaceId } from '../services/WorkspaceStore';
import { canAccessWorkspace } from '../collab/workspace';
import { filesAccessError } from '../collab/rooms';

const router = Router();

// The files next to the one being run (multi-file programs), when the request says which workspace file it is
// and the person may read that workspace. Any problem: run the file on its own, as before.
export async function companionsFor(req: Request, from: 'body' | 'query' = 'body'): Promise<Array<{ file: string; code: string }> | undefined> {
    return companionsForParams((from === 'body' ? req.body : req.query) ?? {}, (req as any).user?.id);
}

export async function companionsForParams(
    params: { workspaceId?: unknown; path?: unknown; language?: unknown }, userId: string | undefined,
): Promise<Array<{ file: string; code: string }> | undefined> {
    const { workspaceId, path: filePath, language } = params;
    if (typeof workspaceId !== 'string' || typeof filePath !== 'string' || typeof language !== 'string') return undefined;
    if (!supportsCompanions(language) || !isValidWorkspaceId(workspaceId) || !canAccessWorkspace(workspaceId, userId)) return undefined;
    try {
        if (await filesAccessError(workspaceId, userId, false)) return undefined;
        const files = await companionFiles(workspaceId, filePath, language);
        return files.length ? files : undefined;
    } catch {
        return undefined;
    }
}

// Aborts when the client disconnects before the response is sent, so a run still waiting for a Wandbox
// slot doesn't spend one after the browser has given up
export function clientGone(res: Response): AbortSignal {
    const controller = new AbortController();
    res.on('close', () => {
        if (!res.writableFinished) controller.abort();
    });
    return controller.signal;
}

// Execute code (queued)
router.post('/run', executionLimiter, async (req: Request, res: Response) => {
    const { code, language, stdin, args } = req.body;

    if (!code || !language) {
        return res.status(400).json({ error: 'code and language are required' });
    }

    try {
        const jobId = await enqueueExecution({ code, language, stdin, args, signal: clientGone(res) });
        res.status(202).json({ jobId, status: 'queued' });
    } catch (error: any) {
        res.status(500).json({ error: error.message || 'Failed to enqueue execution' });
    }
});

// Execute code directly (synchronous, no queue)
router.post('/run/direct', executionLimiter, async (req: Request, res: Response) => {
    const { code, language, stdin, args } = req.body;

    if (!code || !language) {
        return res.status(400).json({ error: 'code and language are required' });
    }

    try {
        const files = await companionsFor(req);
        const result = await executeDirectly({ code, language, stdin, args, files, signal: clientGone(res) });
        if (!res.headersSent && !res.destroyed) res.status(200).json(result);
    } catch (error: any) {
        res.status(500).json({ error: error.message || 'Execution failed' });
    }
});

// The same files, for a run that happens in the browser (Python with Pyodide, JavaScript in a worker)
router.get('/companions', async (req: Request, res: Response) => {
    res.json({ files: (await companionsFor(req, 'query')) ?? [] });
});

// Get execution result
router.get('/result/:jobId', (req: Request, res: Response) => {
    const { jobId } = req.params;
    const result = getExecutionResult(jobId);

    if (!result) {
        return res.status(404).json({ error: 'Job not found' });
    }

    res.status(200).json(result);
});

export default router;
