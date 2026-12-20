export const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export type BmNode = { name: string; url?: string; children?: BmNode[] }
export type Bookmarks = { chrome: BmNode[]; edge: BmNode[]; notes: string[] }
export type BookmarkSource = 'google' | 'microsoft'
// 双浏览器隔离容器：google=Chrome 模式，microsoft=Edge 模式。
// 两容器独立数据目录，登录态互不互通，标签带 G/M 标示。
export type Container = BookmarkSource
export type Tab = { id: string; title: string; url: string; pinned: boolean; container?: Container }
export const containerOfEngine = (engine: Settings['engine']): Container =>
  engine === 'bing' ? 'microsoft' : 'google'
export const tabContainer = (t: Tab): Container => t.container === 'microsoft' ? 'microsoft' : 'google'
export const tabWebviewLabel = (t: Tab): string =>
  `content-${tabContainer(t) === 'microsoft' ? 'm' : 'g'}-${t.id.replace(/[^a-zA-Z0-9]/g, '')}`
export type Settings = {
  engine: 'google' | 'bing'
  autoFetchProfile: boolean
  showAccountName: boolean
  syncBookmarks: boolean
  syncTabs: boolean // Google/Chrome 标签页（读本机 Sessions）
  syncHistory: boolean // Google/Chrome 历史（读本机 History）
  msSyncTabs: boolean // Microsoft/Edge 标签页
  msSyncHistory: boolean // Microsoft/Edge 历史
  saveLoginState: boolean
  bookmarkMode: 'auto' | 'always' | 'never'
  bookmarkRows: 'all' | 'google' | 'microsoft' | 'hidden' // 旧版字段，保留兼容
  bookmarkSource: BookmarkSource // 书签单行当前展示哪个浏览器（点 G/M 图标切换）
  bookmarkPinned: boolean // 右上角标签按钮固定书签行
  winBtnPos: 'left' | 'right'
  winBtnStyle: 'mac' | 'windows'
  macAnim: boolean
  animSpeed: number // 0.5 - 1.5
  reduceMotion: boolean
  theme: 'light' | 'dark' // JetBrains 亮色 / 深色
  sidebarMode: 'expanded' | 'collapsed' | 'locked' // 标签栏：展开 / 隐藏（细轨）/ 锁定常驻
  gmailNotif: boolean
  outlookNotif: boolean
  notifPos: 'top-right' | 'bottom-right' | 'off'
  notifDuration: number
  dndEnabled: boolean
  dndStart: string
  dndEnd: string
  restoreTabs: boolean
  glassIntensity: number // 0 - 1，液态玻璃不透明度
  musicEnabled: boolean
  autostart: boolean // 开机自启动（镜像 Windows 注册表 Run 项，注册表为准）
  autostartMinimized: boolean // 自启动时最小化（静默启动）
  compatMode: boolean // 兼容模式（禁用 GPU）：默认开防视频页闪退，Rust 文件为准，重启生效
}

export const defaultSettings: Settings = {
  engine: 'google',
  autoFetchProfile: true,
  showAccountName: true,
  syncBookmarks: true,
  syncTabs: false,
  syncHistory: false,
  msSyncTabs: false,
  msSyncHistory: false,
  saveLoginState: true,
  bookmarkMode: 'auto',
  bookmarkRows: 'all',
  bookmarkSource: 'google',
  bookmarkPinned: false,
  winBtnPos: 'left',
  winBtnStyle: 'mac',
  macAnim: true,
  animSpeed: 1,
  reduceMotion: false,
  theme: 'light',
  sidebarMode: 'expanded',
  gmailNotif: true,
  outlookNotif: true,
  notifPos: 'top-right',
  notifDuration: 8,
  dndEnabled: false,
  dndStart: '23:00',
  dndEnd: '08:00',
  restoreTabs: true,
  glassIntensity: 0.7,
  musicEnabled: true,
  autostart: false,
  autostartMinimized: false,
  compatMode: true,
}

const KEY = 'hunflow-settings'
export function loadSettings(): Settings {
  try {
    const s = { ...defaultSettings, ...JSON.parse(localStorage.getItem(KEY) || '{}') }
    if ((s.theme as string) === 'white') s.theme = 'light' // v0.1.4 液态玻璃主题迁移
    // 旧版「显示哪行」迁移到单行切换的默认来源
    if (!s.bookmarkSource && (s.bookmarkRows === 'google' || s.bookmarkRows === 'microsoft')) {
      s.bookmarkSource = s.bookmarkRows
    }
    return s
  } catch {
    return defaultSettings
  }
}
export function saveSettings(s: Settings) {
  localStorage.setItem(KEY, JSON.stringify(s))
}

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(cmd, args)
}

export async function emitTo(target: string, event: string, payload: unknown) {
  if (!inTauri) return
  const { emitTo } = await import('@tauri-apps/api/event')
  await emitTo(target, event, payload).catch(() => {})
}

declare const __APP_VERSION__: string
export const APP_VERSION: string = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'dev'

// 账号资料：程序内登录后自动获取（Rust 侧带登录 cookie 请求账号页解析）。
// 拿不到就 loggedIn=false 如实显示未登录，不用假头像假名字。
export type AccountProfile = {
  provider: 'google' | 'microsoft'
  loggedIn: boolean
  name: string
  email: string
  avatar: string | null
  error: string | null
}
export type AccountState = {
  google: AccountProfile | null
  microsoft: AccountProfile | null
  fetching: boolean
}
const ACCOUNT_KEY = 'hunflow-account'
// 清理旧版乱码缓存（如名字「/idvp_worker.js」、邮箱「%.@.null」）：
// 名字像路径/文件名或邮箱不合法时换成占位文案，不再显示乱码。
export function sanitizeProfile(p: AccountProfile | null): AccountProfile | null {
  if (!p) return null
  const emailOk = /^[A-Za-z0-9][A-Za-z0-9._%+-]*[A-Za-z0-9]@[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/.test(p.email || '')
    && !/\.(null|localhost|invalid|local)$/i.test(p.email || '')
  const nameBad = !p.name || /[/\\@%={}<>]/.test(p.name) || /\.(js|css|html?|json|png|jpe?g|svg|ico)$/i.test(p.name)
  if (!nameBad && (emailOk || !p.email)) return p
  return {
    ...p,
    name: nameBad ? (p.provider === 'microsoft' ? 'Microsoft 账号·已登录' : 'Google 账号·已登录') : p.name,
    email: emailOk ? p.email : '',
  }
}
export function loadAccountCache(): AccountState {
  try {
    const p = JSON.parse(localStorage.getItem(ACCOUNT_KEY) || 'null')
    if (p) return { google: sanitizeProfile(p.google || null), microsoft: sanitizeProfile(p.microsoft || null), fetching: false }
  } catch { /* ignore */ }
  return { google: null, microsoft: null, fetching: false }
}
export function saveAccountCache(a: AccountState) {
  localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ google: a.google, microsoft: a.microsoft }))
}

// 主界面广播给浮层图层（搜索/书签/右上角/音乐）的共享状态
export type ChromeState = {
  settings: Settings
  bookmarks: Bookmarks | null
  activeUrl: string
  recent: Tab[]
  notif: { title: string; body: string } | null
  music: MusicState
  playlistOpen: boolean
  account: AccountState
  browserSync: BrowserSyncState
  pageLoading: boolean
}

// 同步标签页/历史：读本机 Chrome/Edge 本地数据，只读不上传
export type HistoryEntry = {
  source: 'chrome' | 'edge'; title: string; url: string
  lastVisitMs: number; visitCount: number
}
export type BrowserTabEntry = { source: 'chrome' | 'edge'; title: string; url: string }
export type BrowserSyncState = {
  history: HistoryEntry[]
  tabs: BrowserTabEntry[]
  notes: string[]
  loading: boolean
  error: string | null
}
export const emptyBrowserSync: BrowserSyncState = {
  history: [], tabs: [], notes: [], loading: false, error: null,
}

export function toUrl(input: string, engine: Settings['engine']): string {
  const s = input.trim()
  if (/^https?:\/\//i.test(s)) return s
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(s) && !s.includes(' ')) return `https://${s}`
  return engine === 'google'
    ? `https://www.google.com/search?q=${encodeURIComponent(s)}`
    : `https://www.bing.com/search?q=${encodeURIComponent(s)}`
}

export function flattenBookmarks(nodes: BmNode[], path = ''): { name: string; url: string; path: string }[] {
  const out: { name: string; url: string; path: string }[] = []
  for (const n of nodes) {
    if (n.url) out.push({ name: n.name, url: n.url, path })
    if (n.children) out.push(...flattenBookmarks(n.children, path ? `${path} / ${n.name}` : n.name))
  }
  return out
}

// ---------- 音乐：状态由主界面持有，状态栏/歌单图层只渲染+发动作 ----------
// v0.1.6：歌单拆成独立固定尺寸子图层，只显隐不缩放（修点歌单闪一下：
// 旧版开关歌单时音乐图层高度 40↔480 且位置/尺寸分步调整，中间帧闪烁）。
// 汽水没有网页听歌入口（music.douyin.com 是音乐人合作平台），真实歌曲
// 走分享链接导入：解析分享页的歌名/歌手/封面/歌词/音频流，程序内播放。

export type LyricLine = { startMs: number; endMs: number; text: string }
export type Song = {
  id: string
  title: string
  artist: string
  cover?: string
  duration?: number // 秒
  lyrics?: LyricLine[]
  audioUrl?: string // 签名流地址，会过期，播放前按 shareUrl 重解析
  shareUrl?: string
  trackId?: string
  resolvedAt?: number
  demo?: boolean
  hue?: number
  neteaseId?: number
  sodaCache?: boolean // 本机汽水桌面端缓存里的歌（播过的），无音频流，靠汽水客户端播放
}
export type MusicSource = 'qishui' | 'netease'
export type NeteasePlaylist = { id: number; name: string; count: number; cover?: string; own: boolean }
export type MusicState = {
  started: boolean
  playing: boolean
  currentId: string
  source: MusicSource
  autoplay: boolean
  liked: string[]
  imported: Song[]
  demoRemoved: boolean
  notice: string | null
  // 网易云真实歌单（程序内已登录会话同步）
  neteaseLoggedIn: boolean
  neteaseNickname: string
  neteasePlaylists: NeteasePlaylist[]
  neteasePlaylistId: number
  neteaseSongs: Song[]
  neteaseSyncing: boolean
  neteaseError: string | null
  // 本机汽水音乐桌面端（SMTC 正在播放 + LunaCache 缓存歌曲）
  sodaSongs: Song[]
  sodaNote: string
  sodaSyncing: boolean
  sodaNow: SodaNow | null
}
export type SodaNow = {
  title: string; artist: string; playing: boolean
  position: number; duration: number; source: string
  lyrics: LyricLine[]; cover?: string
}
export type MusicAction =
  | { type: 'play'; id?: string }
  | { type: 'toggle' }
  | { type: 'next'; auto?: boolean }
  | { type: 'prev' }
  | { type: 'ended' }
  | { type: 'like'; id: string }
  | { type: 'source'; source: MusicSource }
  | { type: 'autoplay'; value: boolean }
  | { type: 'import'; song: Song }
  | { type: 'remove'; id: string }
  | { type: 'removeDemo' }
  | { type: 'notice'; notice: string | null }
  | { type: 'neteaseSync' }
  | { type: 'neteaseSelect'; playlistId: number }
  | { type: 'sodaSync' }
  | { type: 'sodaControl'; action: 'play' | 'pause' | 'toggle' | 'next' | 'prev' }
  | { type: 'sodaLaunch' }

export const DEMO_SONGS: Song[] = [
  { id: 'demo-1', title: '示例歌曲一', artist: '示例歌手', hue: 205, demo: true, duration: 222, lyrics: [{ startMs: 0, endMs: 30000, text: '歌词逐字唱到哪里，就亮到哪里' }] },
  { id: 'demo-2', title: '示例歌曲二', artist: '示例歌手', hue: 340, demo: true, duration: 222, lyrics: [{ startMs: 0, endMs: 30000, text: '换一首歌，封面和歌名一起切换' }] },
  { id: 'demo-3', title: '示例歌曲三', artist: '示例歌手', hue: 38, demo: true, duration: 222, lyrics: [{ startMs: 0, endMs: 30000, text: '悬停状态栏，控制按钮才浮出来' }] },
  { id: 'demo-4', title: '示例歌曲四', artist: '示例歌手', hue: 150, demo: true, duration: 222, lyrics: [{ startMs: 0, endMs: 30000, text: '红心收藏过的歌，会进我喜欢的歌单' }] },
  { id: 'demo-5', title: '示例歌曲五', artist: '示例歌手', hue: 265, demo: true, duration: 222, lyrics: [{ startMs: 0, endMs: 30000, text: '自动播放开着，播完接着下一首' }] },
  { id: 'demo-6', title: '示例歌曲六', artist: '示例歌手', hue: 190, demo: true, duration: 222, lyrics: [{ startMs: 0, endMs: 30000, text: '歌单默认五首，展开能看十首' }] },
  { id: 'demo-7', title: '示例歌曲七', artist: '示例歌手', hue: 320, demo: true, duration: 222, lyrics: [{ startMs: 0, endMs: 30000, text: '汽水分享链接，粘贴就能导入' }] },
  { id: 'demo-8', title: '示例歌曲八', artist: '示例歌手', hue: 95, demo: true, duration: 222, lyrics: [{ startMs: 0, endMs: 30000, text: '状态栏实色清楚，不占页面高度' }] },
  { id: 'demo-9', title: '示例歌曲九', artist: '示例歌手', hue: 250, demo: true, duration: 222, lyrics: [{ startMs: 0, endMs: 30000, text: '默认不开启，点播放才开始唱' }] },
  { id: 'demo-10', title: '示例歌曲十', artist: '示例歌手', hue: 15, demo: true, duration: 222, lyrics: [{ startMs: 0, endMs: 30000, text: '导入的歌和示例分开标注' }] },
]

export const allSongs = (m: MusicState): Song[] =>
  m.source === 'netease' && m.neteaseSongs.length
    ? m.neteaseSongs
    : [...m.imported, ...m.sodaSongs, ...(m.demoRemoved ? [] : DEMO_SONGS)]

const MUSIC_KEY = 'hunflow-music-v2'
export function loadMusic(): MusicState {
  const base: MusicState = {
    started: false, playing: false, currentId: 'demo-1', source: 'qishui',
    autoplay: true, liked: [], imported: [], demoRemoved: false, notice: null,
    neteaseLoggedIn: false, neteaseNickname: '', neteasePlaylists: [],
    neteasePlaylistId: 0, neteaseSongs: [], neteaseSyncing: false, neteaseError: null,
    sodaSongs: [], sodaNote: '', sodaSyncing: false, sodaNow: null,
  }
  try {
    const p = JSON.parse(localStorage.getItem(MUSIC_KEY) || 'null')
    if (p) {
      return {
        ...base,
        currentId: typeof p.currentId === 'string' ? p.currentId : base.currentId,
        source: p.source === 'netease' ? 'netease' : 'qishui',
        autoplay: p.autoplay !== false,
        liked: Array.isArray(p.liked) ? p.liked : [],
        imported: Array.isArray(p.imported) ? p.imported : [],
        demoRemoved: !!p.demoRemoved,
        neteaseLoggedIn: !!p.neteaseLoggedIn,
        neteaseNickname: p.neteaseNickname || '',
        neteasePlaylists: Array.isArray(p.neteasePlaylists) ? p.neteasePlaylists : [],
        neteasePlaylistId: p.neteasePlaylistId || 0,
        neteaseSongs: Array.isArray(p.neteaseSongs) ? p.neteaseSongs : [],
        sodaSongs: Array.isArray(p.sodaSongs) ? p.sodaSongs : [],
        sodaNote: p.sodaNote || '',
      }
    }
    // 迁移旧版偏好（自动播放/红心序号/来源）
    const old = JSON.parse(localStorage.getItem('hunflow-music-prefs') || 'null')
    if (old) {
      base.autoplay = old.autoplay !== false
      base.source = old.source === 'netease' ? 'netease' : 'qishui'
      base.liked = (Array.isArray(old.liked) ? old.liked : []).map((i: number) => `demo-${i + 1}`)
    }
  } catch { /* ignore */ }
  return base
}
export function saveMusic(m: MusicState) {
  const { started: _s, playing: _p, notice: _n, neteaseSyncing: _y, neteaseError: _e, sodaSyncing: _ss, sodaNow: _sn, ...persist } = m
  localStorage.setItem(MUSIC_KEY, JSON.stringify(persist))
}

// 从粘贴的分享文案里提取链接，如「《隐身刺客》@汽水音乐 https://qishui.douyin.com/s/xxxx/」
export function extractShareUrl(text: string): string | null {
  const m = text.match(/https?:\/\/[^\s，。；、"'）)]+/)
  return m ? m[0] : null
}

// 解析汽水分享页 HTML（_ROUTER_DATA 里的 track 数据）。
// 真机走 Rust 命令 fetch（无 CORS 问题），网页预览走 fetch + 本函数。
export function parseQishuiHtml(html: string, shareUrl: string): Song {
  const marker = '_ROUTER_DATA = '
  const i = html.indexOf(marker)
  if (i < 0) throw new Error('分享页里没找到歌曲数据，可能不是汽水歌曲分享链接')
  const jsonText = html.slice(i + marker.length)
  // JSON 后面还有其他脚本，逐字符找配平的结束位置
  let depth = 0, inStr = false, esc = false, end = -1
  for (let j = 0; j < jsonText.length; j++) {
    const c = jsonText[j]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
    } else if (c === '"') inStr = true
    else if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) { end = j + 1; break } }
  }
  if (end < 0) throw new Error('分享页数据不完整')
  const data = JSON.parse(jsonText.slice(0, end))
  const aw = data?.loaderData?.track_page?.audioWithLyricsOption
  if (!aw?.trackName) throw new Error('没解析到歌名，可能不是单曲分享链接（歌单链接暂不支持）')
  const sentences = aw.lyrics?.sentences || []
  return {
    id: `qishui-${aw.track_id || shareUrl}`,
    title: aw.trackName,
    artist: aw.artistName || '未知歌手',
    cover: aw.coverURL || undefined,
    duration: typeof aw.duration === 'number' ? aw.duration : undefined,
    lyrics: sentences
      .filter((x: any) => x && typeof x.text === 'string')
      .map((x: any) => ({ startMs: x.startMs || 0, endMs: x.endMs || 0, text: String(x.text).trim() })),
    audioUrl: aw.url || undefined,
    shareUrl,
    trackId: aw.track_id ? String(aw.track_id) : undefined,
    resolvedAt: Date.now(),
  }
}

export async function resolveQishuiShare(text: string): Promise<Song> {
  const url = extractShareUrl(text)
  if (!url) throw new Error('没找到链接，把汽水分享的整段文案粘贴进来即可')
  let host = ''
  try { host = new URL(url).hostname } catch { throw new Error('链接格式不对') }
  if (!/(^|\.)douyin\.com$/.test(host)) throw new Error('只支持汽水音乐分享链接（qishui.douyin.com）')
  if (inTauri) {
    const song = await invoke<Song>('resolve_qishui_share', { url })
    return { ...song, resolvedAt: Date.now() }
  }
  const resp = await fetch(url, { redirect: 'follow' })
  if (!resp.ok) throw new Error(`分享页打开失败（${resp.status}）`)
  return parseQishuiHtml(await resp.text(), url)
}
