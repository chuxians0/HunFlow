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
  autostart: false,
  autostartMinimized: false,
  compatMode: true,
}

const KEY = 'hunflow-settings'
export function loadSettings(): Settings {
  try {
    // v1.1.0 瘦身：音乐组件已删除，清理旧版音乐数据，不报错不残留
    localStorage.removeItem('hunflow-music-v2')
    localStorage.removeItem('hunflow-music-prefs')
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

// 顶部栏共享状态（v1.1.0 起顶部栏在主界面 DOM 内，不再有浮层图层广播）
export type TopState = {
  settings: Settings
  bookmarks: Bookmarks | null
  activeUrl: string
  recent: Tab[]
  notif: { title: string; body: string } | null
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
