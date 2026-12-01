import { memo, useEffect, useRef, useState } from 'react';
import { CaseSensitive, Regex } from 'lucide-react';
import { searchWorkspace, type SearchResponse } from '../api';

interface SearchPanelProps {
    workspaceId: string;
    onOpen: (path: string, line: number, column: number) => void;
}

const DEBOUNCE_MS = 300;

// Search across the workspace's files. Results update as you type; choosing one opens the file at that line.
function SearchPanel({ workspaceId, onOpen }: SearchPanelProps) {
    const [query, setQuery] = useState('');
    const [matchCase, setMatchCase] = useState(false);
    const [regex, setRegex] = useState(false);
    const [result, setResult] = useState<SearchResponse | null>(null);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const latest = useRef<AbortController | null>(null);

    useEffect(() => {
        latest.current?.abort();
        if (!query.trim()) return; // nothing to search: the results below are hidden while the box is empty
        const controller = new AbortController();
        latest.current = controller;
        const timer = setTimeout(() => {
            setBusy(true);
            searchWorkspace(workspaceId, query, { regex, matchCase }, controller.signal)
                .then(r => {
                    setResult(r);
                    setError('');
                })
                .catch(err => {
                    if (controller.signal.aborted) return;
                    setResult(null);
                    setError(err instanceof Error ? err.message : 'Search failed');
                })
                .finally(() => {
                    if (!controller.signal.aborted) setBusy(false);
                });
        }, DEBOUNCE_MS);
        return () => {
            clearTimeout(timer);
            controller.abort();
        };
    }, [workspaceId, query, regex, matchCase]);

    const searching = !!query.trim();
    const shown = searching ? result : null;
    const summary = !searching
        ? ''
        : error
        ? error
        : busy
            ? 'Searching…'
            : result
                ? result.totalMatches === 0
                    ? 'No results'
                    : `${result.totalMatches}${result.truncated ? '+' : ''} result${result.totalMatches === 1 ? '' : 's'} in ${result.files.length} file${result.files.length === 1 ? '' : 's'}`
                : '';

    return (
        <div className="search-panel">
            <div className="search-box">
                <input
                    className="search-input"
                    type="search"
                    aria-label="Search in files"
                    placeholder="Search"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                    spellCheck={false}
                />
                <button
                    type="button"
                    className="search-toggle"
                    aria-label="Match case"
                    title="Match case"
                    aria-pressed={matchCase}
                    onClick={() => setMatchCase(v => !v)}
                >
                    <CaseSensitive size={16} />
                </button>
                <button
                    type="button"
                    className="search-toggle"
                    aria-label="Use regular expression"
                    title="Use regular expression"
                    aria-pressed={regex}
                    onClick={() => setRegex(v => !v)}
                >
                    <Regex size={16} />
                </button>
            </div>
            {/* Present from the start so screen readers announce the count when it changes */}
            <div className={`search-summary${searching && error ? ' error' : ''}`} role="status" aria-live="polite">{summary}</div>
            {shown && shown.files.length > 0 && (
                <ul className="search-results" aria-label="Search results">
                    {shown.files.map(file => (
                        <li key={file.path}>
                            <div className="search-file" title={file.path}>
                                <span className="search-file-name">{file.path.split('/').pop()}</span>
                                <span className="search-file-dir">{file.path.split('/').slice(1, -1).join('/')}</span>
                                <span className="search-file-count">{file.matches.length}</span>
                            </div>
                            <ul>
                                {file.matches.map(m => (
                                    <li key={`${m.line}:${m.column}`}>
                                        <button
                                            type="button"
                                            className="search-match"
                                            onClick={() => onOpen(file.path, m.line, m.column)}
                                            aria-label={`${file.path}, line ${m.line}: ${m.preview}`}
                                        >
                                            <span className="search-match-line" aria-hidden>{m.line}</span>
                                            <span className="search-match-text" aria-hidden>
                                                {m.preview.slice(0, m.previewStart)}
                                                <mark>{m.preview.slice(m.previewStart, m.previewStart + m.length)}</mark>
                                                {m.preview.slice(m.previewStart + m.length)}
                                            </span>
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

export default memo(SearchPanel);
