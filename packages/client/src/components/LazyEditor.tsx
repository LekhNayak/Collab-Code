import { lazy, Suspense, useState, type ComponentProps } from 'react';
import type Editor from './Editor';
import CodePreview from './CodePreview';
import { startEditor } from './startEditor';

const CodeEditor = lazy(startEditor);

// The code editor, for pages that must not wait for Monaco (several MB). The file's text shows as soon as it arrives;
// the editor then starts and takes its place, and stays for every file after that.
export default function LazyEditor(props: ComponentProps<typeof Editor>) {
    const [started, setStarted] = useState(false);
    if (props.ytext && !started) setStarted(true);
    return (
        <Suspense fallback={<CodePreview ytext={props.ytext} />}>
            {started ? <CodeEditor {...props} /> : <CodePreview ytext={null} />}
        </Suspense>
    );
}
