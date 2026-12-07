import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// base './' makes every asset path relative, so the built folder works from any URL
// (site root, a sub-folder, or an iframe embedded in Webflow).
export default defineConfig({
  base: './',
  plugins: [react()],
  worker: { format: 'es' },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
})
