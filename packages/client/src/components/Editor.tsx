import { memo, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import Editor, { type OnMount } from '@monaco-editor/react';
import type * as Monaco from 'monaco-editor';
import type * as Y from 'yjs';
import type { WebsocketProvider } from 'y-websocket';
import { sendExamAlert } from '../api';
import { MonacoBinding } from '../collab/monacoBinding';
import { editorAriaLabel, monacoThemeFor } from '../monacoSetup';
import CodePreview from './CodePreview';
import EditorKeyboardHint from './EditorKeyboardHint';
import { useTheme } from '../contexts/theme';

interface CodeEditorProps {
    path: string;                  // active file
    language: string;
    ytext: Y.Text | null;          // the active file's shared text; null while it is loading
    preview?: string;              // its beginning, when that is here before the shared text
    openPaths: string[];           // models are kept for open tabs and disposed when a tab closes
    awareness: WebsocketProvider['awareness'] | null;
    roomId?: string;
    examId?: string; // resolved exam UUID for alert API calls
    readOnly?: boolean;
    onCursorChange?: (line: number, column: number) => void;
    onAlert?: (message: string) => void;
    // Move the cursor here once this file is shown (a search result); `key` makes repeated requests distinct
    reveal?: { path: string; line: number; column: number; key: number } | null;
    ref?: Ref<{ focus: () => void }>;
}

interface OpenModel {
    ytext: Y.Text;
    model: Monaco.editor.ITextModel;
    binding: MonacoBinding;
}

// A single Monaco instance for the whole IDE. Each open tab gets its own model bound to its
// shared text, so switching tabs is just editor.setModel() — no remount, no reconnect — and
// background tabs keep receiving collaborators' edits.
function CodeEditor({
    path,
    language,
    ytext,
    preview,
    openPaths,
    awareness,
    roomId,
    examId,
    readOnly = false,
    onCursorChange,
    onAlert,
    reveal,
    ref,
}: CodeEditorProps) {
    const { theme: appTheme } = useTheme();
    const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
    const monacoRef = useRef<typeof Monaco | null>(null);
    const [ready, setReady] = useState(false);
    const [shown, setShown] = useState(false); // a file is in the editor: until then its beginning covers the empty editor
    // The mounted editor, for the keyboard hint (refs can't be read while rendering)
    const [mounted, setMounted] = useState<{ editor: Monaco.editor.IStandaloneCodeEditor } | null>(null);
    const models = useRef(new Map<string, OpenModel>());
    const viewStates = useRef(new Map<string, Monaco.editor.ICodeEditorViewState | null>());
    const shownPath = useRef('');
    useImperativeHandle(ref, () => ({ focus: () => editorRef.current?.focus() }), []);
    const cursorCallback = useRef(onCursorChange);
    useEffect(() => {
        cursorCallback.current = onCursorChange;
    });

    const disposeModel = (p: string) => {
        const entry = models.current.get(p);
        if (!entry) return;
        if (editorRef.current?.getModel() === entry.model) editorRef.current.setModel(null);
        entry.model.dispose(); // also destroys the binding
        models.current.delete(p);
    };

    // Exam mode copy/paste restrictions
    useEffect(() => {
        if (!roomId?.startsWith('EX-') || !examId) return;

        const handleCopy = (e: ClipboardEvent) => {
            const selection = window.getSelection()?.toString() || '';
            if (selection.length > 50) {
                e.preventDefault();
                onAlert?.('Copy limit exceeded! You cannot copy more than 50 characters in exam mode.');
                return;
            }
            if (selection.length > 20) {
                sendExamAlert(examId, selection.length, `COPY: ${selection}`).catch(() => {});
            }
        };

        const handlePaste = (e: ClipboardEvent) => {
            const text = e.clipboardData?.getData('text/plain') || '';
            if (text.length > 50) {
                e.preventDefault();
                onAlert?.('Paste limit exceeded! You cannot paste more than 50 characters in exam mode.');
                return;
            }
            if (text.length > 20) {
                sendExamAlert(examId, text.length, `PASTE: ${text}`).catch(() => {});
            }
        };

        document.addEventListener('copy', handleCopy, true);
        document.addEventListener('paste', handlePaste, true);

        return () => {
            document.removeEventListener('copy', handleCopy, true);
            document.removeEventListener('paste', handlePaste, true);
        };
    }, [roomId, examId, onAlert]);

    // Dynamic cursor labels: inject CSS with collaborators' names and colors
    useEffect(() => {
        if (!awareness) return;
        const styleEl = document.createElement('style');
        document.head.appendChild(styleEl);
        let shown = '';

        // Awareness changes on every remote cursor move; the CSS only depends on who is here and their
        // name and color, so rebuild it only when that changes
        const updateCursorLabels = () => {
            const people: string[] = [];
            awareness.getStates().forEach((state, clientId) => {
                if (clientId !== awareness.clientID && state.user) people.push(`${clientId}:${state.user.name}:${state.user.color}`);
            });
            const signature = people.join('|');
            if (signature === shown) return;
            shown = signature;

            let css = '';
            awareness.getStates().forEach((state, clientId) => {
                if (clientId === awareness.clientID) return;
                const user = state.user;
                if (!user) return;
                const uColor = user.color || '#f44747';
                const name = user.name || 'Anonymous';
                const safeName = name.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
                css += `
                  .yRemoteSelectionHead-${clientId} {
                    position: relative;
                    border-left: 2px solid ${uColor} !important;
                    border-top: 2px solid ${uColor} !important;
                    margin-left: -1px;
                  }
                  .yRemoteSelectionHead-${clientId}::after {
                    content: "${safeName}";
                    position: absolute;
                    top: -18px;
                    left: -1px;
                    background: ${uColor};
                    color: #111113;
                    font-size: 10px;
                    font-weight: 700;
                    font-family: system-ui, sans-serif;
                    padding: 1px 6px;
                    border-radius: 3px 3px 3px 0;
                    white-space: nowrap;
                    pointer-events: none;
                    line-height: 16px;
                    z-index: 100;
                  }
                  .yRemoteSelection-${clientId} {
                    background-color: ${uColor}33 !important;
                  }
                `;
            });
            styleEl.textContent = css;
        };

        awareness.on('change', updateCursorLabels);
        updateCursorLabels();
        return () => {
            awareness.off('change', updateCursorLabels);
            styleEl.remove();
        };
    }, [awareness]);

    // Show the active file: reuse its model if the tab was opened before, otherwise create one
    useEffect(() => {
        const editor = editorRef.current;
        const monaco = monacoRef.current;
        if (!ready || !editor || !monaco) return;

        if (shownPath.current && editor.getModel()) {
            viewStates.current.set(shownPath.current, editor.saveViewState());
        }

        let entry = path ? models.current.get(path) : undefined;
        if (entry && entry.ytext !== ytext) {
            // The file was reloaded into a new shared text (e.g. after being deleted and recreated)
            disposeModel(path);
            entry = undefined;
        }

        if (!path || !ytext) {
            editor.setModel(null);
            shownPath.current = '';
        } else {
            if (!entry) {
                const uri = monaco.Uri.from({ scheme: 'file', path });
                monaco.editor.getModel(uri)?.dispose();
                const model = monaco.editor.createModel(ytext.toString(), language, uri);
                // The shared text only ever contains "\n" (the server normalizes line endings);
                // Monaco would otherwise default to CRLF on Windows and shift every offset
                model.setEOL(monaco.editor.EndOfLineSequence.LF);
                entry = { ytext, model, binding: new MonacoBinding(monaco, ytext, model, editor, awareness) };
                models.current.set(path, entry);
            }
            if (entry.model.getLanguageId() !== language) {
                monaco.editor.setModelLanguage(entry.model, language);
            }
            if (editor.getModel() !== entry.model) {
                editor.setModel(entry.model);
                const viewState = viewStates.current.get(path);
                if (viewState) editor.restoreViewState(viewState);
                editor.focus();
            }
            entry.binding.rerender();
            entry.binding.publishSelection();
            shownPath.current = path;
        }
        awareness?.setLocalStateField('activeFile', path || null);
    }, [ready, path, ytext, language, awareness]);

    // Jump to a requested position once its file's model is the one shown (the text may arrive after the request)
    const revealed = useRef(0);
    useEffect(() => {
        const editor = editorRef.current;
        if (!ready || !editor || !reveal || reveal.key === revealed.current) return;
        if (reveal.path !== path || !ytext || editor.getModel() !== models.current.get(path)?.model) return;
        revealed.current = reveal.key;
        editor.setPosition({ lineNumber: reveal.line, column: reveal.column });
        editor.revealLineInCenter(reveal.line);
        editor.focus();
    }, [ready, reveal, path, ytext]);

    // Dispose models of closed tabs
    useEffect(() => {
        const open = new Set(openPaths);
        [...models.current.keys()].forEach(p => {
            if (!open.has(p)) {
                disposeModel(p);
                viewStates.current.delete(p);
            }
        });
    }, [openPaths]);

    // Dispose everything on unmount
    useEffect(() => () => {
        [...models.current.keys()].forEach(disposeModel);
    }, []);

    const handleMount: OnMount = (editor, monaco) => {
        editorRef.current = editor;
        monacoRef.current = monaco;
        editor.onDidChangeCursorPosition((e) => {
            cursorCallback.current?.(e.position.lineNumber, e.position.column);
        });
        // Drop the placeholder model the wrapper creates; every file gets its own model above
        const placeholder = editor.getModel();
        editor.setModel(null);
        placeholder?.dispose();
        editor.onDidChangeModel(e => {
            if (e.newModelUrl) setShown(true);
        });
        setReady(true);
        setMounted({ editor });
    };

    const fileName = path ? path.split('/').pop() : '';
    const label = `${readOnly ? 'Read-only code' : 'Code'} editor${fileName ? `, ${fileName}` : ''}`;
    // The wrapper calls editor.updateOptions() whenever this object changes, so only rebuild it when
    // something in it does (not on every render)
    const options = useMemo<Monaco.editor.IStandaloneEditorConstructionOptions>(() => ({
        fontSize: 14,
        fontFamily: "'Cascadia Code', 'Fira Code', Consolas, monospace",
        fontLigatures: true,
        minimap: { enabled: true },
        scrollBeyondLastLine: false,
        wordWrap: 'off',
        tabSize: 2,
        renderWhitespace: 'selection',
        smoothScrolling: true,
        cursorBlinking: 'smooth',
        cursorSmoothCaretAnimation: 'on',
        bracketPairColorization: { enabled: true },
        padding: { top: 18 }, // room for a remote cursor's name tag above line 1
        automaticLayout: true,
        // Never let Monaco rewrite a file's line terminators on open (that would mark it unsaved)
        unusualLineTerminators: 'off',
        readOnly,
        ariaLabel: readOnly ? label : editorAriaLabel(label),
    }), [readOnly, label]);

    return (
        <div className="editor-host">
        <Editor
            height="100%"
            theme={monacoThemeFor(appTheme)}
            keepCurrentModel
            onMount={handleMount}
            loading={null}
            options={options}
        />
        {!shown && (
            <div className="absolute inset-0 z-[1]" style={{ background: 'var(--bg-primary)' }}>
                <CodePreview ytext={ytext} early={preview} />
            </div>
        )}
        {/* In a read-only editor, Tab moves on anyway */}
        {!readOnly && <EditorKeyboardHint editor={mounted?.editor ?? null} />}
        </div>
    );
}

export default memo(CodeEditor);
