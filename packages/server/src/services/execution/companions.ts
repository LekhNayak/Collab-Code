// Files that go along with the file being run, so a program split over several files works: `import utils` in
// Python or `require('./utils')` in JavaScript, and reading a data file such as input.txt next to it.
//
// Same folder only, flattened (the runners place extra files next to the program). Taken from disk after pending
// edits are saved, so they match what people see in their editors.

import fs from 'fs';
import path from 'path';
import { gitService } from '../GitService';
import { inWorkspace } from '../../collab/workspace';
import { flushWorkspace } from '../../collab/persistence';

const SOURCE_EXTENSIONS: Record<string, string[]> = {
    python: ['.py'],
    javascript: ['.js', '.mjs', '.cjs', '.json'],
};
const DATA_EXTENSIONS = ['.txt', '.csv', '.json', '.in', '.dat', '.tsv'];
const MAX_FILES = 30;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;

export const supportsCompanions = (language: string) => language.toLowerCase() in SOURCE_EXTENSIONS;

export async function companionFiles(workspaceId: string, mainPath: string, language: string): Promise<Array<{ file: string; code: string }>> {
    const sources = SOURCE_EXTENSIONS[language.toLowerCase()];
    if (!sources) return [];
    const mainAbs = gitService.resolveFilePath(workspaceId, mainPath.replace(/^\/+/, ''));
    const dir = path.dirname(mainAbs);

    return inWorkspace(workspaceId, async () => {
        await flushWorkspace(workspaceId);
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
            return [];
        }
        const files: Array<{ file: string; code: string }> = [];
        let total = 0;
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (files.length >= MAX_FILES) break;
            if (!entry.isFile()) continue;
            const abs = path.join(dir, entry.name);
            if (abs === mainAbs) continue;
            // The runner names the program itself prog.*: a file of that name would replace it
            if (/^prog\./i.test(entry.name)) continue;
            const ext = path.extname(entry.name).toLowerCase();
            if (!sources.includes(ext) && !DATA_EXTENSIONS.includes(ext)) continue;
            const stat = await fs.promises.stat(abs);
            if (stat.size > MAX_FILE_BYTES || total + stat.size > MAX_TOTAL_BYTES) continue;
            const buf = await fs.promises.readFile(abs);
            if (buf.subarray(0, 8000).includes(0)) continue; // binary
            files.push({ file: entry.name, code: buf.toString('utf8') });
            total += stat.size;
        }
        return files;
    });
}
