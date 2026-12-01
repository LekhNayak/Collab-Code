// File name -> Monaco language id. Kept apart from Editor.tsx so screens can use it without pulling in
// Monaco itself (several MB), which loads only when an editor is shown.

const languageMap: Record<string, string> = {
    js: 'javascript',
    jsx: 'javascript',
    ts: 'typescript',
    tsx: 'typescript',
    py: 'python',
    html: 'html',
    css: 'css',
    scss: 'scss',
    json: 'json',
    md: 'markdown',
    sql: 'sql',
    yaml: 'yaml',
    yml: 'yaml',
    sh: 'shell',
    bash: 'shell',
    java: 'java',
    c: 'c',
    h: 'c',
    cpp: 'cpp',
    cc: 'cpp',
    cxx: 'cpp',
    hpp: 'cpp',
    go: 'go',
    rs: 'rust',
    env: 'plaintext',
    gitignore: 'plaintext',
    prisma: 'plaintext',
};

export function getLanguageFromFilename(filename: string): string {
    const ext = filename.split('.').pop()?.toLowerCase() || '';
    return languageMap[ext] || languageMap[filename.toLowerCase()] || 'plaintext';
}
