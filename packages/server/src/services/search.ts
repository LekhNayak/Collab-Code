// Searches a workspace's files for text or a regular expression (the IDE's Search panel).
//
// Workspaces are small (the database keeps at most 2,000 files and 20 MB of them), so a plain scan in Node is fast
// enough and uses the same regular-expression rules as the editor. It skips the folders the file tree hides, binary
// files and files over the editor's size limit, yields to the event loop as it goes so other requests keep
// flowing, and stops at a result cap or a time budget.

import fs from 'fs';
import path from 'path';

export interface SearchOptions {
    query: string;
    regex: boolean;
    matchCase: boolean;
    maxResults?: number;
}

export interface SearchMatch {
    line: number;    // 1-based
    column: number;  // 1-based, in the full line
    length: number;
    preview: string; // the line, trimmed around the match
    previewStart: number; // where the match starts in `preview`
}

export interface SearchFileResult {
    path: string; // "/src/a.ts"
    matches: SearchMatch[];
}

export interface SearchResult {
    files: SearchFileResult[];
    totalMatches: number;
    truncated: boolean;
}

const SKIP_DIRS = new Set(['.git', 'node_modules']);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_RESULTS = 500;
const MAX_PER_FILE = 100;
const MAX_LINE_SCAN = 4000;   // characters of a line searched (a regex on a huge minified line could take long)
const PREVIEW_CHARS = 160;
const TIME_BUDGET_MS = 4000;

export class SearchError extends Error {}

function makePattern(opts: SearchOptions): RegExp {
    const source = opts.regex ? opts.query : opts.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
        return new RegExp(source, opts.matchCase ? 'g' : 'gi');
    } catch (err: any) {
        throw new SearchError(`Invalid regular expression: ${err.message}`);
    }
}

// The line around a match: from up to 40 characters before it (indentation skipped), cut with "…"
export function preview(line: string, index: number, length: number): { preview: string; previewStart: number } {
    const indent = line.length - line.trimStart().length;
    const start = Math.max(Math.min(indent, index), index - 40);
    const end = Math.min(line.length, Math.max(start + PREVIEW_CHARS, index + length));
    const lead = start > indent ? '…' : '';
    return {
        preview: lead + line.slice(start, end) + (end < line.length ? '…' : ''),
        previewStart: lead.length + index - start,
    };
}

async function listFiles(root: string): Promise<string[]> {
    const out: string[] = [];
    const visit = async (dir: string) => {
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (SKIP_DIRS.has(entry.name)) continue;
            const abs = path.join(dir, entry.name);
            if (entry.isDirectory()) await visit(abs);
            else if (entry.isFile()) out.push(abs);
        }
    };
    await visit(root);
    return out;
}

export async function searchWorkspace(root: string, opts: SearchOptions): Promise<SearchResult> {
    const query = opts.query;
    if (!query) return { files: [], totalMatches: 0, truncated: false };
    const pattern = makePattern(opts);
    const maxResults = Math.min(opts.maxResults ?? MAX_RESULTS, MAX_RESULTS);
    const started = Date.now();
    const files: SearchFileResult[] = [];
    let total = 0;
    let truncated = false;

    const all = await listFiles(root);
    for (const [n, abs] of all.entries()) {
        if (n % 25 === 0) await new Promise(resolve => setImmediate(resolve));
        if (Date.now() - started > TIME_BUDGET_MS) {
            truncated = true;
            break;
        }
        let buf: Buffer;
        try {
            const stat = await fs.promises.stat(abs);
            if (stat.size > MAX_FILE_BYTES) continue;
            buf = await fs.promises.readFile(abs);
        } catch {
            continue;
        }
        if (buf.subarray(0, 8000).includes(0)) continue; // binary
        const lines = buf.toString('utf8').split(/\r?\n/);
        const matches: SearchMatch[] = [];
        for (let i = 0; i < lines.length && matches.length < MAX_PER_FILE; i++) {
            const line = lines[i].length > MAX_LINE_SCAN ? lines[i].slice(0, MAX_LINE_SCAN) : lines[i];
            pattern.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = pattern.exec(line)) && matches.length < MAX_PER_FILE) {
                if (m[0].length === 0) {
                    pattern.lastIndex++; // an empty match (e.g. "a*"): move on instead of looping
                    continue;
                }
                matches.push({ line: i + 1, column: m.index + 1, length: m[0].length, ...preview(lines[i], m.index, m[0].length) });
            }
        }
        if (matches.length === 0) continue;
        const rel = '/' + path.relative(root, abs).split(path.sep).join('/');
        const room = maxResults - total;
        files.push({ path: rel, matches: matches.slice(0, room) });
        total += Math.min(matches.length, room);
        if (total >= maxResults) {
            truncated = true;
            break;
        }
    }
    return { files, totalMatches: total, truncated };
}
