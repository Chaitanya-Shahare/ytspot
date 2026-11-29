import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {},
  // The app's bridge, the hidden BotGuard page's (see main/botguard.ts), and the video's own page
  // (preload/video.ts: the mouse's Back/Forward buttons, see App.tsx).
  preload: { build: { rollupOptions: { input: { index: 'src/preload/index.ts', botguard: 'src/preload/botguard.ts', video: 'src/preload/video.ts' } } } },
  renderer: { plugins: [react()] }
})
