// The YouTube Music page while it's on show as the video (Now Playing, full screen). The mouse's
// Back and Forward buttons land on that page when the video is under the pointer, so hand them to
// the app's own history (App.tsx) rather than leaving them doing nothing.
import { ipcRenderer } from 'electron'

window.addEventListener(
  'auxclick',
  (e) => {
    if (e.button !== 3 && e.button !== 4) return
    e.preventDefault()
    ipcRenderer.send('video:nav', e.button === 3 ? 'back' : 'forward')
  },
  true
)
