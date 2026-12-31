import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource/inter/latin-400.css'
import '@fontsource/inter/latin-500.css'
import '@fontsource/inter/latin-600.css'
import '@fontsource/inter/latin-700.css'
import './index.css'
import App from './App.tsx'
import { warmUpServer } from './serverStatus'
import { startPage } from './startPage'

// Start waking the API (free plan, sleeps when idle) while the page renders
warmUpServer()
startPage()

// After a deploy, a tab opened on the previous version asks for code chunks that no longer exist.
// Reload once to pick up the new version instead of showing a broken page.
// (At most once per 10 seconds, so a chunk that is really broken can't cause a reload loop.)
window.addEventListener('vite:preloadError', event => {
  const key = 'reloaded-for-new-version'
  const last = Number(sessionStorage.getItem(key)) || 0
  if (Date.now() - last < 10_000) return
  sessionStorage.setItem(key, String(Date.now()))
  event.preventDefault()
  window.location.reload()
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
