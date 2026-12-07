import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// When embedded in an iframe (e.g. on a Webflow page), tell the parent page how tall
// the app is so the embed snippet can resize the iframe on phones, where panels stack.
if (window.parent !== window) {
  let last = 0
  const report = () => {
    const h = Math.ceil(document.documentElement.scrollHeight)
    if (h !== last) {
      last = h
      window.parent.postMessage({ type: 'mesh-mold-maker:height', height: h }, '*')
    }
  }
  new ResizeObserver(report).observe(document.body)
  window.addEventListener('load', report)
}
