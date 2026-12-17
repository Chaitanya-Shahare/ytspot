// Drives a hidden music.youtube.com window: YouTube's own player does the streaming
// (Premium, its queue/radio), we only send commands and read state. Ads are blocked (adblock.ts).
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BaseWindow, BrowserWindow, session, WebContentsView, type WebContents } from 'electron'
import { AD_URLS, blockAds, isAdUrl } from './adblock'
import type { PlayerCommand, PlayerState, RepeatMode, ShuffleMode, VideoRect, YtmSetting } from '../shared/types'

const YTM = 'https://music.youtube.com'
// Built preloads sit next to the main process's (out/preload).
const dir = fileURLToPath(new URL('.', import.meta.url))
// Same sign-in entry point Pear uses: Google login, then YouTube's sign-in handler, then YTM.
const LOGIN = `https://accounts.google.com/ServiceLogin?ltmpl=music&service=youtube&continue=${encodeURIComponent(
  `https://www.youtube.com/signin?action_handle_signin=true&next=${encodeURIComponent(`${YTM}/`)}`
)}`
export const ytmSession = () => session.fromPartition('persist:ytm')

// The YTM page lives in its own view, parked in a hidden window (a BaseWindow has no page of its
// own). When a video should be watched, the view is moved into the main window over the Now
// Playing artwork (or, in full screen, beneath the whole page), then parked again.
let host: BaseWindow | null = null
let view: WebContentsView | null = null
let page: WebContents | null = null
let login: BrowserWindow | null = null

// The video's own page (YouTube Music), for main to tell who sent it something.
export const videoPage = (): WebContents | null => page

const HIDDEN_BOUNDS = { x: 0, y: 0, width: 1000, height: 700 }

// While shown in the app, only the <video> is visible, filling the view. Nothing in YTM's page may
// move it: its player plays a "grow-into-place" animation whenever it's resized, which for half a
// second shifts the video off to one side.
const VIDEO_CSS = `
  html.ytspot-video, html.ytspot-video body { background: #000 !important; overflow: hidden !important; }
  html.ytspot-video * { visibility: hidden !important; transform: none !important; contain: none !important;
    will-change: auto !important; filter: none !important; transition: none !important; animation: none !important; }
  html.ytspot-video video { visibility: visible !important; position: fixed !important; inset: 0 !important;
    width: 100vw !important; height: 100vh !important; object-fit: cover !important; z-index: 2147483647 !important; }
  /* Full screen shows the whole picture, letterboxed, as YouTube's own full screen does. */
  html.ytspot-video.ytspot-full video { object-fit: contain !important; }
`

export function createPlayerWindow(): BaseWindow {
  shuffleMode = savedShuffle()
  repeatMode = savedRepeat()
  // Never shown (see drawHidden for why): see-through, off screen, never focused or listed anywhere,
  // in case anything ever does show it.
  host = new BaseWindow({
    show: false, frame: false, hasShadow: false, focusable: false, skipTaskbar: true, hiddenInMissionControl: true,
    x: -10_000, y: -10_000, width: HIDDEN_BOUNDS.width, height: HIDDEN_BOUNDS.height
  })
  host.setOpacity(0)
  host.setIgnoreMouseEvents(true)
  host.excludedFromShownWindowsMenu = true
  // Background throttling stays on: Chromium never throttles a page while it plays audio, and when
  // paused it lets this hidden page sleep instead of waking the CPU for YTM's timers.
  // The mouse's Back/Forward buttons land on this page whenever the video is under the pointer
  // (preload/video.ts hands them to the app's history). Its preload is ESM, so no sandbox.
  view = new WebContentsView({ webPreferences: { session: ytmSession(), spellcheck: false, sandbox: false, preload: join(dir, '../preload/video.mjs') } })
  host.contentView.addChildView(view)
  view.setBounds(HIDDEN_BOUNDS)
  view.setVisible(false)
  const p = (page = view.webContents)
  const id = p.id
  // Nobody sees this page, so don't download or decode its artwork (our UI loads its own), and
  // don't run YTM's offline service worker, which costs a whole extra process. Ad requests never go
  // out. (A session takes one such listener, so this is the only one.)
  // The one picture let through is the song's artwork in the page's media session: Chromium
  // downloads it through this page to show in Control Center, so blocking it leaves a blank tile.
  // (Asked of the frame, not the page: the page's executeJavaScript waits for loading to finish,
  // and loading can be waiting on this very image.)
  const urls = ['*://*.ytimg.com/*', '*://*.ggpht.com/*', '*://*.googleusercontent.com/*', '*://*.gstatic.com/*', '*://music.youtube.com/sw.js*', ...AD_URLS]
  const isArtwork = async (url: string) =>
    !p.isDestroyed() && p.mainFrame.executeJavaScript(`!!navigator.mediaSession.metadata?.artwork?.some((a) => a.src === ${JSON.stringify(url)})`).then(Boolean, () => false)
  ytmSession().webRequest.onBeforeRequest({ urls }, (d, cb) => {
    if (isAdUrl(d.url) || d.url.includes('/sw.js')) return cb({ cancel: true })
    if (d.webContentsId !== id || d.resourceType !== 'image') return cb({})
    isArtwork(d.url).then((ok) => cb({ cancel: !ok }))
  })
  ytmSession().clearStorageData({ storages: ['serviceworkers'] })
  // YTM's "Leave site?" beforeunload handler would otherwise silently block quitting and reloads.
  p.on('will-prevent-unload', (e) => e.preventDefault())
  if (process.env.YTSPOT_MUTE) p.setAudioMuted(true)
  p.on('dom-ready', () => {
    p.insertCSS(VIDEO_CSS)
    run(SETUP_JS(videoMode, shuffleMode, repeatMode))
    if (chordCapture) run(CHROMA_JS(true))
  })
  // The page crashed, or couldn't load (offline at launch, a network change): load it again, waiting
  // longer each time, so playback recovers by itself instead of every control silently doing nothing.
  let retries = 0
  const recover = () => {
    const wait = Math.min(30_000, 1000 * 2 ** retries++)
    console.warn(`[player] reloading YouTube Music in ${wait / 1000}s (attempt ${retries})`)
    setTimeout(() => !p.isDestroyed() && p.loadURL(YTM).catch(() => undefined), wait)
  }
  p.on('render-process-gone', (_e, d) => d.reason !== 'clean-exit' && recover())
  // (-3: a load cut short by another, which is fine.)
  p.on('did-fail-load', (_e, code, _desc, _url, mainFrame) => mainFrame && code !== -3 && recover())
  p.on('did-finish-load', () => (retries = 0))
  blockAds(p).then(() => p.loadURL(YTM))
  return host
}

// Where the video is shown: over the Now Playing artwork (on top of the page), or filling the
// window beneath the page in full screen (the page is see-through there and draws the controls over
// it). Null while parked out of sight.
let shown: { main: BaseWindow; full: boolean } | null = null
// The latest place asked for, and the move getting there (one at a time).
let target: { main: BaseWindow; ui: WebContents; rect: VideoRect } | null = null
let moving: Promise<void> | null = null
let parking: ReturnType<typeof setTimeout> | undefined

const boundsOf = ({ main, ui, rect }: NonNullable<typeof target>): Electron.Rectangle => {
  if (rect.full) return { ...main.getContentBounds(), x: 0, y: 0 }
  // The renderer measures in CSS pixels; the view is placed in window points.
  const z = ui.getZoomFactor()
  return { x: Math.round(rect.x * z), y: Math.round(rect.y * z), width: Math.round(rect.width * z), height: Math.round(rect.height * z) }
}

// Resolves once the video has been drawn at the page's new size (or gives up after a moment). The
// page reports its new size a little before the video layer catches up, so a playing video waits
// for two of its own frames to be presented; a paused one, which presents none, for two page frames.
const SIZED_JS = (w: number, h: number) => `new Promise((done) => {
  const stop = setTimeout(done, 1000), end = () => (clearTimeout(stop), done())
  const v = document.querySelector('video')
  const frames = (n) => v && !v.paused && v.requestVideoFrameCallback
    ? v.requestVideoFrameCallback(() => (n > 1 ? frames(n - 1) : end()))
    : requestAnimationFrame(() => requestAnimationFrame(end))
  const check = () => (innerWidth === ${w} && innerHeight === ${h} ? requestAnimationFrame(() => frames(2)) : requestAnimationFrame(check))
  check()
})`

// Show the playing video at `rect` inside `main`, whose page is `ui`; resolves once it's showing
// there. Like Spotify's player, the video is never hidden and reloaded on the way between places:
// a slot going away is usually another appearing (Now Playing → full screen), so null parks it only
// if no new place follows. Moving between places, the video is first resized and restyled beneath
// the page, where it's covered (by the app, or the full-screen player's curtain), and only shown
// once it has drawn itself at its new size, so a squeezed or cropped frame never shows.
export function placeVideo(main: BaseWindow | null, ui: WebContents | null, rect: VideoRect | null): Promise<void> {
  clearTimeout(parking)
  if (!view || !host) return Promise.resolve()
  if (!main || !ui || !rect) {
    parking = setTimeout(parkVideo, 150)
    return Promise.resolve()
  }
  target = { main, ui, rect }
  if (moving) return moving
  if (shown?.main === main && shown.full === !!rect.full) return Promise.resolve(view.setBounds(boundsOf(target)))
  return (moving = move().finally(() => (moving = null)))
}

async function move(): Promise<void> {
  const v = view!
  while (target && !(shown?.main === target.main && shown.full === !!target.rect.full)) {
    const { main, ui, rect } = target
    const full = !!rect.full
    if (main.isDestroyed() || ui.isDestroyed()) return
    // Beneath the page first. (Re-adding a view that's already there doesn't move it to the bottom.)
    if (shown?.main === main) main.contentView.removeChildView(v)
    main.contentView.addChildView(v, 0)
    shown = null
    // Clicking the video would move keyboard focus into the YTM page, where our shortcuts (Space
    // included) no longer reach the app; hand it straight back.
    v.webContents.removeAllListeners('focus')
    v.webContents.on('focus', () => !ui.isDestroyed() && ui.focus())
    await run(`document.documentElement.classList.add('ytspot-video'); document.documentElement.classList.toggle('ytspot-full', ${full})`)
    if (target?.main !== main || !!target.rect.full !== full) continue
    const b = boundsOf(target)
    v.setBounds(b)
    v.setBorderRadius(full ? 0 : 8)
    v.setVisible(true)
    await run(SIZED_JS(b.width, b.height))
    if (target?.main !== main || !!target.rect.full !== full || main.isDestroyed()) continue
    if (!full) main.contentView.addChildView(v)
    shown = { main, full }
  }
  if (target && shown) view!.setBounds(boundsOf(target))
}

// A page nobody can see never draws, and YouTube Music only lets go of the previous song's queue
// rows once a frame is drawn. Parked out of sight, every song change kept a copy of the queue
// (~6,000 DOM nodes, 5-10 MB), which grew to over 1 GB in a week of listening. So shortly after
// each song change, the parked page is made to draw a frame by capturing it, which frees them. Its
// window stays hidden: showing it, even see-through and off screen, made window managers
// such as AeroSpace treat it as a new ytspot window and jump to ytspot's workspace on every song
// change. Not while the video is showing: it draws anyway.
const parked = () => !!view && !!host && !host.isDestroyed() && !view.webContents.isDestroyed() && !shown && !moving && !target
let drawnFor = ''
let draws = 0
// How many times so far: logged with each health line, so the log shows the fix keeps running.
export const hiddenDraws = (): number => draws
function drawHidden(): void {
  if (!parked()) return
  draws++
  view!.setVisible(true)
  // Not stayHidden: a capture that tells the page it's still hidden doesn't make YTM let go.
  view!.webContents
    .capturePage()
    .catch((e) => console.warn('[player] hidden redraw failed:', e))
    .finally(() => parked() && view!.setVisible(false))
}

// Put the video back out of sight (at once: the window is closing or its page reloading).
export function parkVideo(): void {
  clearTimeout(parking)
  target = null
  if (moving) return void moving.then(parkVideo)
  if (!view || !host || view.webContents.isDestroyed()) return
  shown = null
  host.contentView.addChildView(view)
  view.setVisible(false)
  view.setBounds(HIDDEN_BOUNDS)
  view.setBorderRadius(0)
  run(`document.documentElement.classList.remove('ytspot-video', 'ytspot-full')`)
}

// The window resized: a full-screen video follows it directly, without waiting on the page to
// measure and report (which would trail behind during the full-screen animation).
export function fitVideo(main: BaseWindow): void {
  if (target?.main === main && target.rect.full && view) view.setBounds(boundsOf(target))
}

// Sign-in gets its own window so the player keeps running and closing it returns to the app.
export function showLogin(): void {
  if (login) return login.focus()
  login = new BrowserWindow({ width: 520, height: 720, title: 'Log in to YouTube Music', webPreferences: { session: ytmSession() } })
  login.on('closed', () => (login = null))
  // Some Google flows ("Try another way") drop the continue URL and land on the account page,
  // leaving only google.com cookies. Re-run the YouTube handoff once to get youtube.com cookies.
  let resumed = false
  login.webContents.on('did-navigate', (_, url) => {
    if (!resumed && new URL(url).hostname === 'myaccount.google.com') {
      resumed = true
      login?.loadURL(LOGIN)
    }
  })
  login.loadURL(LOGIN)
}

export function onLoggedIn(): void {
  login?.close()
  page?.loadURL(YTM)
}

export async function signOut(): Promise<void> {
  await ytmSession().clearStorageData({ storages: ['cookies'] })
  page?.loadURL(YTM)
}

// Queue rows in the DOM, minus the hidden "video version" twins under #counterpart-renderer.
const QUEUE_DOM = 'ytmusic-player-queue :not(#counterpart-renderer) > ytmusic-player-queue-item'

const run = <T>(js: string): Promise<T | null> =>
  page
    ? page.executeJavaScript(js, true).catch((e: Error) => (console.error('[ytm page]', e.message), null))
    : Promise.resolve(null)

// Shared helpers injected into the YTM page once per load, plus the audio-only policy:
// unless video mode is on, switch to YTM's audio-only stream when offered, otherwise drop the
// video to 144p so a hidden window isn't decoding HD video for music.
const SETUP_JS = (videoMode: boolean, shuffleMode: ShuffleMode, repeatMode: RepeatMode) => `(() => {
  if (window.__ytspot) return
  // A pause asked for while a track was changing: if YTM then starts the new track by itself,
  // pause it again (media events don't bubble, so listen while capturing).
  document.addEventListener('play', () => {
    if ((window.__ytspotHold || 0) > Date.now()) document.getElementById('movie_player')?.pauseVideo()
  }, true)
  // When the video was last seen playing, so a toggle can tell a song switching over (stopped for
  // a moment, YTM about to start the next) from a real pause.
  document.addEventListener('timeupdate', (e) => { if (!e.target.paused) window.__ytspotPlayedAt = Date.now() }, true)
  const t = (x) => typeof x === 'string' ? x : x?.runs ? x.runs.map((r) => r.text).join('') : (x?.simpleText || '')
  const store = () => document.querySelector('#queue')?.queue?.store?.store?.getState?.().queue
  const thumbs = (r) => r?.thumbnail?.thumbnails || []
  const primary = (it) => it?.playlistPanelVideoRenderer || it?.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer
  // A queue item's id: YTM numbers items as it adds them, unique within a queue.
  const key = (it) => primary(it)?.navigationEndpoint?.watchEndpoint?.index

  // ---- Shuffle, as in Spotify: off, on, or Smart Shuffle (on, plus a recommendation after every
  // 3 songs). Done on YTM's queue store, because YTM's own shuffle button jumps to another song
  // when it's turned on or off. \`order\` is the queue's own order (item ids), \`queued\` the songs
  // the user added (\`atEnd\`: those added to the end, with "Add to queue"), \`recs\` the ones Smart
  // Shuffle added.
  const sh = { mode: ${JSON.stringify(shuffleMode)}, order: [], queued: new Set(), atEnd: new Set(), recs: new Set(), fresh: true, wantRecs: false, asked: false, busy: false }
  const queueEl = () => document.querySelector('#queue')
  const items = () => store()?.items || []
  const current = () => items()[queueEl()?.queue?.getCurrentItemIndex?.() ?? -1]
  const mix = (a) => {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] }
    return a
  }
  // Our own dispatches, which the dispatch hook below ignores.
  const quietly = (fn) => { sh.busy = true; try { fn() } finally { sh.busy = false } }
  // Replace the queue with \`list\` (the same items, reordered or trimmed) and keep \`cur\` current.
  // YTM doesn't restart a song for this; it only plays the next item when this one ends.
  const put = (list, cur) => quietly(() => {
    queueEl().dispatch({ type: 'RESET_ITEMS', payload: list })
    queueEl().dispatch({ type: 'SET_INDEX', payload: list.indexOf(cur) })
  })
  // The current song first, then songs the user put next after it, then everything else in random
  // order, then songs the user added to the end. (The songs before it go too, so "previous"
  // restarts the song, as in YTM's own shuffle.)
  const shuffleAll = () => {
    const list = items(), cur = current()
    if (!cur) return
    const queued = list.slice(list.indexOf(cur) + 1).filter((it) => sh.queued.has(key(it)))
    const next = queued.filter((it) => !sh.atEnd.has(key(it))), last = queued.filter((it) => sh.atEnd.has(key(it)))
    put([cur, ...next, ...mix(list.filter((it) => it !== cur && !queued.includes(it))), ...last], cur)
  }
  // Back to the queue's own order, carrying on from the current song. Songs that aren't part of it
  // (ones the user queued) stay right after the song they followed, except ones added to the end
  // that are still to come: those go back to the end.
  const unshuffle = () => {
    const pos = new Map(sh.order.map((k, i) => [k, i])), cur = current(), from = items().indexOf(cur)
    let at = -1
    const ranked = items().map((it, i) => {
      const own = pos.has(key(it))
      if (own) at = pos.get(key(it))
      return { it, at: !own && i > from && sh.atEnd.has(key(it)) ? Infinity : at, own, i }
    })
    ranked.sort((a, b) => a.at - b.at || b.own - a.own || a.i - b.i)
    if (cur) put(ranked.map((r) => r.it), cur)
  }
  // Songs YTM loads into a shuffled queue later (the rest of a long playlist) go in at random
  // places among the songs still to come, between the ones the user put next and the ones they
  // added to the end. A recommendation that turns out to be one of them goes, so the song doesn't
  // play twice.
  const spread = (added) => {
    const cur = current()
    if (!cur || added.includes(cur)) return shuffleAll()
    const ids = new Set(added.map((it) => primary(it)?.videoId))
    const dup = (it) => it !== cur && sh.recs.has(key(it)) && ids.has(primary(it)?.videoId)
    const out = items().filter((it) => !added.includes(it) && !dup(it))
    let from = out.indexOf(cur) + 1
    while (from < out.length && sh.queued.has(key(out[from])) && !sh.atEnd.has(key(out[from]))) from++
    let to = out.length
    while (to > from && sh.atEnd.has(key(out[to - 1]))) to--
    for (const it of added) out.splice(from + Math.floor(Math.random() * (to - from + 1)), 0, it), to++
    put(out, cur)
  }
  // Smart Shuffle's recommendations are YTM's autoplay songs for this queue (its radio), moved up
  // into the queue: one after every 3 songs to come. False when there are none yet.
  const addRecs = () => {
    const list = items(), cur = current(), auto = store()?.automixItems || []
    const have = new Set(list.map((it) => primary(it)?.videoId))
    // Songs and official videos only, not covers and remixes people uploaded.
    const ugc = (it) => primary(it)?.navigationEndpoint?.watchEndpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType === 'MUSIC_VIDEO_TYPE_UGC'
    const pool = auto.filter((it) => !have.has(primary(it)?.videoId) && !ugc(it))
    if (!cur || !pool.length) return false
    const out = list.slice(0, list.indexOf(cur) + 1), used = []
    const add = () => { const it = pool.shift(); used.push(it); out.push(it) }
    list.slice(out.length).forEach((it, i) => { out.push(it); if (i % 3 === 2 && pool.length) add() })
    if (!used.length) add()
    used.forEach((it) => sh.recs.add(key(it)))
    put(out, cur)
    quietly(() => queueEl().dispatch({ type: 'REPLACE_AUTOMIX_ITEMS', payload: { automixItems: auto.filter((it) => !used.includes(it)) } }))
    return true
  }
  // YTM fetches its autoplay songs only when a long playlist is about to run out, so without them
  // ask for the playlist's radio (or the song's), as YTM's own radio would, once per queue. They
  // arrive as autoplay songs, which \`settle\` then mixes in.
  const fetchRecs = async () => {
    const we = primary(current())?.navigationEndpoint?.watchEndpoint, order = sh.order
    if (!we || sh.asked) return
    sh.asked = true
    const lists = [we.playlistId && !we.playlistId.startsWith('RD') && 'RDAMPL' + we.playlistId, 'RDAMVM' + we.videoId]
    for (const playlistId of lists.filter(Boolean)) {
      const res = await document.querySelector('ytmusic-app').networkManager.fetch('/next', { playlistId, videoId: we.videoId, isAudioOnly: true }).catch(() => null)
      const panel = res?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer?.watchNextTabbedResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.musicQueueRenderer?.content?.playlistPanelRenderer
      // A radio starts with the song it's for and can include the queue's own songs.
      const have = new Set(items().map((it) => primary(it)?.videoId))
      const found = (panel?.contents || []).filter((it) => primary(it) && !have.has(primary(it).videoId))
      // Moved on to another queue meanwhile (a new queue gets a new \`order\`): these were for the old one.
      if (sh.order !== order) return
      if (!found.length) continue
      found.forEach((it) => (primary(it).selected = false))
      return queueEl().dispatch({ type: 'ADD_AUTOMIX_ITEMS', payload: { automixItems: found, nextQueueItemId: store().nextQueueItemId, shouldAssignIds: true } })
    }
  }
  // A new queue's autoplay songs come a moment after its songs, so give YTM a few seconds first.
  const mixInRecs = () => {
    sh.wantRecs = !addRecs()
    if (sh.wantRecs) setTimeout(() => sh.wantRecs && fetchRecs(), 3000)
  }
  // Takes them out again, except the one playing.
  const dropRecs = () => {
    const cur = current()
    if (cur && sh.recs.size) put(items().filter((it) => it === cur || !sh.recs.has(key(it))), cur)
    sh.recs.clear()
    sh.wantRecs = false
  }
  // Keeps YTM's queue in the chosen mode as it changes: a new queue (another playlist) gets
  // shuffled, songs loaded later get shuffled in, and Smart Shuffle adds its songs once YTM has them.
  const settle = () => {
    if (sh.mode === 'off' || !store()) return
    const cur = current()
    if (!cur) return
    if (sh.fresh) {
      sh.fresh = false
      sh.order = items().map(key)
      shuffleAll()
      sh.wantRecs = sh.mode === 'smart'
    } else {
      const known = new Set(sh.order)
      const added = items().filter((it) => !known.has(key(it)) && !sh.queued.has(key(it)) && !sh.recs.has(key(it)))
      if (added.length) (sh.order.push(...added.map(key)), spread(added))
    }
    if (sh.wantRecs) mixInRecs()
  }
  // ---- Repeat, kept as the user set it. YTM turns repeat off whenever a new queue starts (another
  // playlist, a song from search); Spotify keeps it, so after a new queue it's set back. YTM's button
  // only cycles, so it's pressed until the mode is the one wanted.
  const rp = { want: ${JSON.stringify(repeatMode)}, busy: false }
  const bar = () => document.querySelector('ytmusic-player-bar')
  const repeatNow = () => store()?.repeatMode || (bar() ? bar().getAttribute('repeat-mode') || 'NONE' : ${NEW_REPEAT})
  const setRepeat = async (mode) => {
    rp.want = mode
    if (rp.busy) return
    rp.busy = true
    try {
      for (let i = 0; i < 3 && repeatNow() !== rp.want; i++) {
        ;(bar()?.querySelector('.repeat') || ${NEW_REPEAT_BUTTON})?.click()
        await new Promise((r) => setTimeout(r, 150))
      }
    } finally {
      rp.busy = false
    }
  }
  const keepRepeat = () => [1500, 4000].forEach((ms) => setTimeout(() => repeatNow() !== rp.want && setRepeat(rp.want), ms))

  // Watch YTM's own queue changes: a CLEAR starts a new queue; songs added with "Play next" / "Add
  // to queue" (\`adding\`) are the user's; autoplay songs YTM moves in at the end stay in its order.
  const hook = () => {
    const st = queueEl()?.queue?.store?.store
    if (!st || st.__ytspot) return
    st.__ytspot = true
    const dispatch = st.dispatch.bind(st)
    st.dispatch = (a) => {
      const r = dispatch(a)
      if (sh.busy || !a) return r
      if (a.type === 'CLEAR') {
        keepRepeat()
        sh.order = []
        sh.queued.clear()
        sh.atEnd.clear()
        sh.recs.clear()
        sh.fresh = true
        sh.asked = false
      } else if (a.type === 'ADD_ITEMS' && sh.adding) {
        a.payload.items.forEach((it) => (sh.queued.add(key(it)), sh.adding === 'end' && sh.atEnd.add(key(it))))
      }
      else if (a.type === 'SHIFT_AUTOPLAY_ITEMS') sh.order.push(...a.payload.map(key))
      if (['CLEAR', 'ADD_ITEMS', 'ADD_AUTOMIX_ITEMS', 'UPDATE_ITEMS', 'RESET_ITEMS', 'REFRESH_ITEMS'].includes(a.type)) {
        clearTimeout(sh.t)
        sh.t = setTimeout(settle, 0)
      }
      return r
    }
    settle()
  }
  const setShuffle = (mode) => {
    const was = sh.mode
    if (mode === was) return
    sh.mode = mode
    // Before the queue exists, \`settle\` applies the mode once it does.
    if (!store() || !current()) return
    if (was === 'smart') dropRecs()
    if (was === 'off') {
      sh.fresh = false
      sh.order = items().filter((it) => !sh.queued.has(key(it))).map(key)
      shuffleAll()
    }
    if (mode === 'off') unshuffle()
    if (mode === 'smart') mixInRecs()
  }

  // Which video is playing: for a song paired with its music video, says which of the two.
  const playingId = () => document.getElementById('movie_player')?.getVideoData?.().video_id || ''
  // \`cur\` is the index of the playing item. YTM's own \`selected\` flags can't say: the video twin
  // of a song played earlier keeps its flag, so the old row would still read as playing.
  const rows = (list, cur = -1, id = '') => (list || []).map((it, i) => {
    // A wrapper pairs a song with its music video; the playing row shows whichever one plays,
    // the others their song.
    const w = it.playlistPanelVideoWrapperRenderer
    const prim = primary(it)
    const cp = w?.counterpart?.[0]?.counterpartRenderer?.playlistPanelVideoRenderer
    const r = i === cur && cp && cp.videoId === id ? cp : prim
    if (!r) return null
    // Square album art (from the song version, when there is one) at Now Playing size; otherwise
    // the largest thumbnail, which for a music video is a frame of the video.
    const urls = [r, prim, cp].flatMap((x) => thumbs(x).slice(-1).map((th) => th.url))
    const album = urls.find((u) => /googleusercontent|ggpht/.test(u || ''))
    const art = album ? album.replace(/=w\d+-h\d+/, '=w544-h544') : urls[0] || ''
    let artistId, albumId
    for (const run of r.longBylineText?.runs || []) {
      const id = run.navigationEndpoint?.browseEndpoint?.browseId || ''
      if (id.startsWith('UC') && !artistId) artistId = id
      if (id.startsWith('MPRE')) albumId = id
    }
    return {
      videoId: r.videoId, title: t(r.title), artist: t(r.shortBylineText), artistId, albumId,
      duration: t(r.lengthText), thumb: thumbs(r)[0]?.url || '', art, square: !!album,
      selected: i === cur, rec: sh.recs.has(key(it))
    }
  })
  const queue = () => rows(queueEl()?.queue?.getItems?.(), queueEl()?.queue?.getCurrentItemIndex?.() ?? -1, playingId())
  // YTM's autoplay recommendations ("Dynamic queue") that play after the queue runs out.
  const autoplay = () => (store()?.autoplay ? rows(store().automixItems).filter(Boolean) : [])
  const s = window.__ytspot = {
    video: ${videoMode}, t, queue, autoplay, sh, setShuffle, setRepeat,
    // Whether \`id\` is playing: that video, or its twin that YTM's Song/Video switch swapped in.
    plays(id) {
      const now = playingId(), w = current()?.playlistPanelVideoWrapperRenderer
      const twins = [primary(current())?.videoId, w?.counterpart?.[0]?.counterpartRenderer?.playlistPanelVideoRenderer?.videoId]
      return now === id || (twins.includes(id) && twins.includes(now))
    },
    // Queue rows are rebuilt only when YTM's queue store changes (it's immutable, so identity says
    // whether anything changed) or another video starts. \`rev\` tells main whether its copy is
    // current (unique per page load).
    page: Math.random().toString(36).slice(2), n: 0,
    snap() {
      hook()
      const st = store(), id = playingId()
      if (st === s.src && id === s.id && s.q) return
      s.src = st
      s.id = id
      s.rev = s.page + ':' + ++s.n
      s.q = queue().map((q) => q || { videoId: '', title: '', artist: '', duration: '', thumb: '', selected: false })
      s.a = autoplay()
    },
    apply() {
      const p = document.getElementById('movie_player'), tg = document.querySelector('ytmusic-av-toggle')
      if (!p?.setPlaybackQualityRange) return
      // YTM re-picks quality on its own (e.g. when playback starts), so re-apply on every change.
      if (!s.hooked) (s.hooked = true), p.addEventListener('onPlaybackQualityChange', () => s.apply())
      const videoSel = tg?.getAttribute('is-video-playback-mode-selected') === 'true'
      if (s.video) {
        if (tg && !videoSel) tg.querySelector('.video-button')?.click()
        if (p.getPlaybackQuality() === 'tiny') p.setPlaybackQualityRange('auto', 'auto')
      } else if (tg?.hasAttribute('audio-only-playback-available')) {
        // Premium audio-only stream: YTM stops downloading video entirely.
        if (videoSel) tg.querySelector('.song-button')?.click()
      } else if (p.getPlaybackQuality() !== 'tiny') {
        p.setPlaybackQualityRange('tiny', 'tiny')
      }
    }
  }
  // YTM pauses with "Video paused. Continue watching?" once nobody has touched its page for a while
  // (the player response sets how long, ~40 min), and nobody ever does: ytspot's controls run as
  // script. So keep its last-activity time (\`_lact\`, which keys and clicks would update) current,
  // and if the prompt shows anyway, answer it and carry on playing.
  setInterval(() => {
    window._lact = Date.now()
    const yt = [...document.querySelectorAll('ytmusic-you-there-renderer')].find((e) => e.getClientRects().length)
    if (!yt) return
    yt.querySelector('button, yt-button-renderer, tp-yt-paper-button')?.click()
    const p = document.getElementById('movie_player')
    if (p?.getPlayerState() === 2) p.playVideo()
  }, 10000)
  // Media events don't bubble, but a capturing listener on document sees them.
  const later = () => { s.apply(); setTimeout(s.apply, 1500) }
  document.addEventListener('loadedmetadata', later, true)
  document.addEventListener('playing', later, true)
  // And as soon as YTM's Song/Video switch updates, so a music video gives way to its song before
  // much of it has played.
  new MutationObserver(() => s.apply()).observe(document, {
    subtree: true, attributes: true, attributeFilter: ['is-video-playback-mode-selected', 'audio-only-playback-available']
  })
})()`

let videoMode = false
// Kept here too, so a reloaded YTM page starts in the same mode.
let shuffleMode: ShuffleMode = 'off'
const NEXT_SHUFFLE = { off: 'on', on: 'smart', smart: 'off' } as const
// And remembered across launches, as Spotify does. (Read when the player is made, not on import:
// a test run sets its own profile folder first.)
const shuffleFile = () => join(app.getPath('userData'), 'shuffle.json')
// Repeat too: YTM forgets it with every new queue (see setRepeat in SETUP_JS).
let repeatMode: RepeatMode = 'NONE'
const NEXT_REPEAT = { NONE: 'ALL', ALL: 'ONE', ONE: 'NONE' } as const
const repeatFile = () => join(app.getPath('userData'), 'repeat.json')
function savedRepeat(): RepeatMode {
  try {
    const mode = JSON.parse(readFileSync(repeatFile(), 'utf8'))
    return mode in NEXT_REPEAT ? mode : 'NONE'
  } catch {
    return 'NONE'
  }
}
export const repeatWanted = (): RepeatMode => repeatMode
async function setRepeat(mode: RepeatMode): Promise<void> {
  repeatMode = mode
  try {
    writeFileSync(repeatFile(), JSON.stringify(mode))
  } catch {
    // not worth failing the button over
  }
  await run(`window.__ytspot?.setRepeat(${JSON.stringify(mode)})`)
}
function savedShuffle(): ShuffleMode {
  try {
    const mode = JSON.parse(readFileSync(shuffleFile(), 'utf8'))
    return mode in NEXT_SHUFFLE ? mode : 'off'
  } catch {
    return 'off'
  }
}

export function setVideoMode(on: boolean): void {
  videoMode = on
  run(`window.__ytspot && (window.__ytspot.video = ${on}, window.__ytspot.apply())`)
}

// Chords (chords.ts) listen to the song through Web Audio: YTM's <video> is routed through
// an AnalyserNode, whose FFT runs natively on the audio thread. Ten times a second, while playing,
// the spectrum's peaks are folded into a chroma frame (how much of each of the 12 notes sounds,
// plus the same for the bass alone and the loudness), stamped with the song time and kept until
// main takes them. Off, the analyser is disconnected and the timer stopped; an element routed into
// Web Audio can never leave it, so the song keeps playing through the (otherwise idle) graph.
// Only MSE (blob:) media is routed: a cross-origin source would play through Web Audio as silence.
const CHROMA_JS = (on: boolean) => `(() => {
  const c = window.__ytspotChroma || (window.__ytspotChroma = { frames: [], timer: 0, srcs: new WeakMap() })
  if (!${on}) { clearInterval(c.timer); c.timer = 0; c.an?.disconnect(); c.an = null; c.v = null; c.frames = []; return }
  if (c.timer) return
  c.take = () => {
    const f = c.frames
    c.frames = []
    return { id: c.id || '', duration: document.getElementById('movie_player') ? ${DURATION_JS} : 0, frames: f }
  }
  c.timer = setInterval(() => {
    const p = document.getElementById('movie_player'), v = p?.querySelector('video')
    if (!v || v.paused || v.ended || v.readyState < 3 || !v.src.startsWith('blob:')) return
    if (c.v !== v) {
      c.ctx ||= new AudioContext()
      let src = c.srcs.get(v)
      if (!src) (src = c.ctx.createMediaElementSource(v)), src.connect(c.ctx.destination), c.srcs.set(v, src)
      c.an?.disconnect()
      c.an = c.ctx.createAnalyser()
      c.an.fftSize = 16384
      c.an.smoothingTimeConstant = 0
      src.connect(c.an)
      c.v = v
      // Each FFT bin's pitch class, from 40 Hz (below a guitar's low E) to 2 kHz; the bass is below 200 Hz.
      const hz = c.ctx.sampleRate / c.an.fftSize
      c.lo = Math.ceil(40 / hz); c.hi = Math.floor(2000 / hz); c.bass = Math.floor(200 / hz)
      c.pc = new Int8Array(c.hi + 1)
      for (let k = c.lo; k <= c.hi; k++) c.pc[k] = ((Math.round(69 + 12 * Math.log2((k * hz) / 440)) % 12) + 12) % 12
      c.buf = new Float32Array(c.an.frequencyBinCount)
    }
    if (c.ctx.state === 'suspended') c.ctx.resume()
    const id = p.getVideoData?.().video_id || ''
    if (id !== c.id) (c.id = id), (c.frames = [])
    c.an.getFloatFrequencyData(c.buf)
    const b = c.buf, x = new Float64Array(25)
    for (let k = c.lo; k <= c.hi; k++) {
      // Spectral peaks only: the slopes around a note would smear it into its neighbours.
      if (b[k] < -90 || b[k] < b[k - 1] || b[k] < b[k + 1]) continue
      const m = 10 ** (b[k] / 20)
      x[c.pc[k]] += m
      if (k <= c.bass) x[12 + c.pc[k]] += m
      x[24] += m * m
    }
    const top = Math.max(...x.subarray(0, 12)) || 1, low = Math.max(...x.subarray(12, 24)) || 1
    // The analyser's window ends now and spans ~0.35 s of audio; stamp its middle. In song time:
    // the <video>'s own clock runs on across songs with segmented streaming (it can read 487 s
    // 192 s into a song).
    c.frames.push(Math.round((p.getCurrentTime() - 0.17 * v.playbackRate) * 100) / 100)
    for (let i = 0; i < 12; i++) c.frames.push(Math.round((x[i] / top) * 100))
    for (let i = 12; i < 24; i++) c.frames.push(Math.round((x[i] / low) * 100))
    c.frames.push(Math.round(10 * Math.log10(x[24] + 1e-12)))
  }, 100)
})()`

let chordCapture = false
export function setChordCapture(on: boolean): void {
  if (on === chordCapture) return
  chordCapture = on
  run(CHROMA_JS(on))
}

// The chroma frames heard since the last call: 26 numbers each (time, 12 notes, 12 bass notes, dB).
export const takeChroma = () => run<{ id: string; duration: number; frames: number[] }>('window.__ytspotChroma?.take?.() ?? null')

// `rev` is the queue revision main already has; the queue is only sent when it differs.
// "Is it playing?" for the movie player \`p\`, used by the play button and the toggle alike so
// they never disagree. A video that isn't paused is playing; so is one that only
// stopped because the next song is loading (it was playing a moment ago, YTM isn't in its
// "paused" state, and the stop wasn't our own pause, which YTM reports a beat late).
const IS_PLAYING = `((v, s) => v
  ? (!v.paused && !v.ended) || (v.paused && s !== 2 && Date.now() - (window.__ytspotPlayedAt || 0) < 3000 && (window.__ytspotPausedAt || 0) < (window.__ytspotPlayedAt || 0))
  : s === 1)(p.querySelector('video'), p.getPlayerState())`

// Newer YTM builds (served to some accounts, signed in too) have no player bar: their controls are
// view-model buttons in the mini player, which say their state in aria-pressed and aria-label.
// (The mini player's own first: a selector list would return whichever comes first in the page.)
const NEW_LIKE = `(document.querySelector('ytmusic-miniplayer like-button-view-model button') || document.querySelector('like-button-view-model button'))`
const NEW_DISLIKE = `(document.querySelector('ytmusic-miniplayer dislike-button-view-model button') || document.querySelector('dislike-button-view-model button'))`
const NEW_REPEAT_BUTTON = `[...document.querySelectorAll('ytmusic-wiz-player-controls button, ytmusic-miniplayer button')].find((b) => /^repeat/i.test(b.getAttribute('aria-label') || ''))`
// "Repeat off" / "Repeat all" / "Repeat one", as the player bar's repeat-mode says NONE / ALL / ONE.
const NEW_REPEAT = `((l) => (/one/i.test(l) ? 'ONE' : /all/i.test(l) ? 'ALL' : 'NONE'))(${NEW_REPEAT_BUTTON}?.getAttribute('aria-label') || '')`

// How long the playing song is. Not the player's getDuration(): with YTM's segmented streaming
// that's how far the audio has been fetched so far, which grows in jumps of ~30 s while the song
// plays and near the end already counts the next song's first seconds (so the bar sat at ~80-90%
// when the song ended). The song's own length, from its player response, is what's shown; the
// player's figure only stands in when there's no response for this video yet.
const DURATION_JS = `((p) => {
  const r = p.getPlayerResponse?.()?.videoDetails, len = r && r.videoId === p.getVideoData?.().video_id ? Number(r.lengthSeconds) || 0 : 0
  return len ? Math.max(len, p.getCurrentTime() || 0) : p.getDuration() || 0
})(document.getElementById('movie_player'))`

const STATE_JS = (rev: string) => `(() => {
  const p = document.getElementById('movie_player'), y = window.__ytspot
  if (!p || !p.getVideoData || !y) return null
  y.snap()
  const d = p.getVideoData(), m = navigator.mediaSession.metadata, id = d.video_id || ''
  const bar = document.querySelector('ytmusic-player-bar')
  // Newer YTM builds have no player bar element. There, a real video is showing when the track is
  // a video (not a song's still artwork) and YTM's Song/Video switch, if it has one, is on Video.
  const tg = document.querySelector('ytmusic-av-toggle'), type = p.getPlayerResponse?.()?.videoDetails?.musicVideoType
  const shows = !!type && type !== 'MUSIC_VIDEO_TYPE_ATV' && (!tg || tg.getAttribute('is-video-playback-mode-selected') === 'true')
  const cur = y.q.find((q) => q && q.selected && q.videoId === id) || y.q.find((q) => q && q.videoId === id)
  // Right after a track change YTM already reports the new video but still has the previous song's
  // media metadata (title, artwork) for a moment; only trust it once it describes this video.
  const fresh = !!m?.title && m.title === d.title
  const msArt = m?.artwork?.length ? m.artwork[m.artwork.length - 1].src : ''
  // When listening (not watching), album art beats a frame of the music video.
  const thumb = (!y.video && cur?.square && cur.art) || (fresh && msArt) || cur?.art || ''
  return {
    videoId: id,
    title: (fresh && m.title) || cur?.title || d.title || '',
    artist: (fresh && m.artist) || cur?.artist || d.author || '',
    artistId: cur?.artistId,
    album: (fresh && m.album) || '',
    albumId: cur?.albumId,
    thumb,
    // Nothing reliable to show for this song yet; main waits a moment before pushing it.
    pending: !fresh && !cur,
    time: p.getCurrentTime() || 0,
    duration: ${DURATION_JS},
    // The same notion of "playing" the toggle uses (see command), so the button always does what it shows.
    playing: ${IS_PLAYING},
    volume: p.getVolume(),
    muted: p.isMuted(),
    repeat: bar ? bar.getAttribute('repeat-mode') || 'NONE' : ${NEW_REPEAT},
    shuffle: y.sh.mode,
    liked: bar ? bar.querySelector('ytmusic-like-button-renderer')?.getAttribute('like-status') === 'LIKE' : ${NEW_LIKE}?.getAttribute('aria-pressed') === 'true',
    isVideo: !!bar?.hasAttribute('is-video') || shows,
    videoMode: y.video,
    rev: y.rev,
    ...(y.rev === ${JSON.stringify(rev)} ? {} : { queue: y.q, autoplay: y.a })
  }
})()`

// Unchanged queues keep the same array references, so callers can compare them by identity.
let lastQueue: Pick<PlayerState, 'queue' | 'autoplay'> & { rev: string } = { rev: '', queue: [], autoplay: [] }
export async function getState(): Promise<PlayerState | null> {
  const s = await run<Omit<PlayerState, 'queue' | 'autoplay'> & Partial<PlayerState> & { rev: string }>(STATE_JS(lastQueue.rev))
  if (!s) return null
  const { rev, queue, autoplay, ...rest } = s
  if (s.videoId && s.videoId !== drawnFor) (drawnFor = s.videoId), setTimeout(drawHidden, 3000)
  if (queue && autoplay) lastQueue = { rev, queue, autoplay }
  return { ...rest, queue: lastQueue.queue, autoplay: lastQueue.autoplay }
}

const click = (sel: string) => `document.querySelector('ytmusic-player-bar ${sel}')?.click()`
const rate = (which: 'dislike') =>
  `(r => r ? (r.querySelector('#button-shape-${which} button') || r.querySelector('.${which}'))?.click() : ${NEW_DISLIKE}?.click())(document.querySelector('ytmusic-player-bar ytmusic-like-button-renderer'))`

// Bumped by every command that changes what's playing, so a `play` fallback that fires after the
// user has already skipped or picked something else doesn't drag playback back.
let playSeq = 0

// Play/pause during a track change. Right after Next, a song click or a jump, the old video reads
// as paused while the new one loads, and YTM starts the new one on its own a moment later; asking
// the video which way to toggle then gets it backwards. So for a few seconds after a track
// command, a toggle flips what the user last asked for (starting a track asks to play) instead.
const SWITCH_MS = 4000
let switching = 0 // when the last track command was sent
let wantPlaying = true
const TRACK_COMMANDS = ['play', 'next', 'prev', 'jump', 'jumpAuto', 'dislike']

export async function command(c: PlayerCommand): Promise<void> {
  const P = `document.getElementById('movie_player')`
  if (['play', 'next', 'prev', 'jump', 'jumpAuto', 'toggle', 'dislike'].includes(c.type)) playSeq++
  if (TRACK_COMMANDS.includes(c.type)) {
    switching = Date.now()
    wantPlaying = true
    run(`window.__ytspotHold = 0`)
  }
  switch (c.type) {
    case 'play': {
      // Checked against YTM's own mode here: the UI may be showing a downloaded song's.
      if (c.shuffle && shuffleMode === 'off') await setShuffle('on')
      const mine = playSeq
      const ep = JSON.stringify({ watchEndpoint: { videoId: c.videoId, playlistId: c.playlistId } })
      await run(`document.querySelector('ytmusic-app').dispatchEvent(new CustomEvent('yt-navigate',
        { bubbles: true, composed: true, detail: { endpoint: ${ep} } }))`)
      // In-app navigation is undocumented; fall back to a full load if it didn't take. Playing the
      // song's twin counts: the audio/video policy (see apply) swaps a music video for its song (and
      // back in video mode), and reloading would only play the original and swap it all over again.
      setTimeout(async () => {
        if (mine !== playSeq) return
        const s = await getState()
        if (!s || !(await run<boolean>(`window.__ytspot.plays(${JSON.stringify(c.videoId)})`))) {
          const list = c.playlistId ? `&list=${c.playlistId}` : ''
          page?.loadURL(`${YTM}/watch?v=${c.videoId}${list}`)
        } else if (!s.playing && wantPlaying) run(`${P}.playVideo()`)
      }, 2500)
      return
    }
    // Decided by the <video> element itself: YTM's player state is "buffering" (3) both while
    // starting to play and while paused mid-seek, so it can't tell which way to go. A paused
    // video always plays and a playing (or buffering-to-play) one always pauses.
    case 'toggle':
      if (Date.now() - switching < SWITCH_MS) {
        wantPlaying = !wantPlaying
        // Holding the pause (10s, or until play is asked for) covers a new track that starts late.
        return void run(`(p => { window.__ytspotHold = ${wantPlaying ? 0 : 'Date.now() + 10000'}; ${wantPlaying ? 'p.playVideo()' : 'window.__ytspotPausedAt = Date.now(); p.pauseVideo()'} })(${P})`)
      }
      // A video that isn't paused, or that only stopped because the next one is loading (it was
      // playing a moment ago and isn't in YTM's "paused" state), counts as playing: pause it, and
      // hold the pause in case the next song starts by itself.
      return void run(`(p => {
        const on = ${IS_PLAYING}, v = p.querySelector('video')
        window.__ytspotHold = on && v?.paused ? Date.now() + 10000 : 0
        if (on) window.__ytspotPausedAt = Date.now()
        on ? p.pauseVideo() : p.playVideo()
      })(${P})`)
    // Newer YTM builds (sometimes served signed out) have no player bar; the player's own next and
    // previous do the same as its buttons (previous restarts a song a few seconds in, then goes back).
    case 'next':
      return void run(`(b => b ? b.click() : ${P}?.nextVideo?.())(document.querySelector('ytmusic-player-bar .next-button'))`)
    case 'prev':
      return void run(`(b => b ? b.click() : ${P}?.previousVideo?.())(document.querySelector('ytmusic-player-bar .previous-button'))`)
    // Off → shuffle → Smart Shuffle → off, like Spotify's button.
    case 'shuffle':
      return setShuffle(NEXT_SHUFFLE[shuffleMode])
    case 'shuffleMode':
      return setShuffle(c.mode)
    // Off → all → one → off, from what's on show (YTM may have dropped it since it was last set).
    case 'repeat': {
      const now = (await getState())?.repeat ?? repeatMode
      return setRepeat(NEXT_REPEAT[now])
    }
    case 'repeatMode':
      return setRepeat(c.mode)
    case 'dislike':
      return void run(rate('dislike'))
    case 'mute':
      return void run(`(p => p.isMuted() ? p.unMute() : p.mute())(${P})`)
    case 'seek':
      return void run(`${P}.seekTo(${c.seconds}, true)`)
    case 'volume':
      return void run(`(p => { p.unMute(); p.setVolume(${Math.round(c.value)}) })(${P})`)
    case 'jump':
      // Click the matching DOM row: the n-th occurrence of that video id among real queue rows.
      return void run(`(() => {
        const items = window.__ytspot.queue(), id = items[${c.index}]?.videoId
        const nth = items.slice(0, ${c.index}).filter((q) => q?.videoId === id).length
        const rows = [...document.querySelectorAll('${QUEUE_DOM}')].filter((e) => e.data?.videoId === id)
        rows[nth]?.querySelector('ytmusic-play-button-renderer')?.click()
      })()`)
    case 'jumpAuto':
      return void run(`(() => {
        const items = window.__ytspot.autoplay(), id = items[${c.index}]?.videoId
        const nth = items.slice(0, ${c.index}).filter((q) => q.videoId === id).length
        const rows = [...document.querySelectorAll('ytmusic-player-queue #automix-contents ytmusic-player-queue-item')]
          .filter((e) => e.parentElement?.id !== 'counterpart-renderer' && e.data?.videoId === id)
        rows[nth]?.querySelector('ytmusic-play-button-renderer')?.click()
      })()`)
    case 'queueAdd':
      // Same calls YTM's own "Play next" / "Add to queue" make (approach from Pear Desktop).
      return void run(`(() => {
        const q = document.querySelector('#queue'), app = document.querySelector('ytmusic-app')
        const store = q?.queue?.store?.store
        if (!store || !app) return
        const pos = ${c.next} ? 'INSERT_AFTER_CURRENT_VIDEO' : 'INSERT_AT_END'
        app.networkManager.fetch('/music/get_queue', {
          queueContextParams: store.getState().queue.queueContextParams,
          queueInsertPosition: pos, videoIds: ${JSON.stringify(c.videoIds)}
        }).then((res) => {
          const items = store.getState().queue.items, sel = q.queue.getCurrentItemIndex()
          // Marked as the user's, so shuffle leaves them where they were put.
          window.__ytspot.sh.adding = pos === 'INSERT_AT_END' ? 'end' : 'next'
          try {
            q.dispatch({ type: 'ADD_ITEMS', payload: {
              nextQueueItemId: store.getState().queue.nextQueueItemId,
              index: pos === 'INSERT_AFTER_CURRENT_VIDEO' ? sel + 1 : items.length,
              items: (res?.queueDatas || []).map((d) => d?.content).filter(Boolean),
              shuffleEnabled: false, shouldAssignIds: true
            } })
          } finally {
            window.__ytspot.sh.adding = false
          }
        })
      })()`)
    case 'queueMove':
      return void run(`document.querySelector('#queue')?.dispatch({ type: 'MOVE_ITEM', payload: { fromIndex: ${c.from}, toIndex: ${c.to} } })`)
    case 'autoplayMove':
      // Autoplay items live in their own list; YTM replaces it wholesale, then plays it in order.
      return void run(`(() => {
        const q = document.querySelector('#queue'), items = [...(q?.queue?.store?.store?.getState().queue.automixItems || [])]
        const [moved] = items.splice(${c.from}, 1)
        if (!moved) return
        items.splice(${c.to}, 0, moved)
        q.dispatch({ type: 'REPLACE_AUTOMIX_ITEMS', payload: { automixItems: items } })
      })()`)
    case 'queueRemove':
      return void run(`document.querySelector('#queue')?.dispatch({ type: 'REMOVE_ITEM', payload: ${c.index} })`)
    case 'videoMode':
      return setVideoMode(c.on)
  }
}

// A downloaded song is about to play instead (see local.ts). Held like a toggle's pause, in case
// YTM was between songs and starts the next one by itself.
export function pauseYtm(): Promise<unknown> {
  return run(`(p => { if (!p) return; window.__ytspotHold = Date.now() + 10000; window.__ytspotPausedAt = Date.now(); p.pauseVideo() })(document.getElementById('movie_player'))`)
}

async function setShuffle(mode: ShuffleMode): Promise<void> {
  shuffleMode = mode
  try {
    writeFileSync(shuffleFile(), JSON.stringify(mode))
  } catch {
    // not worth failing the toggle over
  }
  await run(`window.__ytspot?.setShuffle(${JSON.stringify(mode)})`)
}

// ---- YouTube Music settings, read from and applied through YTM's own settings dialog ----

const SETTINGS_OPEN = `
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (fn) => { for (let i = 0; i < 50; i++) { const v = fn(); if (v) return v; await wait(100) } }
  const dialog = () => [...document.querySelectorAll('ytmusic-dialog, tp-yt-paper-dialog')].find((d) => d.querySelector('ytmusic-settings-page') && d.opened)
  if (!dialog()) {
    // Open it the way YTM's own menu entry does; clicking that entry's link can do a full page load.
    document.querySelector('ytmusic-app').dispatchEvent(new CustomEvent('yt-navigate',
      { bubbles: true, composed: true, detail: { endpoint: { applicationSettingsEndpoint: {} } } }))
    await until(dialog)
  }
  const page = dialog()?.querySelector('ytmusic-settings-page')
  if (!page) throw new Error('YouTube Music settings did not open')
  const tab = async (name) => { [...page.querySelectorAll('tp-yt-paper-item')].find((t) => t.innerText.trim() === name)?.click(); await wait(700) }
  const t = window.__ytspot.t
  const rows = () => [...page.querySelectorAll('ytmusic-setting-boolean-renderer, ytmusic-setting-single-option-menu-renderer, ytmusic-setting-action-renderer, ytmusic-setting-read-only-item-renderer')]
  const close = () => dialog()?.close()
`

const SETTINGS_READ = `(async () => {
  ${SETTINGS_OPEN}
  const out = []
  const tabs = [...page.querySelectorAll('tp-yt-paper-item')].map((x) => x.innerText.trim()).filter((n) => !['Downloads', 'About'].includes(n))
  for (const name of tabs) {
    await tab(name)
    for (const r of rows()) {
      const d = r.data, tag = r.tagName.toLowerCase()
      const base = { tab: name, title: t(d.title), summary: t(d.summary) || undefined }
      if (tag.includes('boolean'))
        out.push({ ...base, kind: 'toggle', value: !!d.enabled, endpoints: { true: d.enableServiceEndpoint, false: d.disableServiceEndpoint } })
      else if (tag.includes('single-option')) {
        const items = (d.items || []).map((i) => i.settingMenuItemRenderer || i)
        out.push({ ...base, kind: 'choice', options: items.map((i) => t(i.name)), value: t(items.find((i) => i.selected)?.name),
          endpoints: Object.fromEntries(items.map((i) => [t(i.name), i.updateServiceEndpoint])) })
      } else if (tag.includes('action')) {
        const c = d.confirmDialog?.confirmDialogRenderer
        out.push({ ...base, kind: 'action', confirm: c ? [t(c.title), ...(c.dialogMessages || []).map(t)].filter(Boolean).join('\\n') : undefined,
          endpoints: { run: d.serviceEndpoint } })
      } else if (d.navigationEndpoint?.urlEndpoint?.url) out.push({ ...base, kind: 'link', url: d.navigationEndpoint.urlEndpoint.url })
    }
  }
  close()
  return out
})()`

// Apply a setting by sending YTM's own request through the page's network client. Clicking the
// dialog instead makes YTM reload the page, which would stop playback.
const SETTINGS_APPLY = (endpoint: unknown) => `(async (ep) => {
  const net = document.querySelector('ytmusic-app').networkManager
  if (ep?.setSettingEndpoint) {
    const { settingItemId, boolValue, intValue } = ep.setSettingEndpoint
    return void await net.fetch('/account/set_setting', { settingItemId, newValue: boolValue !== undefined ? { boolValue } : { intValue } })
  }
  if (ep?.feedbackEndpoint) return void await net.fetch('/feedback', { feedbackTokens: [ep.feedbackEndpoint.feedbackToken] })
  // Language, location and Restricted Mode are cookie settings; YTM applies them by reloading.
  if (ep?.setClientSettingEndpoint) return void document.querySelector('ytmusic-app').handleSetClientSettingEndpoint(ep)
  throw new Error('Unsupported setting')
})(${JSON.stringify(endpoint)})`

// Like / unlike any song via YTM's own client (youtubei.js's WEB-client like call returns 400).
export async function rateVideo(videoId: string, like: boolean): Promise<void> {
  const ok = await page?.executeJavaScript(
    `document.querySelector('ytmusic-app').networkManager.fetch('/like/${like ? 'like' : 'removelike'}', { target: { videoId: ${JSON.stringify(videoId)} } }).then(() => true)`,
    true
  )
  if (!ok) throw new Error('YouTube Music isn’t loaded yet')
}

// Save an album or someone's playlist to your library (or remove it) through YTM's own client.
export async function saveToLibrary(playlistId: string, on: boolean): Promise<void> {
  const ok = await page?.executeJavaScript(
    `document.querySelector('ytmusic-app').networkManager.fetch('/like/${on ? 'like' : 'removelike'}', { target: { playlistId: ${JSON.stringify(playlistId)} } }).then(() => true)`,
    true
  )
  if (!ok) throw new Error('YouTube Music isn’t loaded yet')
}

// Follow / unfollow an artist (a YouTube subscription) through YTM's own client.
export async function subscribe(channelId: string, on: boolean): Promise<void> {
  const ok = await page?.executeJavaScript(
    `document.querySelector('ytmusic-app').networkManager.fetch('/subscription/${on ? 'subscribe' : 'unsubscribe'}', { channelIds: [${JSON.stringify(channelId)}] }).then(() => true)`,
    true
  )
  if (!ok) throw new Error('YouTube Music isn’t loaded yet')
}

// Reading settings clicks through YTM's dialog with short waits, which a throttled page would
// stretch to a second each, so lift throttling while it runs.
// One read at a time: two would click through the same dialog and close it under each other.
let settingsRead: Promise<unknown> = Promise.resolve()
export function ytmSettings(): Promise<YtmSetting[]> {
  const run = settingsRead.catch(() => undefined).then(async () => {
    if (!page) throw new Error('YouTube Music isn’t loaded yet')
    page.setBackgroundThrottling(false)
    try {
      return (await page.executeJavaScript(SETTINGS_READ, true)) as YtmSetting[]
    } finally {
      page?.setBackgroundThrottling(true)
    }
  })
  settingsRead = run
  return run
}
// `resume`: pick YTM's song back up after a reload; not while a downloaded song plays instead,
// which it would only play over.
export async function applyYtmSetting(endpoint: unknown, resume = true): Promise<void> {
  if (!page) return
  const reloads = !!(endpoint as { setClientSettingEndpoint?: unknown })?.setClientSettingEndpoint
  const before = reloads && resume ? await getState() : null
  await page.executeJavaScript(SETTINGS_APPLY(endpoint), true).catch((e: Error) => {
    if (!reloads) throw e
  })
  if (!before?.videoId) return
  // Pick the song back up where it was once the reloaded page is ready.
  for (let i = 0; i < 60 && !(await run<boolean>('!!window.__ytspot && !!document.getElementById("movie_player")')); i++)
    await new Promise((r) => setTimeout(r, 250))
  await command({ type: 'play', videoId: before.videoId })
  setTimeout(() => {
    command({ type: 'seek', seconds: before.time })
    if (!before.playing) command({ type: 'toggle' })
  }, 3000)
}

// Uploads a playlist cover the way YTM's "Edit thumbnail" dialog does: a resumable Scotty upload
// from the signed-in page itself (it authenticates with the page's cookies). Returns the blob id
// that the playlist edit then points at.
export async function uploadImage(url: string, base64: string, mime: string): Promise<string> {
  if (!page) throw new Error('YouTube Music isn’t loaded yet')
  const id = await page.executeJavaScript(
    `(async (url, b64, mime) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
      const start = await fetch(url, {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Goog-Upload-Protocol': 'resumable', 'X-Goog-Upload-Command': 'start', 'X-Goog-Upload-Header-Content-Length': String(bytes.length) }
      })
      const to = start.headers.get('X-Goog-Upload-URL')
      if (!start.ok || !to) throw new Error('Upload refused (' + start.status + ')')
      const done = await fetch(to, {
        method: 'POST',
        credentials: 'include',
        headers: { 'X-Goog-Upload-Command': 'upload, finalize', 'X-Goog-Upload-Offset': '0', 'Content-Type': mime },
        body: bytes
      })
      if (!done.ok) throw new Error('Upload failed (' + done.status + ')')
      return (await done.json()).encryptedBlobId
    })(${JSON.stringify(url)}, ${JSON.stringify(base64)}, ${JSON.stringify(mime)})`,
    true
  )
  if (!id) throw new Error('YouTube Music didn’t accept the image')
  return id as string
}
