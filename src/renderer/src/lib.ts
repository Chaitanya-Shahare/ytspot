import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ShortcutPrefs } from '../../shared/shortcuts'
import { DEFAULT_PREFS } from '../../shared/shortcuts'
import type { Card, DownloadQuality, DownloadsState, MenuBarIcon, MenuBarMode, More, PlayerState, RepeatMode, Track, UpdateState } from '../../shared/types'
import type { Instrument } from './chord-shapes'

export type Route =
  | { name: 'home' }
  | { name: 'search'; q: string }
  | { name: 'playlist'; id: string }
  | { name: 'album'; id: string }
  | { name: 'artist'; id: string }
  | { name: 'explore' }
  | { name: 'mood'; params: string; title: string }
  | { name: 'settings' }
  | { name: 'lyrics' }
  | { name: 'more'; title: string; browseId: string; params?: string }
  | { name: 'downloads' }
  | { name: 'transfer' } // Import from Spotify

// Where playback was started from (a playlist, album or artist page), for "Playing from".
export interface Source {
  route: Route
  title: string
  // The songs it covers; once something else plays (radio, autoplay) it no longer applies.
  ids?: string[]
}
export const sameRoute = (a?: Route | null, b?: Route | null) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b)

export interface AppCtx {
  route: Route
  go: (r: Route) => void
  // Everything except the playback clock, so long lists don't re-render every tick.
  player: PlayerState | null
  // `shuffle`: Shuffle play (turns shuffle on for what starts playing).
  playTrack: (t: Track, playlistId?: string, from?: Source, shuffle?: boolean) => Promise<unknown> | void
  source: Source | null
  openCard: (c: Card) => void
  playCard: (c: Card) => void
  toast: (msg: string, action?: ToastAction) => void
  // Spotify's "Add to playlist" popover for a song, next to the button that opened it.
  openSave: (song: SaveSong, from: HTMLElement) => void
  prefs: Prefs
  setPrefs: (p: Partial<Prefs>) => void
  openQueue: () => void
  // Off → all → one → off, like Spotify's button (with a toast saying which); `mode` picks one directly.
  repeat: (mode?: RepeatMode) => void
  // Signed in to YouTube Music: likes and playlists need it.
  authed: boolean
}

export interface ToastAction {
  label: string
  run: () => void
}

export interface SaveSong {
  videoId: string
  title: string
  liked?: boolean // known like state (the playing song's is read live instead)
}

export interface Prefs {
  shortcuts: ShortcutPrefs
  keepPlaying: boolean
  openAtLogin: boolean
  videoMode: boolean
  keyboardNav: boolean // Tab moves focus and Space/Return press the focused button
  menuBar: MenuBarMode
  menuBarIcon: MenuBarIcon
  autoUpdate: boolean // download new versions in the background and install them on quit
  downloadQuality: DownloadQuality // for songs downloaded from now on
  chords: boolean // experimental: offer the chords button in the player bar
  showChords: boolean // that button: work out the song's chords from its audio and show them with the lyrics
  chordInstrument: Instrument // the instrument chord shapes are shown for
  chordView: 'sheet' | 'lyrics' // the whole song in bars (to play along), or chords over the lyrics
}

const PREF_DEFAULTS: Prefs = { shortcuts: DEFAULT_PREFS, keepPlaying: true, openAtLogin: false, videoMode: false, keyboardNav: false, menuBar: 'both', menuBarIcon: 'note', autoUpdate: false, downloadQuality: 'high', chords: false, showChords: false, chordInstrument: 'guitar', chordView: 'sheet' }
export const loadPrefs = (): Prefs => ({ ...PREF_DEFAULTS, ...JSON.parse(localStorage.getItem('prefs') ?? '{}') })
export const savePrefs = (p: Prefs) => localStorage.setItem('prefs', JSON.stringify(p))

// While Settings records a shortcut, keys only go to the recorder, not to whatever they're bound to.
let recordingKeys = false
export const isRecordingKeys = () => recordingKeys
export const setRecordingKeys = (on: boolean) => void (recordingKeys = on)

export const Ctx = createContext<AppCtx>(null as unknown as AppCtx)
export const useApp = () => useContext(Ctx)

// Where the self-update is (see main/updater.ts); null until main has answered.
export function useUpdate(): UpdateState | null {
  const [s, setS] = useState<UpdateState | null>(null)
  useEffect(() => {
    window.ytm.updateState().then(setS)
    return window.ytm.onUpdate(setS)
  }, [])
  return s
}

// Songs saved for offline listening (main/downloads.ts), shared by every view that marks them.
// `ids` and `progress` are rebuilt with each change, so rows can look a song up cheaply.
export interface Downloads extends DownloadsState {
  ids: Set<string>
  progress: Map<string, number> // songs still downloading
}
const withIndex = (s: DownloadsState): Downloads => ({
  ...s,
  ids: new Set(s.songs.map((d) => d.videoId)),
  progress: new Map(s.queue.map((q) => [q.videoId, q.progress]))
})
let downloads: Downloads = withIndex({ songs: [], queue: [] })
const downloadSubs = new Set<() => void>()
let watching = false
const subscribeDownloads = (f: () => void) => {
  if (!watching) {
    watching = true
    const set = (s: DownloadsState) => ((downloads = withIndex(s)), downloadSubs.forEach((g) => g()))
    window.ytm.downloads().then(set)
    window.ytm.onDownloads(set)
  }
  downloadSubs.add(f)
  return () => void downloadSubs.delete(f)
}
export const getDownloads = () => downloads
export const useDownloads = () => useSyncExternalStore(subscribeDownloads, getDownloads)
export const downloadsSource = (ids?: string[]): Source => ({ route: { name: 'downloads' }, title: 'Downloaded', ids })

// When each playlist, album and artist was last played or added to Your Library here, for the
// library's "Recents" sort (Spotify's "recently played or added"). YouTube Music's own library order
// only changes when the library is fetched again, so playing something wouldn't move it.
type Recents = Record<string, number>
const RECENTS = 'library-recents'
const RECENTS_MAX = 500
// A playlist's id comes with or without YTM's "VL" prefix depending on where it was found.
const recentKey = (r: Route) => ('id' in r ? `${r.name}:${r.name === 'playlist' ? r.id.replace(/^VL/, '') : r.id}` : r.name)
const isRecentable = (r: Route) => r.name === 'playlist' || r.name === 'album' || r.name === 'artist' || r.name === 'downloads'
let recents: Recents = (() => {
  try {
    return JSON.parse(localStorage.getItem(RECENTS) ?? '{}') ?? {}
  } catch {
    return {}
  }
})()
const recentSubs = new Set<() => void>()
export function markRecent(r?: Route | null): void {
  if (!r || !isRecentable(r)) return
  const next = Object.entries({ ...recents, [recentKey(r)]: Date.now() })
  // Only the newest few hundred matter; older ones fall back to YouTube Music's order.
  if (next.length > RECENTS_MAX) next.sort((a, b) => b[1] - a[1]).length = RECENTS_MAX
  recents = Object.fromEntries(next)
  localStorage.setItem(RECENTS, JSON.stringify(recents))
  recentSubs.forEach((f) => f())
}
const subscribeRecents = (f: () => void) => (recentSubs.add(f), () => void recentSubs.delete(f))
export const useRecents = () => useSyncExternalStore(subscribeRecents, () => recents)
// 0 for anything not played or added here yet.
export const recentAt = (all: Recents, r: Route | null) => (r ? (all[recentKey(r)] ?? 0) : 0)

// The playback clock lives outside React state, so a tick re-renders only what shows the time.
let clock = 0
let clockAt = 0
const clockSubs = new Set<() => void>()
export const getClock = () => clock
export function setClock(t: number): void {
  clock = t
  clockAt = performance.now()
  clockSubs.forEach((f) => f())
}
// Main sends the time about once a second; synced lyrics need finer, so extrapolate while playing.
export const liveClock = (playing: boolean) => (playing ? clock + Math.min(2, (performance.now() - clockAt) / 1000) : clock)
const subscribeClock = (f: () => void) => (clockSubs.add(f), () => void clockSubs.delete(f))
export const useTime = () => useSyncExternalStore(subscribeClock, getClock)

// Ask YouTube's image CDN for roughly the size we display (2x for retina) instead of 544px or more
// everywhere: Google's image URLs take a size as "=w544-h544" or "=s576"; a video's frame comes
// in fixed sizes, of which mqdefault (320×180) is plenty for a small tile and a fraction of hq720's
// weight. Big slow images were what left covers blank for seconds.
export const sized = (url: string, px: number): string => {
  const n = px * 2
  if (/^https:\/\/i\.ytimg\.com\/vi\/[\w-]+\/(hq720|maxresdefault|sddefault|hqdefault)\.jpg/.test(url) && n <= 320)
    return url.replace(/\/(hq720|maxresdefault|sddefault|hqdefault)\.jpg.*$/, '/mqdefault.jpg')
  return url.replace(/=w\d+-h\d+/, `=w${n}-h${n}`).replace(/=s\d+(?=-|$)/, `=s${n}`)
}

// A "Show all" target: playlists open as playlists, anything else as a grid of cards.
export function moreRoute(m: More, title: string): Route {
  if (m.browseId.startsWith('VL')) return { name: 'playlist', id: m.browseId }
  if (!m.params && m.browseId.startsWith('UC')) return { name: 'artist', id: m.browseId }
  if (m.browseId.startsWith('MPRE')) return { name: 'album', id: m.browseId }
  return { name: 'more', title, browseId: m.browseId, params: m.params }
}

export function routeFor(c: Card): Route | null {
  if (c.kind === 'album') return { name: 'album', id: c.id }
  if (c.kind === 'playlist') return { name: 'playlist', id: c.id }
  if (c.kind === 'artist') return { name: 'artist', id: c.id }
  return null
}

export function fmt(sec: number): string {
  if (!isFinite(sec) || sec < 0) sec = 0
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = String(Math.floor(sec % 60)).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

// Page data cache: revisits and back/forward render instantly from cache. Feeds (home, search,
// library) refresh quietly in the background; collections are kept for the session. Keys marked
// `persist` are also saved to disk so the app opens with the last home feed/library already drawn.
const cache = new Map<string, unknown>()
// Only the most recently stored pages are kept: every search typed on the way to a query is a page
// too, and the window can stay open for days. (Map order is insertion order, so oldest first.)
const CACHE_MAX = 150
function remember(key: string, data: unknown): void {
  cache.delete(key)
  cache.set(key, data)
  for (const k of cache.keys()) {
    if (cache.size <= CACHE_MAX) break
    cache.delete(k)
  }
}
localStorage.removeItem('cache:home') // pre-0.2 home feed, saved without its mood chips
// Bumped when a key is invalidated, so a request (or a playlist page) that was already on its way
// can't put the stale copy back.
const generation = new Map<string, number>()
// Bumped on sign-in/out, so requests still on their way from the old session are dropped too.
let session = 0
const gen = (key: string) => `${session}:${generation.get(key) ?? 0}`
// Pages showing a key reload it in place when it's invalidated (e.g. a song added to the open playlist).
const keyWatchers = new Map<string, Set<() => void>>()
export function invalidate(key: string): void {
  cache.delete(key)
  generation.set(key, (generation.get(key) ?? 0) + 1)
  keyWatchers.get(key)?.forEach((f) => f())
}
// A like or unlike: YouTube Music's Liked list (and its count) takes a few seconds to show it, so
// Liked Songs is fetched again after that rather than at once (when it'd come back unchanged).
// (Its count can lag longer than its songs, so that's read once more a little later.)
export const likedChangedSoon = () => {
  setTimeout(() => playlistChanged('LM'), 3000)
  setTimeout(() => invalidate('liked-meta:true'), 8000)
}
// A playlist changed: its page reloads and the library's song counts follow.
export function playlistChanged(id: string): void {
  invalidate(`playlist:${id}`)
  if (id === 'LM' || id === 'VLLM') {
    invalidate(`playlist:${id === 'LM' ? 'VLLM' : 'LM'}`)
    invalidate('liked-meta:true') // its count in Your Library
  }
  else libraryChanged()
}
// Signing in or out: nothing cached belongs to the new session.
export function resetCache(): void {
  session++
  ownPlaylists = null
  setLikedIds(null)
  cache.clear()
  for (const k of Object.keys(localStorage)) if (k.startsWith('cache:')) localStorage.removeItem(k)
}

// Lets the library sidebar reload after a playlist is created elsewhere (e.g. a song's menu).
const libraryWatchers = new Set<() => void>()
export const libraryChanged = () => {
  ownPlaylists = null
  libraryWatchers.forEach((f) => f())
}
export const onLibraryChange = (f: () => void) => (libraryWatchers.add(f), () => void libraryWatchers.delete(f))
// The playlists you can add songs to (your own), for "Add to playlist"; YTM lists the same ones
// whatever the song, so one fetch serves every menu until the library changes.
let ownPlaylists: Promise<Card[]> | null = null
export function savablePlaylists(videoId: string): Promise<Card[]> {
  ownPlaylists ??= window.ytm.savablePlaylists(videoId).catch((e: Error) => {
    ownPlaylists = null
    throw e
  })
  return ownPlaylists
}

// The same data useCached would show for `key`, for acting on it outside a page (⌘↩ plays the top
// search result): from the cache when it's there, otherwise fetched and cached.
export async function fetchCached<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (cache.has(key)) return cache.get(key) as T
  const g = gen(key), data = await fn()
  if (gen(key) === g) remember(key, data)
  return data
}

function read<T>(key: string, persist: boolean): T | undefined {
  if (cache.has(key) || !persist) return cache.get(key) as T | undefined
  const saved = localStorage.getItem(`cache:${key}`)
  return saved ? (JSON.parse(saved) as T) : undefined
}

export function useCached<T>(
  key: string,
  fn: () => Promise<T>,
  { revalidate = true, persist = false } = {}
): { data?: T; error?: string; set: (d: T) => void; retry: () => void } {
  // The result remembers its key: on the render where the key changes, the old key's data must not
  // show (e.g. the previous artist's card) before the effect below catches up.
  const [res, setRes] = useState<{ key: string; data?: T; error?: string }>(() => ({ key, data: read<T>(key, persist) }))
  const [attempt, setAttempt] = useState(0)
  const [loadedGen, setLoadedGen] = useState(() => gen(key))
  const store = (data: T) => {
    remember(key, data)
    if (persist) localStorage.setItem(`cache:${key}`, JSON.stringify(data))
  }
  const set = (data: T) => {
    if (gen(key) === loadedGen) store(data)
    setRes({ key, data })
  }
  // Invalidated while on screen: fetch again and swap it in, keeping the current page up meanwhile.
  const fnRef = useRef(fn)
  fnRef.current = fn
  useEffect(() => {
    let live = true
    const reload = () => {
      const g = gen(key)
      fnRef.current().then(
        (data) => {
          if (gen(key) === g) store(data)
          if (live) (setLoadedGen(g), setRes({ key, data }))
        },
        () => undefined
      )
    }
    let set = keyWatchers.get(key)
    if (!set) keyWatchers.set(key, (set = new Set()))
    set.add(reload)
    return () => {
      live = false
      set.delete(reload)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  useEffect(() => {
    let live = true
    const cached = read<T>(key, persist)
    const g = gen(key)
    setLoadedGen(g)
    setRes({ key, data: cached })
    if (cache.has(key) && !revalidate) return
    fn()
      .then((data) => {
        if (gen(key) === g) store(data)
        if (live) setRes({ key, data })
      })
      .catch((e: Error) => live && cached === undefined && setRes({ key, error: e.message }))
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt])
  const current = res.key === key ? res : { key, data: read<T>(key, persist) }
  return { data: current.data, error: current.error, set, retry: () => setAttempt((n) => n + 1) }
}

// Average colour of an image, darkened, for Spotify-style header gradients.
// Worked out once per image, so a page shown again starts in its colour.
const colors = new Map<string, string>()
// `initial`: what to show until the image's colour is known (grey otherwise).
export function useColor(src?: string, initial?: string): string {
  const [color, setColor] = useState(() => (src && colors.get(src)) || initial || 'rgb(83,83,83)')
  useEffect(() => {
    if (!src) return
    let live = true
    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      try {
        const c = document.createElement('canvas')
        c.width = c.height = 8
        const g = c.getContext('2d')!
        g.drawImage(img, 0, 0, 8, 8)
        const d = g.getImageData(0, 0, 8, 8).data
        let r = 0, gr = 0, b = 0
        for (let i = 0; i < d.length; i += 4) (r += d[i]), (gr += d[i + 1]), (b += d[i + 2])
        const n = d.length / 4
        const k = 0.75
        const rgb = `rgb(${(r / n) * k | 0},${(gr / n) * k | 0},${(b / n) * k | 0})`
        colors.set(src, rgb)
        if (live) setColor(rgb)
      } catch {
        if (live) setColor('rgb(83,83,83)')
      }
    }
    img.src = src
    return () => {
      live = false
    }
  }, [src])
  return color
}

// Which songs are in Liked Songs, as Spotify always knows (a green tick on every liked song, and
// menus that offer to remove it): the whole list is read once in the background after signing in,
// then kept current by likes made here. Null until it's known, so callers can fall back.
let likedIds: Set<string> | null = null
// Songs just unliked here: Liked Songs drops them at once, while YouTube Music's own list catches
// up (a few seconds). After that its list is trusted again, so a song liked again elsewhere (a
// phone, YouTube Music) comes back.
const unlikedHere = new Map<string, number>()
const UNLIKE_GRACE = 30_000
export const unlikedNow = (videoId: string): boolean => Date.now() - (unlikedHere.get(videoId) ?? -Infinity) < UNLIKE_GRACE
let likedLoading: Promise<void> | null = null
const likedSubs = new Set<() => void>()
function setLikedIds(ids: Set<string> | null): void {
  likedIds = ids
  if (!ids) likedLoading = null
  likedSubs.forEach((f) => f())
}
export function loadLikedIds(): Promise<void> {
  const at = session
  return (likedLoading ??= window.ytm.playlistTracks('LM').then(
    (tracks: Track[]) => void (at === session && setLikedIds(new Set(tracks.map((t) => t.videoId)))),
    () => void (likedLoading = null) // tried again on the next sign-in or like
  ))
}
export const isLiked = (videoId: string): boolean | undefined => (likedIds ? likedIds.has(videoId) : undefined)
export function noteLiked(videoId: string, on: boolean): void {
  if (on) unlikedHere.delete(videoId)
  else unlikedHere.set(videoId, Date.now())
  if (!likedIds || likedIds.has(videoId) === on) return void likedSubs.forEach((f) => f())
  const next = new Set(likedIds)
  if (on) next.add(videoId)
  else next.delete(videoId)
  setLikedIds(next)
}
// Likes and unlikes made here this session. YouTube Music's own heart (what the player reports)
// doesn't hear of them, so for these songs it's never used to correct the list (see App).
let ratedHere: ReadonlyMap<string, boolean> = new Map()
const ratedSubs = new Set<() => void>()
function markRated(videoId: string, on: boolean): void {
  if (ratedHere.get(videoId) === on) return
  ratedHere = new Map(ratedHere).set(videoId, on)
  ratedSubs.forEach((f) => f())
}
export const ratedHereNow = (videoId: string): boolean => ratedHere.has(videoId)
export const useRatedHere = (): ReadonlyMap<string, boolean> =>
  useSyncExternalStore(
    (f) => (ratedSubs.add(f), () => void ratedSubs.delete(f)),
    () => ratedHere
  )
// Saves a song to / removes it from Liked Songs. The heart, the tick and the toast change at once,
// as on Spotify. Main sends the presses one at a time and answers with how the song was left (the
// last press wins), so a quick double press ends where it should; if YouTube said no, everything
// goes back to how it is there.
export function rateSong(videoId: string, like: boolean, toast: (msg: string) => void): Promise<void> {
  noteLiked(videoId, like)
  markRated(videoId, like)
  toast(like ? 'Added to Liked Songs' : 'Removed from Liked Songs')
  const settle = (liked: boolean) => (ratedHere.get(videoId) === like ? (markRated(videoId, liked), noteLiked(videoId, liked)) : undefined)
  return window.ytm.rate(videoId, like).then(
    ({ ok, liked }) => {
      settle(liked)
      // (YouTube Music's list takes a moment to show the change, so it's fetched again after one.)
      if (ok) likedChangedSoon()
      else toast('That didn’t work — try again')
    },
    () => (settle(!like), toast('That didn’t work — try again'))
  )
}
export const useLikedIds = (): Set<string> | null =>
  useSyncExternalStore(
    (f) => (likedSubs.add(f), () => void likedSubs.delete(f)),
    () => likedIds
  )
