import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// Lists the editor's files in index.html, so a page that leads to an editor can download them ahead of time
// (src/startPage.ts). Only the build knows their names.
const editorFiles = (): Plugin => ({
  name: 'editor-files',
  transformIndexHtml: {
    order: 'post',
    handler(_html, { bundle }) {
      const files = new Set<string>()
      const add = (file: string) => {
        const chunk = bundle?.[file]
        if (chunk?.type !== 'chunk' || files.has(`/${file}`)) return
        files.add(`/${file}`)
        chunk.imports.forEach(add)
      }
      for (const chunk of Object.values(bundle ?? {})) {
        if (chunk.type === 'chunk' && chunk.facadeModuleId?.endsWith('/components/Editor.tsx')) add(chunk.fileName)
      }
      if (files.size > 0) return [{ tag: 'meta', attrs: { name: 'editor-files', content: [...files].join(' ') }, injectTo: 'head' }]
    },
  },
})

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), editorFiles()],
  server: {
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
      '/auth': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      }
    }
  }
})
