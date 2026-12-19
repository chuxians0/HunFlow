export const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export type BmNode = { name: string; url?: string; children?: BmNode[] }
export type Bookmarks = { chrome: BmNode[]; edge: BmNode[]; notes: string[] }
export type Tab = { id: string; title: string; url: string; pinned: boolean }
export type BookmarkSource = 'google' | 'microsoft'

export type Settings = {
  engine: 'google' | 'bing'
  autoFetchProfile: boolean
  showAccountName: boolean
  syncBookmarks: boolean
  syncTabs: boolean
  syncHistory: boolean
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
}

export const defaultSettings: Settings = {
  engine: 'google',
  autoFetchProfile: true,
  showAccountName: true,
  syncBookmarks: true,
  syncTabs: false,
  syncHistory: false,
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

// 主界面广播给浮层图层（搜索/书签/右上角/音乐）的共享状态
export type ChromeState = {
  settings: Settings
  bookmarks: Bookmarks | null
  activeUrl: string
  recent: Tab[]
  notif: { title: string; body: string } | null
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
