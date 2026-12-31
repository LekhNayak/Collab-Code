import type * as Y from 'yjs';

// Stands in for the editor while Monaco (several MB) loads and starts: the beginning of the file as plain text, placed
// where Monaco will put it, so there is something to read as soon as the file arrives.
export default function CodePreview({ ytext }: { ytext: Y.Text | null }) {
    const text = ytext?.toString().split('\n', 100).join('\n').slice(0, 20_000);
    return (
        <div className="h-full w-full overflow-hidden">
            <div role="status" className={text ? 'sr-only' : 'p-5 font-mono text-[13px] text-fg-3'}>Loading editor...</div>
            {text && (
                <pre aria-hidden className="code-preview m-0 pl-[67px] pt-[18px] text-[14px] leading-[19px] text-fg" style={{ fontFamily: "'Cascadia Code', 'Fira Code', Consolas, monospace" }}>
                    {text}
                </pre>
            )}
        </div>
    );
}
