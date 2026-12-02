import { contextBridge, ipcRenderer, webFrame } from 'electron'
import type { Action } from '../shared/shortcuts'
import type { Card, Chords, DownloadQuality, DownloadsState, HomeData, LibraryFilter, Lyrics, MainPrefs, More, PlayerCommand, PlayerState, Privacy, SearchFilter, Track, UpdateState, VideoRect, YtmSetting } from '../shared/types'
import type { LyricsQuery } from '../main/lyrics'
import type { TransferApi, TransferState } from '../shared/transfer'

export interface PopupItem {
  id: string
  label: string
  enabled?: boolean
  checked?: boolean
  submenu?: PopupItem[]
}

// Importing from Spotify: each call goes over one channel as (method, ...arguments).
const call =
  <K extends keyof TransferApi>(method: K) =>
  (...args: Parameters<TransferApi[K]>) =>
    ipcRenderer.invoke('transfer', method, ...args) as ReturnType<TransferApi[K]>
const transfer: TransferApi = {
  state: call('state'),
  connect: call('connect'),
  cancel: call('cancel'),
  start: call('start'),
  stop: call('stop'),
  resume: call('resume'),
  reset: call('reset'),
  disconnect: call('disconnect'),
  find: call('find'),
  fix: call('fix'),
  swap: call('swap'),
  keep: call('keep'),
  keepAll: call('keepAll')
}

const bridge = {
  authStatus: (): Promise<boolean> => ipcRenderer.invoke('auth:status'),
  login: () => ipcRenderer.invoke('auth:login'),
  logout: () => ipcRenderer.invoke('auth:logout'),
  account: (): Promise<{ name: string; photo: string } | null> => ipcRenderer.invoke('yt:account'),
  home: (chip?: string): Promise<HomeData> => ipcRenderer.invoke('yt:home', chip),
  explore: () => ipcRenderer.invoke('yt:explore'),
  moods: () => ipcRenderer.invoke('yt:moods'),
  mood: (params: string) => ipcRenderer.invoke('yt:mood', params),
  // 'duplicate' when the song is already there (pass `force` to add it again anyway).
  addToPlaylist: (playlistId: string, videoId: string, force?: boolean): Promise<'added' | 'duplicate'> =>
    ipcRenderer.invoke('yt:addToPlaylist', playlistId, videoId, force),
  removeFromPlaylist: (playlistId: string, videoId: string) =>
    ipcRenderer.invoke('yt:removeFromPlaylist', playlistId, videoId),
  savablePlaylists: (videoId: string): Promise<Card[]> => ipcRenderer.invoke('yt:savablePlaylists', videoId),
  updatePlaylist: (id: string, e: { title?: string; description?: string; privacy?: Privacy }) => ipcRenderer.invoke('yt:updatePlaylist', id, e),
  deletePlaylist: (id: string) => ipcRenderer.invoke('yt:deletePlaylist', id),
  playlistSuggestions: (id: string, refresh?: boolean): Promise<Track[]> => ipcRenderer.invoke('yt:playlistSuggestions', id, refresh),
  setPlaylistCover: (id: string, image: { base64: string; mime: string }) => ipcRenderer.invoke('yt:setPlaylistCover', id, image),
  // Resolves to how the song was left (the last press wins); ok is false if YouTube said no.
  rate: (videoId: string, like: boolean): Promise<{ ok: boolean; liked: boolean }> => ipcRenderer.invoke('yt:rate', videoId, like),
  subscribe: (channelId: string, on: boolean) => ipcRenderer.invoke('yt:subscribe', channelId, on),
  saveToLibrary: (playlistId: string, on: boolean) => ipcRenderer.invoke('yt:saveToLibrary', playlistId, on),
  browseMore: (more: More): Promise<Card[]> => ipcRenderer.invoke('yt:browseMore', more),
  ytmSettings: (): Promise<YtmSetting[]> => ipcRenderer.invoke('ytm:settings'),
  applyYtmSetting: (endpoint: unknown) => ipcRenderer.invoke('ytm:applySetting', endpoint),
  library: (f: LibraryFilter) => ipcRenderer.invoke('yt:library', f),
  playlist: (id: string, peek?: boolean) => ipcRenderer.invoke('yt:playlist', id, peek),
  playlistMore: (id: string, have: number) => ipcRenderer.invoke('yt:playlistMore', id, have),
  // Every song of a long playlist at once, rather than page by page.
  playlistTracks: (id: string): Promise<Track[]> => ipcRenderer.invoke('yt:playlistTracks', id),
  createPlaylist: (title: string, videoIds?: string[], privacy?: Privacy): Promise<string> =>
    ipcRenderer.invoke('yt:createPlaylist', title, videoIds, privacy),
  album: (id: string) => ipcRenderer.invoke('yt:album', id),
  artist: (id: string) => ipcRenderer.invoke('yt:artist', id),
  search: (q: string, filter?: SearchFilter) => ipcRenderer.invoke('yt:search', q, filter),
  lyrics: (q: LyricsQuery): Promise<Lyrics | null> => ipcRenderer.invoke('yt:lyrics', q),
  downloads: (): Promise<DownloadsState> => ipcRenderer.invoke('dl:state'),
  // Resolves once they've all finished, naming any that couldn't be downloaded.
  download: (tracks: Track[], quality: DownloadQuality): Promise<{ failed: string[] }> => ipcRenderer.invoke('dl:add', tracks, quality),
  removeDownloads: (videoIds: string[]): Promise<void> => ipcRenderer.invoke('dl:remove', videoIds),
  chords: (videoId: string): Promise<Chords> => ipcRenderer.invoke('yt:chords', videoId),
  cmd: (c: PlayerCommand) => ipcRenderer.invoke('player:cmd', c),
  state: (): Promise<PlayerState | null> => ipcRenderer.invoke('player:get'),
  updateState: (): Promise<UpdateState> => ipcRenderer.invoke('update:state'),
  // Both answer in a native dialog: check asks GitHub first, prompt acts on what's already known.
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  promptUpdate: () => ipcRenderer.invoke('update:prompt'),
  popup: (items: PopupItem[]): Promise<string | null> =>
    ipcRenderer.invoke('ui:popup', items),
  open: (url: string) => ipcRenderer.invoke('ui:open', url),
  copy: (text: string) => ipcRenderer.invoke('ui:copy', text),
  fullscreen: (on?: boolean): Promise<boolean> => ipcRenderer.invoke('ui:fullscreen', on),
  log: (msg: string, level?: 'info' | 'warn' | 'error') => ipcRenderer.invoke('ui:log', msg, level),
  zoom: (): number => webFrame.getZoomFactor(),
  videoRect: (r: VideoRect | null) => ipcRenderer.invoke('ui:videoRect', r),
  setBindings: (b: Record<Action, string[]>) => ipcRenderer.invoke('ui:bindings', b),
  setPrefs: (p: MainPrefs) => ipcRenderer.invoke('ui:prefs', p),
  onState: (cb: (s: PlayerState) => void) => {
    const fn = (_: unknown, s: PlayerState) => cb(s)
    ipcRenderer.on('player:state', fn)
    return () => void ipcRenderer.removeListener('player:state', fn)
  },
  onTime: (cb: (t: number) => void) => {
    const fn = (_: unknown, t: number) => cb(t)
    ipcRenderer.on('player:time', fn)
    return () => void ipcRenderer.removeListener('player:time', fn)
  },
  transfer,
  onTransfer: (cb: (s: TransferState) => void) => {
    const fn = (_: unknown, s: TransferState) => cb(s)
    ipcRenderer.on('transfer', fn)
    return () => void ipcRenderer.removeListener('transfer', fn)
  },
  onDownloads: (cb: (s: DownloadsState) => void) => {
    const fn = (_: unknown, s: DownloadsState) => cb(s)
    ipcRenderer.on('downloads', fn)
    return () => void ipcRenderer.removeListener('downloads', fn)
  },
  // The playing song's chords, as they're worked out (only while the chords setting is on).
  onChords: (cb: (c: Chords) => void) => {
    const fn = (_: unknown, c: Chords) => cb(c)
    ipcRenderer.on('chords', fn)
    return () => void ipcRenderer.removeListener('chords', fn)
  },
  onMenu: (cb: (a: Action) => void) => {
    const fn = (_: unknown, a: Action) => cb(a)
    ipcRenderer.on('menu:action', fn)
    return () => void ipcRenderer.removeListener('menu:action', fn)
  },
  onFullscreen: (cb: (on: boolean) => void) => {
    const fn = (_: unknown, on: boolean) => cb(on)
    ipcRenderer.on('fullscreen', fn)
    return () => void ipcRenderer.removeListener('fullscreen', fn)
  },
  onAuth: (cb: (ok: boolean) => void) => {
    const fn = (_: unknown, ok: boolean) => cb(ok)
    ipcRenderer.on('auth', fn)
    return () => void ipcRenderer.removeListener('auth', fn)
  },
  // The menu bar item's look was changed from its own menu.
  onMenuBarLook: (cb: (p: Pick<MainPrefs, 'menuBar' | 'menuBarIcon'>) => void) => {
    const fn = (_: unknown, p: Pick<MainPrefs, 'menuBar' | 'menuBarIcon'>) => cb(p)
    ipcRenderer.on('prefs:menuBar', fn)
    return () => void ipcRenderer.removeListener('prefs:menuBar', fn)
  },
  onUpdate: (cb: (s: UpdateState) => void) => {
    const fn = (_: unknown, s: UpdateState) => cb(s)
    ipcRenderer.on('update', fn)
    return () => void ipcRenderer.removeListener('update', fn)
  },
  // The daily check found a newer version (a manual check answers in a dialog instead).
  onUpdateFound: (cb: (version: string) => void) => {
    const fn = (_: unknown, v: string) => cb(v)
    ipcRenderer.on('update:found', fn)
    return () => void ipcRenderer.removeListener('update:found', fn)
  },
  // An automatic update finished downloading; it goes in when ytspot quits.
  onUpdateReady: (cb: (version: string) => void) => {
    const fn = (_: unknown, v: string) => cb(v)
    ipcRenderer.on('update:ready', fn)
    return () => void ipcRenderer.removeListener('update:ready', fn)
  }
}

export type Bridge = typeof bridge
contextBridge.exposeInMainWorld('ytm', bridge)
