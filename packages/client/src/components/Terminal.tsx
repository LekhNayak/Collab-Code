import { useState, useRef, useEffect, useCallback } from 'react';
import { executeCode, executeExamCode, getRunCompanions, type ExecutionResult } from '../api';
import { BrowserRunUnavailable, browserLanguage, runInBrowser, runWhere, setRunWhere } from '../run/browserRun';
import { RunSocketUnavailable, runOnServer, type ServerRun } from '../run/serverRun';

interface TerminalProps {
    id: string;
    visible: boolean; // a hidden terminal keeps its output, and a program in it keeps running
    examId?: string;
    // The workspace the active file belongs to: lets a run include the files next to it (imports, data files)
    workspaceId?: string;
    activeFile?: string;
    // Reads the active file's live editor content at the moment a command runs
    getActiveCode?: () => string;
    activeLanguage?: string;
    // File system callbacks
    onCreateFile?: (path: string, isFolder: boolean) => Promise<void>;
    onDeleteFile?: (path: string) => Promise<void>;
    onMoveFile?: (oldPath: string, newPath: string) => Promise<void>;
    onReadFile?: (path: string) => Promise<string>;
    onListFiles?: () => { name: string; path: string; type: string }[];
}

interface TerminalLine {
    type: 'input' | 'output' | 'error' | 'system';
    content: string;
}

// Map Monaco language IDs to Piston language names
const EXEC_LANG_MAP: Record<string, string> = {
    python: 'python',
    javascript: 'javascript',
    typescript: 'typescript',
    java: 'java',
    c: 'c',
    cpp: 'cpp',
    go: 'go',
    rust: 'rust',
    shell: 'bash',
};

// Map commands like "python", "node" etc. to Piston language names
const CMD_LANG_MAP: Record<string, string> = {
    python: 'python',
    python3: 'python',
    py: 'python',
    node: 'javascript',
    nodejs: 'javascript',
    ts: 'typescript',
    tsc: 'typescript',
    gcc: 'c',
    'g++': 'cpp',
    go: 'go',
    rustc: 'rust',
    bash: 'bash',
    sh: 'bash',
    java: 'java',
    javac: 'java',
};

export default function Terminal({
    id,
    visible,
    examId,
    workspaceId,
    activeFile,
    getActiveCode,
    activeLanguage,
    onCreateFile,
    onDeleteFile,
    onMoveFile,
    onReadFile,
    onListFiles,
}: TerminalProps) {
    const [lines, setLines] = useState<TerminalLine[]>([
        { type: 'system', content: '─── Colab Code Editor Terminal ───' },
        { type: 'system', content: 'Type "help" for available commands' },
    ]);
    const [input, setInput] = useState('');
    const [isRunning, setIsRunning] = useState(false);
    const bottomRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const [commandHistory, setCommandHistory] = useState<string[]>([]);
    const [historyIndex, setHistoryIndex] = useState(-1);
    const [cwd, setCwd] = useState('/');
    // A program running on the server (stoppable), and whether it reads what's typed (on a runner agent)
    const activeRun = useRef<ServerRun | null>(null);
    const [acceptsInput, setAcceptsInput] = useState(false);

    // Auto-scroll to bottom when new lines appear
    useEffect(() => {
        bottomRef.current?.scrollIntoView({ behavior: 'auto' });
    }, [lines, visible]);

    useEffect(() => {
        if (visible) inputRef.current?.focus();
    }, [visible]);

    const appendLine = useCallback((type: TerminalLine['type'], content: string) => {
        setLines(prev => [...prev, { type, content }]);
    }, []);

    const appendMultiLine = useCallback((type: TerminalLine['type'], text: string) => {
        if (!text) return;
        const newLines = text.split('\n').map(line => ({ type, content: line }));
        setLines(prev => [...prev, ...newLines]);
    }, []);

    // Output that arrives in pieces while a program runs: a piece without a final newline leaves its line open
    // for the next piece of the same stream
    const openStream = useRef<TerminalLine['type'] | null>(null);
    const streamText = useCallback((type: TerminalLine['type'], text: string) => {
        const parts = text.split('\n');
        const continues = openStream.current === type;
        if (text.endsWith('\n')) parts.pop();
        openStream.current = text.endsWith('\n') ? null : type;
        setLines(prev => {
            const next = prev.slice();
            let from = 0;
            if (continues && parts.length && next.length) {
                const last = next[next.length - 1];
                next[next.length - 1] = { ...last, content: last.content + parts[0] };
                from = 1;
            }
            for (let i = from; i < parts.length; i++) next.push({ type, content: parts[i] });
            return next;
        });
    }, []);

    // Resolve relative path to absolute workspace path
    const resolvePath = useCallback((inputPath: string): string => {
        if (inputPath.startsWith('/')) return inputPath;
        if (cwd === '/') return '/' + inputPath;
        return cwd + '/' + inputPath;
    }, [cwd]);

    const runCode = useCallback(async (code: string, language: string, label?: string) => {
        appendLine('system', `▶ Running ${label || 'code'} (${language})...`);
        setIsRunning(true);

        try {
            // Always the active file's code, so the files next to it are the ones it can import
            const source = workspaceId && activeFile ? { workspaceId, path: activeFile } : undefined;
            // Exams always run on the server: every run there is logged
            const inBrowser = !examId && runWhere() === 'browser' ? browserLanguage(language) : undefined;
            let result: ExecutionResult | null = null;
            if (inBrowser) {
                try {
                    const files = source ? await getRunCompanions(source, language).catch(() => []) : [];
                    const filename = activeFile?.split('/').pop() || (inBrowser === 'python' ? 'main.py' : 'main.js');
                    openStream.current = null;
                    result = await runInBrowser({ language: inBrowser, code, filename, files }, {
                        onLoading: () => appendLine('system', 'Loading Python in your browser (first run only)...'),
                        onOutput: (stream, text) => streamText(stream === 'stdout' ? 'output' : 'error', text),
                    });
                    openStream.current = null;
                    if (result.error) appendLine('error', result.error);
                    if (/\bEOFError\b|readFileSync\(0/.test(result.stderr ?? '') || /\bEOFError\b/.test(result.stdout ?? '')) {
                        appendLine('system', 'This program reads input, which a browser run can\'t type into. "runner server" runs it on the server, where you can.');
                    }
                } catch (err) {
                    if (!(err instanceof BrowserRunUnavailable)) throw err;
                    appendLine('system', `Couldn't run in the browser (${err.message}). Running on the server instead.`);
                }
            }
            // On the server through the run socket: output as it's printed, and with a runner, typing goes to the
            // program. Exams use HTTP, which logs every run.
            let runner: string | undefined;
            if (!result && !examId) {
                try {
                    openStream.current = null;
                    const run = runOnServer({ code, language, source }, {
                        onStart: info => {
                            runner = info.runner;
                            if (info.interactive) {
                                setAcceptsInput(true);
                                appendLine('system', 'Type input and press Enter. Ctrl+D ends the input, Ctrl+C stops the program.');
                            }
                        },
                        onOutput: (stream, text) => streamText(stream === 'stdout' ? 'output' : 'error', text),
                    });
                    activeRun.current = run;
                    result = await run.result;
                    openStream.current = null;
                    // Already shown as it arrived; what's left is the ending (a time-out, a compile error)
                    if (result.stderr) appendMultiLine('error', result.stderr);
                    if (result.error) appendLine('error', result.error);
                } catch (err) {
                    if (!(err instanceof RunSocketUnavailable)) throw err;
                } finally {
                    activeRun.current = null;
                    openStream.current = null;
                    setAcceptsInput(false);
                }
            }
            if (!result) {
                result = examId
                    ? await executeExamCode(examId, code, language, undefined, source)
                    : await executeCode(code, language, undefined, source);
                if (result.stdout) appendMultiLine('output', result.stdout);
                if (result.stderr) appendMultiLine('error', result.stderr);
                if (result.error) appendLine('error', result.error);
            }

            const exitInfo = result.exitCode !== undefined ? ` | exit: ${result.exitCode}` : '';
            const timeInfo = result.executionTime ? ` | ${result.executionTime}ms` : '';
            const whereInfo = result.jobId.startsWith('browser-') ? ' | in browser' : runner ? ` | on ${runner}` : '';
            appendLine('system', `─── ${result.status}${exitInfo}${timeInfo}${whereInfo} ───`);
        } catch (err: any) {
            appendLine('error', `Execution failed: ${err.message}`);
            appendLine('system', 'The code runner may be busy or unreachable. Try again in a moment.');
        } finally {
            setIsRunning(false);
        }
    }, [appendLine, appendMultiLine, streamText, examId, workspaceId, activeFile]);

    const handleCommand = useCallback(async (cmd: string) => {
        appendLine('input', `$ ${cmd}`);
        const trimmed = cmd.trim();
        const lower = trimmed.toLowerCase();

        if (!trimmed) return;

        // ---- Built-in commands ----

        if (lower === 'help') {
            appendLine('system', '═══ Available Commands ═══');
            appendLine('system', '');
            appendLine('system', '  File System:');
            appendLine('system', '    touch <file>        Create a new file');
            appendLine('system', '    mkdir <dir>         Create a new folder');
            appendLine('system', '    rm <path>           Delete a file or folder');
            appendLine('system', '    mv <src> <dest>     Move / rename a file');
            appendLine('system', '    cat <file>          Print file contents');
            appendLine('system', '    ls                  List files in workspace');
            appendLine('system', '    pwd                 Print working directory');
            appendLine('system', '    cd <dir>            Change directory');
            appendLine('system', '');
            appendLine('system', '  Code Execution:');
            appendLine('system', '    run                 Execute the active file');
            appendLine('system', '    python <file>       Run with Python');
            appendLine('system', '    node <file>         Run with Node.js');
            appendLine('system', '    go / java / rust    Run with other langs');
            appendLine('system', '    runner [browser|server]  Where Python and JavaScript run');
            appendLine('system', '');
            appendLine('system', '  Other:');
            appendLine('system', '    clear / cls         Clear terminal');
            appendLine('system', '    echo <msg>          Print a message');
            appendLine('system', '    lang                Show active language');
            appendLine('system', '    pwd                 Print working directory');
            return;
        }

        if (lower === 'clear' || lower === 'cls') {
            setLines([]);
            return;
        }

        if (lower === 'pwd') {
            appendLine('output', cwd);
            return;
        }

        // ---- File system commands ----
        const parts = trimmed.split(/\s+/);
        const cmdName = parts[0].toLowerCase();
        const args = parts.slice(1);

        // touch <file> [file2] ...
        if (cmdName === 'touch') {
            if (args.length === 0) {
                appendLine('error', 'Usage: touch <filename> [filename2] ...');
                return;
            }
            for (const arg of args) {
                try {
                    const fullPath = resolvePath(arg);
                    await onCreateFile?.(fullPath, false);
                    appendLine('output', `Created file: ${fullPath}`);
                } catch (err: any) {
                    appendLine('error', `touch: ${arg}: ${err.message}`);
                }
            }
            return;
        }

        // mkdir <dir> [dir2] ...
        if (cmdName === 'mkdir') {
            if (args.length === 0) {
                appendLine('error', 'Usage: mkdir <dirname> [dirname2] ...');
                return;
            }
            for (const arg of args) {
                try {
                    const fullPath = resolvePath(arg);
                    await onCreateFile?.(fullPath, true);
                    appendLine('output', `Created folder: ${fullPath}`);
                } catch (err: any) {
                    appendLine('error', `mkdir: ${arg}: ${err.message}`);
                }
            }
            return;
        }

        // rm <path> [path2] ...
        if (cmdName === 'rm' || cmdName === 'rmdir') {
            if (args.length === 0) {
                appendLine('error', 'Usage: rm <path> [path2] ...');
                return;
            }
            // Filter out flags like -r, -f, -rf
            const paths = args.filter(a => !a.startsWith('-'));
            if (paths.length === 0) {
                appendLine('error', 'Usage: rm <path>');
                return;
            }
            for (const arg of paths) {
                try {
                    const fullPath = resolvePath(arg);
                    await onDeleteFile?.(fullPath);
                    appendLine('output', `Deleted: ${fullPath}`);
                } catch (err: any) {
                    appendLine('error', `rm: ${arg}: ${err.message}`);
                }
            }
            return;
        }

        // mv <source> <destination>
        if (cmdName === 'mv' || cmdName === 'rename') {
            if (args.length < 2) {
                appendLine('error', 'Usage: mv <source> <destination>');
                return;
            }
            try {
                const oldPath = resolvePath(args[0]);
                const newPath = resolvePath(args[1]);
                await onMoveFile?.(oldPath, newPath);
                appendLine('output', `Moved: ${oldPath} → ${newPath}`);
            } catch (err: any) {
                appendLine('error', `mv: ${err.message}`);
            }
            return;
        }

        // cat <file>
        if (cmdName === 'cat') {
            if (args.length === 0) {
                appendLine('error', 'Usage: cat <filename>');
                return;
            }
            try {
                const fullPath = resolvePath(args[0]);
                const content = await onReadFile?.(fullPath);
                if (content !== undefined) {
                    appendMultiLine('output', content || '(empty file)');
                } else {
                    appendLine('error', 'cat: file read not available');
                }
            } catch (err: any) {
                appendLine('error', `cat: ${args[0]}: ${err.message}`);
            }
            return;
        }

        // ls [path]
        if (cmdName === 'ls' || cmdName === 'dir') {
            const fileList = onListFiles?.();
            if (!fileList) {
                appendLine('error', 'ls: file listing not available');
                return;
            }

            // If a path argument is given, filter to that folder
            const targetDir = args.length > 0 ? resolvePath(args[0]) : cwd;

            const filtered = fileList.filter(f => {
                const parentDir = f.path.substring(0, f.path.lastIndexOf('/')) || '/';
                return parentDir === targetDir || (targetDir === '/' && !f.path.slice(1).includes('/'));
            });

            if (filtered.length === 0) {
                appendLine('system', '(empty)');
            } else {
                // Sort: folders first
                filtered.sort((a, b) => {
                    if (a.type === b.type) return a.name.localeCompare(b.name);
                    return a.type === 'folder' ? -1 : 1;
                });
                for (const f of filtered) {
                    appendLine('output', `  ${f.name}${f.type === 'folder' ? '/' : ''}`);
                }
            }
            return;
        }

        // cd <dir>
        if (cmdName === 'cd') {
            if (args.length === 0 || args[0] === '/' || args[0] === '~') {
                setCwd('/');
                appendLine('system', 'Changed to /');
                return;
            }
            if (args[0] === '..') {
                const parent = cwd.substring(0, cwd.lastIndexOf('/')) || '/';
                setCwd(parent);
                appendLine('system', `Changed to ${parent}`);
                return;
            }
            const newDir = resolvePath(args[0]);
            // Check if dir exists in file list
            const fileList = onListFiles?.();
            const exists = fileList?.find(f => f.path === newDir && f.type === 'folder');
            if (exists) {
                setCwd(newDir);
                appendLine('system', `Changed to ${newDir}`);
            } else {
                appendLine('error', `cd: ${args[0]}: No such directory`);
            }
            return;
        }

        // ---- Code execution commands ----

        if (lower === 'run') {
            const activeCode = getActiveCode?.() ?? '';
            if (!activeCode || !activeLanguage) {
                appendLine('error', 'No active file to run. Open a file first.');
                return;
            }
            const execLang = EXEC_LANG_MAP[activeLanguage];
            if (!execLang) {
                appendLine('error', `Language "${activeLanguage}" not supported for execution.`);
                appendLine('system', `Supported: ${Object.keys(EXEC_LANG_MAP).join(', ')}`);
                return;
            }
            await runCode(activeCode, execLang, activeFile);
            return;
        }

        if (lower === 'runner' || lower.startsWith('runner ')) {
            const choice = lower.split(/\s+/)[1];
            if (choice === 'browser' || choice === 'server') {
                setRunWhere(choice);
            } else if (choice) {
                appendLine('error', 'Usage: runner browser | runner server');
                return;
            }
            appendLine('output', examId
                ? 'Runs in this exam happen on the server.'
                : runWhere() === 'browser'
                    ? 'Python and JavaScript run in your browser; other languages on the server. "runner server" to change.'
                    : 'Everything runs on the server. "runner browser" to run Python and JavaScript in your browser.');
            return;
        }

        if (lower === 'lang') {
            appendLine('output', `Language: ${activeLanguage || 'none'}`);
            appendLine('output', `File: ${activeFile || 'none'}`);
            return;
        }

        if (lower.startsWith('echo ')) {
            appendLine('output', cmd.substring(5));
            return;
        }

        // ---- Language execution commands ----
        if (CMD_LANG_MAP[cmdName]) {
            const activeCode = getActiveCode?.() ?? '';
            if (!activeCode) {
                appendLine('error', 'No file content. Open a file in the editor first.');
                return;
            }
            const label = parts.length > 1 ? parts.slice(1).join(' ') : activeFile;
            await runCode(activeCode, CMD_LANG_MAP[cmdName], label);
            return;
        }

        appendLine('error', `Unknown command: "${cmdName}". Type "help" for commands.`);
    }, [appendLine, appendMultiLine, runCode, getActiveCode, activeLanguage, activeFile, examId, cwd, resolvePath, onCreateFile, onDeleteFile, onMoveFile, onReadFile, onListFiles]);

    // A typed line goes to the running program; shown after a prompt it printed without a newline, as a terminal would
    const sendInput = (line: string) => {
        if (openStream.current) {
            openStream.current = null;
            setLines(prev => {
                const next = prev.slice();
                const last = next[next.length - 1];
                if (last) next[next.length - 1] = { ...last, content: last.content + line };
                return next;
            });
        } else {
            appendLine('input', line);
        }
        activeRun.current?.write(line + '\n');
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (acceptsInput && activeRun.current) {
            sendInput(input);
            setInput('');
            return;
        }
        if (isRunning || !input.trim()) return;
        const cmd = input;
        setInput('');
        setCommandHistory(prev => [cmd, ...prev]);
        setHistoryIndex(-1);
        await handleCommand(cmd);
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
        const key = e.key.toLowerCase(); // a capital letter with Caps Lock on
        if (activeRun.current && e.ctrlKey && !e.shiftKey && (key === 'c' || key === 'd')) {
            // Ctrl+C copies when text is selected, as usual
            if (key === 'c' && window.getSelection()?.toString()) return;
            e.preventDefault();
            if (key === 'c') {
                appendLine('system', '^C');
                activeRun.current.kill();
            } else if (acceptsInput) {
                if (input) sendInput(input);
                setInput('');
                appendLine('system', '^D');
                activeRun.current.end();
            }
            return;
        }
        if (acceptsInput) return; // no command history while typing into a program
        if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (commandHistory.length > 0 && historyIndex < commandHistory.length - 1) {
                const newIdx = historyIndex + 1;
                setHistoryIndex(newIdx);
                setInput(commandHistory[newIdx]);
            }
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (historyIndex > 0) {
                const newIdx = historyIndex - 1;
                setHistoryIndex(newIdx);
                setInput(commandHistory[newIdx]);
            } else {
                setHistoryIndex(-1);
                setInput('');
            }
        }
    };

    // Build prompt showing cwd
    const promptDir = cwd === '/' ? '~' : cwd.split('/').pop() || '~';

    return (
        <div
            className="terminal-container"
            onClick={() => inputRef.current?.focus()}
        >
            {/* A log: new output is read out as it arrives */}
            <div className="terminal-lines" role="log" aria-label="Terminal output">
                {lines.map((line, i) => (
                    <div key={`${id}-${i}`} className={`terminal-line terminal-line--${line.type}`}>
                        {line.content || '\u00A0'}
                    </div>
                ))}
                <div ref={bottomRef} />
            </div>
            <form onSubmit={handleSubmit} className="terminal-input-row">
                <span className="terminal-prompt-char">
                    {acceptsInput ? '›' : isRunning ? '⏳' : <>{promptDir} $</>}
                </span>
                <input
                    ref={inputRef}
                    type="text"
                    aria-label={acceptsInput ? 'Program input' : 'Terminal command'}
                    className="terminal-cmd-input"
                    value={input}
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={handleKeyDown}
                    disabled={isRunning && !acceptsInput}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder={acceptsInput ? 'Input for the program (Enter sends a line)' : isRunning ? 'Running...' : 'Type a command...'}
                />
            </form>
        </div>
    );
}
