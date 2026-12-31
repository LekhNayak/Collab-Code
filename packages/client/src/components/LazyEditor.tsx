import { lazy, Suspense, type ComponentProps } from 'react';
import type Editor from './Editor';
import CodePreview from './CodePreview';
import { startEditor } from './startEditor';

const CodeEditor = lazy(startEditor);

// The code editor, for pages that must not wait for Monaco (several MB): what the page has to show is painted first, then
// the editor starts. Until it shows the file itself, the beginning of the file stands in for it.
export default function LazyEditor(props: ComponentProps<typeof Editor>) {
    return (
        <Suspense fallback={<CodePreview ytext={props.ytext} early={props.preview} />}>
            <CodeEditor {...props} />
        </Suspense>
    );
}
