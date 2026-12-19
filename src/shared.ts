export const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export type Settings = {
  engine: 'google' | 'bing'
  autoFetchProfile: boolean
  showAccountName: boolean
  syncBookmarks: boolean
  syncTabs: boolean
  syncHistory: boolean
  saveLoginState: boolean
  bookmarkMode: 'auto' | 'always' | 'never'
  bookmarkRows: 'all' | 'google' | 'microsoft' | 'hidden'
  bookmarkPinned: boolean // 右上角标签按钮固定收藏行
  winBtnPos: 'left' | 'right'
  winBtnStyle: 'mac' | 'windows'
  macAnim: boolean
  animSpeed: number // 0.5 - 1.5
  reduceMotion: boolean
  theme: 'white'
  gmailNotif: boolean
  outlookNotif: boolean
  notifPos: 'top-right' | 'bottom-right' | 'off'
  notifDuration: number
  dndEnabled: boolean
  dndStart: string
  dndEnd: string
  restoreTabs: boolean
  glassIntensity: number // 0 - 1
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
  bookmarkPinned: false,
  winBtnPos: 'left',
  winBtnStyle: 'mac',
  macAnim: true,
  animSpeed: 1,
  reduceMotion: false,
  theme: 'white',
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
    return { ...defaultSettings, ...JSON.parse(localStorage.getItem(KEY) || '{}') }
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
