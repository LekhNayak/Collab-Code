import { useEffect, useReducer, useSyncExternalStore } from 'react';
import type * as Monaco from 'monaco-editor';
// @ts-expect-error Monaco's own switch for what Tab does: part of its internals, so it has no types
import { TabFocus } from 'monaco-editor/esm/vs/editor/browser/config/tabFocus.js';
import { TAB_FOCUS_SHORTCUT } from '../monacoSetup';

const onTabModeChange = (changed: () => void) => {
    const sub = TabFocus.onDidChangeTabFocus(changed);
    return () => sub.dispose();
};
const tabLeavesEditor = (): boolean => TabFocus.getTabFocusMode();

// While the editor has focus, a small note in its corner says what Tab does and how to change it, so a keyboard user is
// never stuck inside the editor (WCAG 2.1.2). Screen readers get the same through the editor's accessible name, and
// Monaco announces the new mode itself when it is switched.
export default function EditorKeyboardHint({ editor }: { editor: Monaco.editor.IStandaloneCodeEditor | null }) {
    // The editor owns the focus; re-render when it moves in or out
    const [, refresh] = useReducer((n: number) => n + 1, 0);
    const leaves = useSyncExternalStore(onTabModeChange, tabLeavesEditor);

    useEffect(() => {
        if (!editor) return;
        const subs = [editor.onDidFocusEditorText(refresh), editor.onDidBlurEditorText(refresh)];
        return () => subs.forEach(s => s.dispose());
    }, [editor]);

    if (!editor || !editor.hasTextFocus()) return null;
    return (
        <div className="editor-kbd-hint" aria-hidden>
            Tab key: {leaves ? 'leaves the editor' : 'indents the code'} · <kbd>{TAB_FOCUS_SHORTCUT}</kbd> to change
        </div>
    );
}
