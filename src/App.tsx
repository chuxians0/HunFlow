import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  APP_VERSION, containerOfEngine, inTauri, invoke, loadAccountCache, loadSettings,
  tabContainer, tabWebviewLabel,
  saveAccountCache, saveSettings,
  emptyBrowserSync,
  type AccountProfile, type AccountState, type Bookmarks, type BrowserSyncState,
  type Container, type Settings, type Tab, type TopState,
} from './shared'
import { Favicon, hostOf } from './Favicon'
import { ContainerLogo } from './logos'
import { BookmarkRow, TopBar, type TopCallbacks } from './TopBar'

// v1.1.0 瘦身版：删除音乐组件，取消全部 chrome 子 WebView 图层
// （search/corner/bookmark/music/playlist），顶部工具栏/书签行/
// 搜索建议/文件夹下拉/设置全在主界面 DOM，启动无图层等待、
// 点击即响应。只剩单主窗口 + 内容 WebView（双容器 + 标签池上限 3）。

const uid = () => Math.random().toString(36).slice(2, 9)
// 任何后台请求不许无限转圈：超时就报错保留缓存，界面先可用
const invokeTimeout = async <T,>(cmd: string, args: Record<string, unknown> | undefined, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      invoke<T>(cmd, args),
      new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`超过 ${Math.round(ms / 1000)} 秒没响应，已保留上次结果`)), ms) }),
    ])
  } finally { if (timer) clearTimeout(timer) }
}
// content-g-<id>/content-m-<id> -> 标签 id（id 本身无连字符）
const tabIdFromLabel = (label?: string): string | null => {
  const m = label?.match(/^content-[gm]-(.+)$/)
  return m ? m[1] : null
}
const blankTab = (container: Container = 'google'): Tab =>
  ({ id: uid(), title: '新标签页', url: '', pinned: false, container })

export default function App() {
  const [settings, setSettings] = useState<Settings>(() => {
    const s = loadSettings()
    const q = new URLSearchParams(location.search)
    if (q.has('seed-sync')) {
      return { ...s, syncTabs: true, syncHistory: true, msSyncTabs: true, msSyncHistory: true }
    }
    if (q.has('seed-win-right')) {
      return { ...s, winBtnPos: 'right' as const, winBtnStyle: q.get('seed-win-right') === 'windows' ? 'windows' as const : 'mac' as const }
    }
    return s
  })
  const [tabs, setTabs] = useState<Tab[]>(() => {
    if (new URLSearchParams(location.search).has('seed-containers')) {
      return [
        { id: 'seedg1', title: '抖音（账号一）', url: 'https://www.douyin.com/', pinned: false, container: 'google' },
        { id: 'seedm1', title: '抖音（账号二）', url: 'https://www.douyin.com/', pinned: false, container: 'microsoft' },
        blankTab('microsoft'),
      ]
    }
    const s = loadSettings()
    if (s.restoreTabs) {
      try {
        const saved = JSON.parse(localStorage.getItem('hunflow-tabs') || '[]') as Tab[]
        if (saved.length) {
          // 存量重复标签启动时自动合并：同网址只留一个（优先固定/第一个）
          const seen = new Set<string>()
          const merged = saved.filter((t) => {
            if (!t.url) return true
            // 同网址不同容器是两个独立登录标签，都保留
            const key = `${tabContainer(t)}|${t.url.replace(/\/$/, '')}`
            if (seen.has(key)) return false
            seen.add(key)
            return true
          }).map((t) => ({ ...t, container: tabContainer(t) }))
          return merged.length ? merged : [blankTab()]
        }
      } catch { /* ignore */ }
    }
    return [blankTab()]
  })
  const [activeId, setActiveId] = useState(() => tabs[0]?.id)
  const [bmOpen, setBmOpen] = useState(false)
  // 用户点标签按钮取消固定后，即使新标签页也立即收起书签行，
  // 让点击效果当场可见；鼠标离开顶部再回来才恢复临时滑出。
  const [bmDismissed, setBmDismissed] = useState(false)
  const [bookmarks, setBookmarks] = useState<Bookmarks | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(() => new URLSearchParams(location.search).has('settings'))
  const [settingsPage, setSettingsPage] = useState(() => new URLSearchParams(location.search).get('settings') || '通用')
  const [notif, setNotif] = useState<null | { title: string; body: string }>(null)
  const [navError, setNavError] = useState<string | null>(null)
  const [layoutTick, setLayoutTick] = useState(0)
  const bootAt = useRef(Date.now())
  const logBoot = useCallback((msg: string) => {
    if (inTauri) invoke('log_event', { msg: `+${Date.now() - bootAt.current}ms ${msg}` }).catch(() => {})
  }, [])
  // 书签自动隐藏：悬停顶部滑出，离开限时收回（固定/始终显示不受影响）
  const bmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showBookmarksTemp = useCallback(() => {
    if (bmTimer.current) clearTimeout(bmTimer.current)
    setBmOpen(true)
    // 超时隐藏必须同时置 bmDismissed：新标签页靠 isBlank 常显，
    // 只关 bmOpen 的话取消固定后 hover 回来就再也藏不掉（真机反馈）。
    bmTimer.current = setTimeout(() => { setBmOpen(false); setBmDismissed(true) }, 2600)
  }, [])
  const keepBookmarks = useCallback(() => {
    if (bmTimer.current) clearTimeout(bmTimer.current)
    setBmOpen(true)
  }, [])
  const hideBookmarksNow = useCallback(() => {
    if (bmTimer.current) clearTimeout(bmTimer.current)
    setBmOpen(false)
    setBmDismissed(true)
  }, [])
  const [stage, setStage] = useState({ x: 246, y: 14, w: 800, h: 600 })
  const [searchOpen, setSearchOpen] = useState(false)
  const [bmDropdownOpen, setBmDropdownOpen] = useState(false)
  const [domOverlays, setDomOverlays] = useState<ReadonlySet<string>>(new Set())
  const [sidebarHover, setSidebarHover] = useState(false)
  const [pageLoading, setPageLoading] = useState(false)
  const [histOpen, setHistOpen] = useState(() => localStorage.getItem('hunflow-hist-open') !== '0')
  const [histFilter, setHistFilter] = useState('')
  // WebView 池：打开过的标签保留各自页面，切换只切显隐不重导航。
  // LRU 上限 3（v1.0.2 由 4 降：视频页内存大，池太深易渲染进程崩溃），超出回收。
  const poolRef = useRef(new Map<string, number>())
  const [pooledIds, setPooledIds] = useState<string[]>([])
  // 渲染崩溃看门狗：导航后 15 秒没收到 load finished/title，
  // 判定渲染进程崩溃/白屏，自动重载恢复（最多 2 次，第二次
  // 先销毁重建该标签 WebView），不整程序闪退；落启动日志。
  const loadWatchRef = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; attempts: number; url: string }>())
  const touchPool = useCallback((id: string) => {
    const pool = poolRef.current
    pool.set(id, Date.now())
    if (pool.size > 3) { // v1.0.2 池上限 4→3，视频页内存回收更积极
      const lru = [...pool.entries()].sort((a, b) => a[1] - b[1])[0]
      if (lru && lru[0] !== id) {
        pool.delete(lru[0])
        if (inTauri) invoke('close_tab_webview', { tabId: lru[0] }).catch(() => {})
      }
    }
    setPooledIds([...pool.keys()])
  }, [])
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const [account, setAccount] = useState<AccountState>(loadAccountCache)
  const accountRef = useRef(account)
  accountRef.current = account
  const fetchAccount = useCallback(async () => {
    if (!inTauri || accountRef.current.fetching) return
    setAccount((a) => ({ ...a, fetching: true }))
    try {
      // v0.2.3 根因：旧超时 12 秒比后端串行检测（ListAccounts 两条 +
      // myaccount + 重试）还短，代理慢时前端先超时放弃、保留旧的
      // 「未登录」缓存，真机已登录右上角却一直未登录。放宽到 35 秒，
      // 且失败不覆盖已登录缓存。
      const r = await invokeTimeout<{ google: AccountProfile; microsoft: AccountProfile }>('account_profiles', undefined, 35000)
      const prev = accountRef.current
      const keep = (oldP: AccountProfile | null, newP: AccountProfile) =>
        !newP.loggedIn && oldP?.loggedIn ? oldP : newP
      const next: AccountState = { google: keep(prev.google, r.google), microsoft: keep(prev.microsoft, r.microsoft), fetching: false }
      setAccount(next)
      saveAccountCache(next)
    } catch {
      setAccount((a) => ({ ...a, fetching: false }))
    }
  }, [])
  // 启动先出界面，账号检测延后后台跑，不阻塞首屏；没检测到登录时
  // 再补两次（代理晚启动、登录 cookie 刚写入时第二次常能通）
  useEffect(() => {
    const ts = [6000, 20000, 45000].map((ms) => setTimeout(() => {
      if (!accountRef.current.google?.loggedIn || !accountRef.current.microsoft?.loggedIn) fetchAccount()
    }, ms))
    return () => ts.forEach(clearTimeout)
  }, [fetchAccount])
  const [browserSync, setBrowserSync] = useState<BrowserSyncState>(emptyBrowserSync)
  const [cacheBytes, setCacheBytes] = useState<number | null>(null)
  const [cacheBanner, setCacheBanner] = useState(false)
  const fmtBytes = (n: number) => n >= 1024 ** 3
    ? `${(n / 1024 ** 3).toFixed(2)} GB`
    : n >= 1024 ** 2 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`
  const refreshCacheInfo = useCallback(async () => {
    if (!inTauri) {
      if (new URLSearchParams(location.search).has('seed-cache')) {
        setCacheBytes(1.24 * 1024 ** 3)
        setCacheBanner(true)
      }
      return
    }
    try {
      const r = await invoke<{ cacheBytes: number; overThreshold: boolean }>('cache_info')
      setCacheBytes(r.cacheBytes)
      if (r.overThreshold) setCacheBanner(true)
    } catch { /* ignore */ }
  }, [])
  // 缓存扫描最慢，延后 4 秒后台跑
  useEffect(() => { const t = setTimeout(refreshCacheInfo, 15000); return () => clearTimeout(t) }, [refreshCacheInfo])
  const clearCache = useCallback(async (reloadPage = false) => {
    if (!inTauri) {
      setCacheBytes(0)
      setCacheBanner(false)
      setNavError('已清理缓存，释放 1.24 GB（网页预览种子数据）。登录状态、书签、设置未动。')
      setTimeout(() => setNavError(null), 6000)
      return
    }
    try {
      const r = await invoke<{ freedBytes: number; remainingBytes: number; skipped: number }>('clear_cache')
      setCacheBytes(r.remainingBytes)
      setCacheBanner(false)
      setNavError(`已清理缓存，释放 ${fmtBytes(r.freedBytes)}${r.skipped ? `，${r.skipped} 个占用文件跳过` : ''}。登录状态、书签、设置未动。`)
      setTimeout(() => setNavError(null), 6000)
      if (reloadPage) { setPageLoading(true); invoke('content_history', { tabId: activeIdRef.current, action: 'reload', container: tabContainer(tabsRef.current.find((t) => t.id === activeIdRef.current) || blankTab()) }).catch(() => {}) }
    } catch (e) {
      setNavError(`清理缓存失败：${e}`)
      setTimeout(() => setNavError(null), 6000)
    }
  }, [])
  const syncKey = `${settings.syncHistory}|${settings.msSyncHistory}|${settings.syncTabs}|${settings.msSyncTabs}`
  const fetchBrowserSync = useCallback(async () => {
    if (!inTauri) {
      if (new URLSearchParams(location.search).has('seed-sync')) {
        setBrowserSync({
          loading: false, error: null, notes: ['网页预览种子数据，装到电脑上后读本机 Chrome / Edge 真实数据。'],
          history: [
            { source: 'chrome', title: 'Element Plus 组件库', url: 'https://element-plus.org/zh-CN/', lastVisitMs: Date.now() - 3600e3, visitCount: 12 },
            { source: 'edge', title: 'Vue 官方文档', url: 'https://cn.vuejs.org/', lastVisitMs: Date.now() - 7200e3, visitCount: 5 },
          ],
          tabs: [
            { source: 'chrome', title: 'Element Plus 按钮', url: 'https://element-plus.org/zh-CN/component/button.html' },
            { source: 'edge', title: 'Apache ECharts', url: 'https://echarts.apache.org/' },
          ],
        })
      }
      return
    }
    const [ch, eh, ct, et] = syncKey.split('|').map((v) => v === 'true')
    if (!ch && !eh && !ct && !et) {
      setBrowserSync(emptyBrowserSync)
      return
    }
    setBrowserSync((b) => ({ ...b, loading: true, error: null }))
    try {
      const r = await invokeTimeout<Omit<BrowserSyncState, 'loading' | 'error'>>('read_browser_sync', {
        chromeHistory: ch, edgeHistory: eh, chromeTabs: ct, edgeTabs: et,
      }, 10000)
      setBrowserSync({ ...r, loading: false, error: null })
    } catch (e) {
      setBrowserSync((b) => ({ ...b, loading: false, error: `同步读取失败：${e}` }))
    }
  }, [syncKey])
  // 浏览器同步延后 3 秒：图层先就绪，后台扫描不抢启动
  useEffect(() => { const t = setTimeout(fetchBrowserSync, 3000); return () => clearTimeout(t) }, [fetchBrowserSync])
  const rootRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const active = tabs.find((t) => t.id === activeId) || tabs[0]
  const isBlank = !active?.url

  const update = useCallback((patch: Partial<Settings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch }
      saveSettings(next)
      return next
    })
  }, [])

  useEffect(() => { localStorage.setItem('hunflow-tabs', JSON.stringify(tabs)) }, [tabs])

  useEffect(() => {
    if (!inTauri) {
      setBookmarks({
        chrome: [
          { name: '毕设', children: [{ name: '示例书签', url: 'https://example.com/' }] },
          { name: 'WEB', children: [
            { name: 'Element Plus 组件库', url: 'https://element-plus.org/zh-CN/' },
            { name: 'Vue 官方文档', url: 'https://cn.vuejs.org/' },
            { name: '前端框架', children: [{ name: 'Apache ECharts', url: 'https://echarts.apache.org/' }] },
          ] },
          { name: '云计算', children: [] },
          { name: '学习网站', children: [] },
          { name: 'AI', children: [] },
          { name: '论文查重', children: [] },
          { name: '网工', children: [] },
        ],
        edge: [
          { name: '01--系统工具', children: [] },
          { name: '02--软件资源', children: [] },
          { name: '03--桌面美化', children: [] },
          { name: '05--编程文档', children: [] },
          { name: '06--证书考证', children: [] },
          { name: '09--实用工具', children: [] },
        ],
        notes: ['网页预览环境是示例书签，装到电脑上后自动读取 Chrome / Edge 的真实收藏。'],
      })
      return
    }
    new Promise((r) => setTimeout(r, 1200)).then(() => invoke<Bookmarks>('read_bookmarks')).then(setBookmarks).catch((e) =>
      setBookmarks({ chrome: [], edge: [], notes: [`读取书签失败：${e}`] }))
  }, [])

  const navigate = useCallback((tabId: string, url: string, title?: string, container?: Container) => {
    // 空白标签首次导航时定容器（搜索/书签来源决定）；已有网址的标签
    // 容器固定不变，切换搜索引擎不串改已打开标签的登录容器
    const tab0 = tabsRef.current.find((t) => t.id === tabId)
    const cont: Container = tab0 && !tab0.url && container ? container : tab0 ? tabContainer(tab0) : container || 'google'
    // 高亮先行：先切标签再后台导航，不等页面加载
    setTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, url, title: title && title !== '新标签页' ? title : hostOf(url), container: cont } : t)))
    setActiveId(tabId)
    setSettingsOpen(false)
    setPageLoading(true)
    touchPool(tabId)
    if (inTauri) {
      const prevWatch = loadWatchRef.current.get(tabId)
      if (prevWatch) clearTimeout(prevWatch.timer)
      const attempts = prevWatch && prevWatch.url === url ? prevWatch.attempts : 0
      const timer = setTimeout(() => {
        loadWatchRef.current.delete(tabId)
        const tab = tabsRef.current.find((t) => t.id === tabId)
        if (!tab || tab.url !== url) return
        invoke('log_event', { msg: `渲染看门狗：标签 ${tabId} 打开 ${url} 15秒未完成加载（疑似渲染崩溃/白屏），第 ${attempts + 1} 次自动恢复` }).catch(() => {})
        if (attempts >= 2) {
          setPageLoading(false)
          setNavError('这个页面多次加载失败（渲染进程可能已崩溃），已停止自动重试。点刷新可再试，详情见设置→关于启动日志。')
          setTimeout(() => setNavError(null), 8000)
          return
        }
        loadWatchRef.current.set(tabId, { timer: 0 as unknown as ReturnType<typeof setTimeout>, attempts: attempts + 1, url })
        if (attempts === 1) {
          // 第二次：销毁该标签 WebView 重建，绕开已崩溃的渲染进程
          poolRef.current.delete(tabId)
          invoke('close_tab_webview', { tabId }).catch(() => {})
          setTimeout(() => navigate(tabId, url, tab.title), 400)
        } else {
          navigate(tabId, url, tab.title)
        }
        setNavError('页面加载异常，已自动重新加载恢复。')
        setTimeout(() => setNavError(null), 5000)
      }, 15000)
      loadWatchRef.current.set(tabId, { timer, attempts, url })
    }
    if (inTauri) invoke<string>('content_navigate', { tabId, url, container: cont }).then((label) => {
      setNavError(null)
      // v0.2.2：池视图刚创建时停在默认矩形 (246,14,800,600)，布局
      // effect 可能赶在创建完成前发过 bounds 并失败。导航返回后按当前
      // 主面板矩形 force 贴合一次，网页必须占满主面板空白处。
      const el = stageRef.current
      if (el && label) {
        const fit = (attempt: number) => {
          const r = el.getBoundingClientRect()
          invoke('webview_set_bounds', {
            label, x: Math.round(r.x) + 1, y: Math.round(r.y) + 1,
            width: Math.round(r.width) - 2, height: Math.round(r.height) - 1,
            visible: true, force: true,
          }).catch(() => { if (attempt < 4) setTimeout(() => fit(attempt + 1), 250) })
        }
        fit(0)
      }
    }).catch((e) => {
      setPageLoading(false)
      setNavError(`程序内打开失败：${e}。已停留在程序内，不会跳转外部浏览器。`)
      setTimeout(() => setNavError(null), 6000)
    })
  }, [touchPool])

  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const activeIdRef = useRef(activeId)
  activeIdRef.current = activeId
  const lastOpenRef = useRef<{ url: string; at: number }>({ url: '', at: 0 })
  const normUrl = (url: string) => url.trim().replace(/\/$/, '')
  // 同网址已打开则切换过去，不重复开（书签/搜索/页面新窗口都适用）。
  // 返回 true 表示已处理。连点/重复事件在 1 秒内同网址直接吞掉。
  const openExisting = useCallback((url: string, container?: Container): boolean => {
    const cont: Container = container || containerOfEngine(settingsRef.current.engine)
    const key = `${cont}|${normUrl(url)}`
    const now = Date.now()
    if (lastOpenRef.current.url === key && now - lastOpenRef.current.at < 1000) return true
    // 同网址只在同容器内合并；另一容器的同站标签是独立登录，不合并
    const existing = tabsRef.current.find((t) => t.url && normUrl(t.url) === normUrl(url) && tabContainer(t) === cont)
    if (existing) {
      lastOpenRef.current = { url: key, at: now }
      setActiveId(existing.id)
      setSettingsOpen(false)
      if (poolRef.current.has(existing.id)) {
        touchPool(existing.id)
        setPageLoading(false)
      } else if (existing.url) {
        navigate(existing.id, existing.url, existing.title)
      }
      return true
    }
    lastOpenRef.current = { url: key, at: now }
    return false
  }, [navigate, touchPool])

  const openInNewTab = useCallback((url: string, title?: string, container?: Container) => {
    const cont: Container = container || containerOfEngine(settingsRef.current.engine)
    if (openExisting(url, cont)) return
    const t = blankTab(cont)
    setTabs((ts) => [...ts, t])
    setTimeout(() => navigate(t.id, url, title, cont), 0)
  }, [navigate, openExisting])

  // 点书签/搜索：同网址已开只切换；当前空白标签复用；否则新开一个
  const openSmart = useCallback((url: string, title?: string, container?: Container) => {
    const cont: Container = container || containerOfEngine(settingsRef.current.engine)
    if (openExisting(url, cont)) return
    const cur = tabsRef.current.find((t) => t.id === activeIdRef.current)
    if (cur && !cur.url) navigate(cur.id, url, title, cont)
    else {
      const t = blankTab(cont)
      setTabs((ts) => [...ts, t])
      setTimeout(() => navigate(t.id, url, title, cont), 0)
    }
  }, [navigate, openExisting])

  // 登录页只开一个标签：已有同页标签就切换过去，不重复开。
  const uniqueKey = (url: string) => {
    try {
      const u = new URL(url)
      const track = u.searchParams.get('track_id')
      return u.hostname + u.pathname.replace(/\/$/, '') + (track ? `?track_id=${track}` : '')
    } catch { return url }
  }
  const openUnique = useCallback((url: string, title?: string, container?: Container) => {
    // 登录页按归属定容器：Google 登录进 Google 容器，Microsoft 进 Edge 容器
    const cont: Container = container ||
      (/microsoftonline\.com|account\.microsoft\.com|login\.live\.com/.test(url) ? 'microsoft' : 'google')
    const key = uniqueKey(url)
    const existing = tabsRef.current.find((t) => t.url && uniqueKey(t.url) === key && tabContainer(t) === cont)
    if (existing) {
      setActiveId(existing.id)
      setSettingsOpen(false)
      if (existing.url !== url) navigate(existing.id, url, title, cont)
      else if (poolRef.current.has(existing.id)) { touchPool(existing.id); setPageLoading(false) }
      else navigate(existing.id, url, title, cont)
      return
    }
    const cur = tabsRef.current.find((t) => t.id === activeIdRef.current)
    if (cur && !cur.url) navigate(cur.id, url, title, cont)
    else openInNewTab(url, title, cont)
  }, [navigate, openInNewTab, touchPool])

  const switchTab = useCallback((t: Tab) => {
    // 切换即时响应：高亮先行；池里有页面只切显隐，不重新加载
    setActiveId(t.id)
    setSettingsOpen(false)
    if (!t.url) { setPageLoading(false); return }
    if (poolRef.current.has(t.id)) {
      touchPool(t.id)
      setPageLoading(false)
    } else {
      navigate(t.id, t.url, t.title)
    }
  }, [navigate, touchPool])

  const closeTab = (id: string) => {
    // 点 × 立即关闭；关的是当前标签则切到相邻标签（优先右边，没有选左边）
    const ts = tabsRef.current
    const idx = ts.findIndex((t) => t.id === id)
    if (idx < 0) return
    const next = ts.filter((t) => t.id !== id)
    if (!next.length) {
      const t = blankTab()
      setTabs([t])
      setActiveId(t.id)
      return
    }
    setTabs(next)
    if (poolRef.current.delete(id)) {
      setPooledIds([...poolRef.current.keys()])
      if (inTauri) invoke('close_tab_webview', { tabId: id }).catch(() => {})
    }
    if (id === activeIdRef.current) {
      const neighbor = next[Math.min(idx, next.length - 1)]
      switchTab(neighbor)
    }
  }

  const winAction = useCallback(async (action: 'min' | 'max' | 'close') => {
    if (!inTauri) return
    const { getCurrentWindow } = await import('@tauri-apps/api/window')
    const w = getCurrentWindow()
    if (action === 'min') w.minimize()
    else if (action === 'max') w.toggleMaximize()
    else w.close()
  }, [])

  // 搜索建议展开时藏起书签行，避免顶部区域叠太高；固定时强制常显
  const bookmarkVisible = !settingsOpen &&
    (settings.bookmarkPinned ||
      (settings.bookmarkRows !== 'hidden' &&
        (settings.bookmarkMode === 'always' ||
          (settings.bookmarkMode === 'auto' && !bmDismissed && (bmOpen || isBlank)))))

  const topState: TopState = useMemo(() => ({
    settings,
    bookmarks,
    activeUrl: active?.url || '',
    recent: tabs,
    notif,
    account,
    // 历史只留最近 80 条给搜索建议，减小渲染开销
    browserSync: { ...browserSync, history: browserSync.history.slice(0, 80) },
    pageLoading,
  }), [settings, bookmarks, active?.url, tabs, notif, account, browserSync, pageLoading])

  // 内容 WebView 布局：只同步内容层（双容器回退 + 标签池），
  // 精确贴合主面板 stage 矩形（书签栏下方开始，顶部不重叠工具栏）。
  // Chrome 式浮层：建议/下拉在 overlay 子 WebView 浮在网页之上，
  // 网页不移动不收缩不隐藏；只有 overlay 失败回退 DOM 浮层时
  // 才临时隐藏网页层（矩形仍不变）。
  // 边界变化才调用 Rust，静止零调用。
  const overlayOpen = domOverlays.size > 0
  const lastLayout = useRef('')
  const lastBoundsAt = useRef(0)
  const boundsTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (!inTauri) return
    const rects: Record<string, { x: number; y: number; width: number; height: number; visible: boolean }> = {
      // 双容器共用回退视图各一个，活动标签在池里时都隐藏
      content: {
        x: stage.x + 1, y: stage.y + 1, width: stage.w - 2, height: stage.h - 1,
        visible: !settingsOpen && !overlayOpen && !!active?.url && tabContainer(active) === 'google' && !pooledIds.includes(active.id),
      },
      'content-edge': {
        x: stage.x + 1, y: stage.y + 1, width: stage.w - 2, height: stage.h - 1,
        visible: !settingsOpen && !overlayOpen && !!active?.url && tabContainer(active) === 'microsoft' && !pooledIds.includes(active.id),
      },
      // 池里每个标签一个 WebView（label 带容器前缀），只显示活动的
      ...Object.fromEntries(pooledIds.flatMap((id) => {
        const t = tabsRef.current.find((x) => x.id === id)
        if (!t) return []
        return [[tabWebviewLabel(t), {
          x: stage.x + 1, y: stage.y + 1, width: stage.w - 2, height: stage.h - 1,
          visible: !settingsOpen && !overlayOpen && active?.id === id,
        }]]
      })),
    }
    const json = JSON.stringify(rects)
    if (json === lastLayout.current) return
    // bounds 节流：侧栏/书签行动画时 stage 每帧变化，合并到最多
    // 每 50ms 一批，尾随保证最终矩形一定应用。
    const nowMs = performance.now()
    if (nowMs - lastBoundsAt.current < 50) {
      if (boundsTimer.current) clearTimeout(boundsTimer.current)
      boundsTimer.current = setTimeout(() => setLayoutTick((t) => t + 1), 55)
      return
    }
    lastBoundsAt.current = nowMs
    const prev = lastLayout.current ? JSON.parse(lastLayout.current) : {}
    lastLayout.current = json
    for (const [label, r] of Object.entries(rects)) {
      if (JSON.stringify(prev[label]) === JSON.stringify(r)) continue
      const apply = (attempt: number) => {
        invoke('webview_set_bounds', { label, ...r, force: attempt > 0 }).catch(() => {
          // 池视图创建是异步的，赶在创建前发的 bounds 会失败；
          // 短间隔 force 重试到贴合为止（矩形已变化则放弃旧矩形）。
          const cur = lastLayout.current ? JSON.parse(lastLayout.current) : {}
          if (attempt < 4 && JSON.stringify(cur[label]) === JSON.stringify(r)) {
            setTimeout(() => apply(attempt + 1), 250)
          }
        })
      }
      apply(0)
    }
  }, [stage, settingsOpen, overlayOpen, active?.url, active?.id, pooledIds, layoutTick])

  // 启动即出界面：顶部栏 DOM 直出，无图层就绪等待、无红横幅
  useEffect(() => { logBoot('主界面挂载，顶部栏 DOM 直出，无图层等待') }, [logBoot])

  // 舞台尺寸跟踪
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const measure = () => {
      const r = el.getBoundingClientRect()
      setStage((prev) => {
        const next = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
        return JSON.stringify(prev) === JSON.stringify(next) ? prev : next
      })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    window.addEventListener('resize', measure)
    return () => { ro.disconnect(); window.removeEventListener('resize', measure) }
  }, [settingsOpen])

  // 内容 WebView 事件
  useEffect(() => {
    if (!inTauri) return
    // 监听注册是异步的：effect 频繁重跑时，旧 cleanup 可能在 listen()
    // 返回前执行，uns 还是空的，监听器泄漏叠加——点一次触发多次、
    // 开出好几个相同标签（真机点一个网站出现 5 次的根因）。
    // cancelled 标记：注册完成时若已 cleanup，立即注销。
    let cancelled = false
    const uns: (() => void)[] = []
    const reg = (u: () => void) => { if (cancelled) u(); else uns.push(u) }
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      reg(await listen<{ url: string; label?: string }>('content-url', (e) => {
        const tid = tabIdFromLabel(e.payload.label) || activeIdRef.current
        setTabs((ts) => ts.map((t) => (t.id === tid
          ? { ...t, url: e.payload.url, title: !t.title || t.title === '新标签页' ? hostOf(e.payload.url) : t.title }
          : t)))
        if (/google\.com|microsoftonline\.com|microsoft\.com|live\.com/.test(e.payload.url)) {
          // 登录后自动获取头像和名字，右上角不再显示未登录
          setTimeout(() => fetchAccount(), 1500)
        }
      }))
      reg(await listen<{ event: string; url: string; label?: string }>('content-load', (e) => {
        const tid = tabIdFromLabel(e.payload.label) || activeIdRef.current
        if (e.payload.event === 'finished') {
          const w = loadWatchRef.current.get(tid)
          if (w) { clearTimeout(w.timer); loadWatchRef.current.delete(tid) }
          if (tid === activeIdRef.current) setPageLoading(false)
        }
      }))
      reg(await listen<{ title: string; label?: string }>('content-title', (e) => {
        const tid = tabIdFromLabel(e.payload.label) || activeIdRef.current
        const w = loadWatchRef.current.get(tid)
        if (w) { clearTimeout(w.timer); loadWatchRef.current.delete(tid) }
        if (tid === activeIdRef.current) setPageLoading(false)
        setTabs((ts) => ts.map((t) => (t.id === tid ? { ...t, title: e.payload.title } : t)))
      }))
      reg(await listen<{ url: string; title?: string; container?: Container }>('open-url', (e) => {
        // 页面内新窗口继承来源标签容器，不串容器；登录类弹窗只开一个
        const cont = e.payload.container
        if (/accounts\.google\.com|login\.microsoftonline\.com/.test(e.payload.url)) {
          openUnique(e.payload.url, e.payload.title, cont)
        } else openInNewTab(e.payload.url, e.payload.title, cont)
      }))
      reg(await listen<{ label: string; kind: number; name: string }>('webview-crashed', (e) => {
        // ProcessFailed 原生事件：Rust 已按进程类型自动恢复，这里只提示
        setNotif({ title: '页面进程异常，已自动恢复', body: `${e.payload.name}（${e.payload.label}）。详情已写入设置→关于启动日志。` })
        setTimeout(() => setNotif(null), 8000)
      }))
    })()
    return () => { cancelled = true; uns.forEach((u) => u()) }
  }, []) // 只注册一次：反复重注册的空窗会丢标题事件（标签停在新标签页）

  // 主界面链接 / window.open 一律程序内新标签，绝不跳外部浏览器
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest?.('a[href]') as HTMLAnchorElement | null
      if (!a) return
      const href = a.getAttribute('href') || ''
      if (/^https?:\/\//i.test(href)) { e.preventDefault(); openInNewTab(href, hostOf(href)) }
      else if (href && !href.startsWith('#')) e.preventDefault()
    }
    const origOpen = window.open
    window.open = ((url?: string | URL) => {
      const u = String(url || '')
      if (/^https?:\/\//i.test(u)) openInNewTab(u, hostOf(u))
      return null
    }) as typeof window.open
    document.addEventListener('click', onClick, true)
    return () => { document.removeEventListener('click', onClick, true); window.open = origOpen }
  }, [openInNewTab])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setBmOpen(false); setNotif(null) }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'b') { e.preventDefault(); setBmOpen((v) => !v) }
      if (e.ctrlKey && e.key.toLowerCase() === 't') {
        e.preventDefault()
        const t = blankTab(containerOfEngine(settingsRef.current.engine))
        setTabs((ts) => [...ts, t]); setActiveId(t.id); setSettingsOpen(false)
      }
      if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault()
        const i = tabs.findIndex((t) => t.id === activeId)
        switchTab(tabs[(i + 1) % tabs.length])
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const dragWindow = async (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, .tab-row, input, [data-no-drag]')) return
    if (inTauri) {
      const { getCurrentWindow } = await import('@tauri-apps/api/window')
      getCurrentWindow().startDragging().catch(() => {})
    }
  }
  const cb: TopCallbacks = {
    openSmart,
    updateSettings: update,
    togglePin: (pinned: boolean) => {
      update({ bookmarkPinned: pinned })
      logBoot(`书签固定按钮：pinned=${pinned}`)
      if (pinned) { setBmDismissed(false); keepBookmarks() }
      else { setBmDismissed(true); hideBookmarksNow() }
    },
    openSettings: (page) => { setSettingsPage(page); setSettingsOpen(true) },
    showBookmarks: () => { if (settings.bookmarkMode === 'auto' && !settings.bookmarkPinned) { setBmDismissed(false); showBookmarksTemp() } },
    keepBookmarks,
    hideBookmarks: (immediate?: boolean) => {
      if (settings.bookmarkMode !== 'auto' || settings.bookmarkPinned) return
      if (immediate) { hideBookmarksNow(); return }
      // 移开顶部/书签行延迟 500ms 隐藏：给鼠标从顶部滑进书签行
      // 留出时间（进书签行 keepBookmarks 清掉计时），可反复多次。
      if (bmTimer.current) clearTimeout(bmTimer.current)
      bmTimer.current = setTimeout(() => { setBmOpen(false); setBmDismissed(true) }, 500)
    },
    history: (action) => {
      setPageLoading(action !== 'stop')
      if (inTauri) invoke('content_history', { tabId: activeIdRef.current, action, container: active ? tabContainer(active) : 'google' }).catch(() => setPageLoading(false))
    },
    clearCacheReload: () => { clearCache(true) },
    winAction,
    dragWindow,
    closeNotif: () => setNotif(null),
    onSearchOpen: setSearchOpen,
    setDomOverlay: (kind: string, open: boolean) => {
      setDomOverlays((prev) => {
        if (prev.has(kind) === open) return prev
        const next = new Set(prev)
        if (open) next.add(kind); else next.delete(kind)
        return next
      })
    },
    onDropdownOpen: (open: boolean) => {
      setBmDropdownOpen(open)
      // 下拉关闭时鼠标多半已在行外、不会再触发 mouseLeave，
      // 重新计时确保书签行最终隐藏（再 hover 进来会清掉计时）。
      if (!open && settings.bookmarkMode === 'auto' && !settings.bookmarkPinned) showBookmarksTemp()
    },
  }

  const animClass = !settings.macAnim ? 'no-anim' : settings.reduceMotion ? 'reduce-motion' : ''
  const rootStyle = {} as React.CSSProperties
  const sidebarExpanded = settings.sidebarMode !== 'collapsed' || sidebarHover

  const newTab = () => {
    const t = blankTab(containerOfEngine(settings.engine))
    setTabs((ts) => [...ts, t]); setActiveId(t.id); setSettingsOpen(false)
  }

  const tabRow = (t: Tab) => (
    <div
      key={t.id}
      title={`${t.title}（${tabContainer(t) === 'microsoft' ? 'Edge' : 'Google'} 模式）`}
      onClick={() => switchTab(t)}
      className={`tab-row group flex min-h-[42px] items-center gap-2.5 rounded-lg py-1 pr-1 pl-2.5 text-[13.5px] ${t.id === activeId && !settingsOpen ? 'active font-semibold' : ''}`}
      style={t.id === activeId && !settingsOpen
        ? { background: 'var(--selected)', color: 'var(--text)' }
        : { color: 'var(--text-2)' }}
      onMouseEnter={(e) => { if (!(t.id === activeId && !settingsOpen)) e.currentTarget.style.background = 'var(--hover)' }}
      onMouseLeave={(e) => { e.currentTarget.style.background = t.id === activeId && !settingsOpen ? 'var(--selected)' : 'transparent' }}
    >
      <span className="flex size-[22px] shrink-0 items-center justify-center rounded-md border"
        style={{ background: 'var(--panel-solid)', borderColor: 'var(--border)' }}>
        {t.url ? <Favicon url={t.url} size={16} /> : <span className="text-[11px] font-bold">＋</span>}
      </span>
      {sidebarExpanded && <span className="min-w-0 flex-1 truncate">{t.title}</span>}
      <span title={tabContainer(t) === 'microsoft' ? 'Microsoft / Edge 模式（独立登录容器）' : 'Google 模式（独立登录容器）'}
        className="flex size-[18px] shrink-0 items-center justify-center rounded-full border"
        style={{ background: '#fff', borderColor: 'var(--border)' }}>
        <ContainerLogo container={tabContainer(t)} size={12} />
      </span>
      {sidebarExpanded && (
        <span className="tab-actions flex shrink-0 items-center">
          <button title={t.pinned ? '取消固定' : '固定'} className="btn"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); setTabs((ts) => ts.map((x) => (x.id === t.id ? { ...x, pinned: !x.pinned } : x))) }}>📌</button>
          {/* 关闭 × 永远可见、32×32 点击区，固定标签也可关。
              旧版 × 只在悬停时显形且固定标签没有 ×，真机表现为点关闭没响应。 */}
          <button title="关闭标签" aria-label="关闭标签" className="btn tab-close"
            style={{ position: 'relative', zIndex: 2, fontSize: 17 }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); e.preventDefault(); closeTab(t.id) }}>×</button>
        </span>
      )}
    </div>
  )

  return (
    <div ref={rootRef} data-theme={settings.theme}
      className={`shell-bg relative flex h-full flex-col overflow-hidden ${animClass}`} style={rootStyle}>
      {/* 顶部工具栏：主界面 DOM 直出，启动即响应，无图层等待 */}
      <TopBar state={topState} cb={cb} />
      {cacheBanner && (
        <div className="anim-fade mx-2 mb-2 flex shrink-0 items-center gap-3 rounded-xl px-5 py-3 text-sm shadow"
          style={{ background: 'var(--text)', color: 'var(--panel-solid)' }}>
          <span className="min-w-0 flex-1">网页缓存已达 {cacheBytes !== null ? fmtBytes(cacheBytes) : ''}，超过 1 GB，清理可避免卡顿崩溃。只清缓存，不清登录状态。</span>
          <button className="shrink-0 rounded-lg px-3 py-1.5 font-semibold"
            style={{ background: 'var(--panel-solid)', color: 'var(--text)' }}
            onClick={() => { setCacheBanner(false); setSettingsPage('隐私'); setSettingsOpen(true) }}>去清理</button>
          <button className="shrink-0" onClick={() => setCacheBanner(false)}>知道了</button>
        </div>
      )}
      {navError && (
        <div className="anim-fade mx-2 mb-2 shrink-0 rounded-xl px-5 py-3 text-sm shadow"
          style={{ background: 'var(--text)', color: 'var(--panel-solid)' }}>
          {navError}
        </div>
      )}

      <div className="flex min-h-0 flex-1 gap-2 px-2">
        {/* 左侧标签岛：可隐藏（细轨）/ 展开 / 锁定常驻 */}
        <aside
          className="island island-top flex shrink-0 flex-col p-2 transition-[width] duration-200"
          style={{ width: sidebarExpanded ? 238 : 60 }}
          onMouseEnter={() => { if (settings.sidebarMode === 'collapsed') setSidebarHover(true) }}
          onMouseLeave={() => setSidebarHover(false)}
        >
          <div className={`flex items-center pb-2 ${sidebarExpanded ? 'justify-between pl-2' : 'flex-col gap-1'}`}>
            {sidebarExpanded && <span className="text-[13px] font-semibold">标签页</span>}
            <span className={`flex ${sidebarExpanded ? 'items-center' : 'flex-col items-center gap-1'}`}>
              <button
                title={settings.sidebarMode === 'locked' ? '标签栏已锁定，点击解锁' : '锁定标签栏（常驻展开）'}
                className={`btn ${settings.sidebarMode === 'locked' ? 'on' : ''}`}
                onClick={() => update({ sidebarMode: settings.sidebarMode === 'locked' ? 'expanded' : 'locked' })}
              >{settings.sidebarMode === 'locked' ? '🔒' : '🔓'}</button>
              {sidebarExpanded ? (
                <button title="隐藏标签栏（收成细轨，悬停临时展开）" className="btn"
                  onClick={() => { update({ sidebarMode: 'collapsed' }); setSidebarHover(false) }}>«</button>
              ) : (
                <button title="展开标签栏" className="btn"
                  onClick={() => update({ sidebarMode: 'expanded' })}>»</button>
              )}
              <button title="新建标签页（Ctrl+T）" className="btn" onClick={newTab}>＋</button>
            </span>
          </div>
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
            {tabs.filter((t) => t.pinned).map(tabRow)}
            {tabs.some((t) => t.pinned) && tabs.some((t) => !t.pinned) && <div className="h-2" />}
            {tabs.filter((t) => !t.pinned).map(tabRow)}
          </div>
          {sidebarExpanded && (settings.syncHistory || settings.msSyncHistory) && (() => {
            const seen = new Set<string>()
            const q = histFilter.trim().toLowerCase()
            const hist = browserSync.history.filter((h) => {
              if (h.source === 'chrome' && !settings.syncHistory) return false
              if (h.source === 'edge' && !settings.msSyncHistory) return false
              const k = normUrl(h.url)
              if (seen.has(k)) return false
              seen.add(k)
              return !q || h.title.toLowerCase().includes(q) || h.url.toLowerCase().includes(q)
            }).slice(0, 60)
            const fmtTime = (ms: number) => {
              if (!ms) return ''
              const d = new Date(ms)
              const today = new Date()
              const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
              return d.toDateString() === today.toDateString()
                ? hm
                : `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`
            }
            return (
            <div className="mt-2 shrink-0 border-t pt-1" style={{ borderColor: 'var(--border)' }}>
              <button
                title={histOpen ? '折叠历史记录' : '展开历史记录'}
                className="flex h-8 w-full items-center gap-1.5 rounded-lg px-2 text-left"
                onClick={() => {
                  setHistOpen((v) => {
                    localStorage.setItem('hunflow-hist-open', v ? '0' : '1')
                    return !v
                  })
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--hover)' }}
                onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}>
                <span className="text-[11px]" style={{ color: 'var(--muted)' }}>{histOpen ? '⌄' : '›'}</span>
                <span className="text-[12px] font-semibold" style={{ color: 'var(--text-2)' }}>
                  历史记录{browserSync.loading ? ' · 读取中…' : ` · ${hist.length}`}
                </span>
              </button>
              {histOpen && (
                <>
                  <input
                    value={histFilter}
                    onChange={(e) => setHistFilter(e.target.value)}
                    placeholder="过滤历史记录"
                    className="mx-2 mb-1 h-7 w-[calc(100%-16px)] rounded-md border px-2 text-[12px] outline-none"
                    style={{ borderColor: 'var(--border)', background: 'var(--panel-solid)', color: 'var(--text)' }}
                  />
                  <div className="scroll-thin max-h-[200px] overflow-y-auto">
                    {hist.length === 0 && (
                      <p className="px-2 py-1 text-[11.5px] leading-relaxed" style={{ color: 'var(--muted)' }}>
                        {browserSync.error || '还没读到历史记录，打开 Chrome / Edge 浏览后点设置里重新同步。'}
                      </p>
                    )}
                    {hist.map((h, i) => (
                      <div key={i} title={`${h.title}\n${h.url}`} onClick={() => openSmart(h.url, h.title, h.source === 'edge' ? 'microsoft' : 'google')}
                        className="flex min-h-[34px] cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-[12.5px]"
                        style={{ color: 'var(--text-2)' }}
                        onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--hover)' }}
                        onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}>
                        <Favicon url={h.url} size={15} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{h.title}</span>
                          <small className="mono block truncate text-[10.5px]" style={{ color: 'var(--muted)' }}>
                            {hostOf(h.url)}{h.lastVisitMs ? ` · ${fmtTime(h.lastVisitMs)}` : ''}
                          </small>
                        </span>
                        <span className="flex size-[18px] shrink-0 items-center justify-center rounded-full border"
                          title={h.source === 'chrome' ? 'Google Chrome 历史' : 'Microsoft Edge 历史'}
                          style={{ background: '#fff', borderColor: 'var(--border)' }}>
                          <ContainerLogo container={h.source === 'chrome' ? 'google' : 'microsoft'} size={12} />
                        </span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </div>
            )
          })()}
          {sidebarExpanded ? (
            <>
              <button onClick={newTab}
                className="mt-2 flex h-9 shrink-0 items-center justify-center gap-2 rounded-lg border border-dashed text-[13px]"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--muted)', background: 'var(--panel-solid)' }}
              >＋ 新标签页</button>
              <button onClick={() => setSettingsOpen((v) => !v)}
                className="mt-2 flex h-9 shrink-0 items-center justify-center gap-2 rounded-lg text-[13px]"
                style={settingsOpen
                  ? { background: 'var(--selected)', color: 'var(--text)', fontWeight: 600 }
                  : { color: 'var(--text-2)' }}
              >⚙ 设置</button>
            </>
          ) : (
            <div className="mt-2 flex shrink-0 flex-col items-center gap-1">
              <button title="新标签页" className="btn" onClick={newTab}>＋</button>
              <button title="设置" className={`btn ${settingsOpen ? 'on' : ''}`}
                onClick={() => setSettingsOpen((v) => !v)}>⚙</button>
            </div>
          )}
        </aside>

        {/* 主面板岛：白色网页占满到底部，无底部状态栏 */}
        <main className="relative flex min-w-0 flex-1 flex-col">
          {bookmarkVisible && <BookmarkRow state={topState} cb={cb} />}
          <div ref={stageRef} data-testid="stage" className="relative min-h-0 w-full flex-1 overflow-hidden border"
            style={{ borderRadius: bookmarkVisible ? '0' : '18px 18px 0 0', background: 'var(--panel-solid)', borderColor: 'var(--border)' }}>
            {settingsOpen ? (
              <SettingsPage
                settings={settings} update={update} page={settingsPage} setPage={setSettingsPage}
                bookmarks={bookmarks}
                account={account}
                refreshAccount={fetchAccount}
                browserSync={browserSync}
                refreshBrowserSync={fetchBrowserSync}
                cacheBytes={cacheBytes}
                fmtBytes={fmtBytes}
                clearCache={() => clearCache(false)}
                refreshCacheInfo={refreshCacheInfo}
                openUrl={(url, title) => openUnique(url, title)}
                previewNotif={() => {
                  setSettingsOpen(false)
                  setNotif({ title: '通知样式预览', body: '这是一条预览通知。真实邮件检测尚未接通，待真机验证。' })
                  setTimeout(() => setNotif(null), settings.notifDuration * 1000)
                }}
              />
            ) : isBlank ? (
              <div className="anim-fade flex h-full flex-col items-center justify-center px-8 text-center">
                <div className="flex size-14 items-center justify-center rounded-full text-2xl"
                  style={{ background: 'var(--text)', color: 'var(--panel-solid)' }}>＋</div>
                <h1 className="mt-6 text-[26px] font-semibold">新标签页</h1>
                <p className="mt-2.5 text-[15px]" style={{ color: 'var(--muted)' }}>在上面搜索，或从书签里选。网站直接在程序里打开，不跳转 Chrome / Edge。</p>
              </div>
            ) : !inTauri ? (
              <div className="flex h-full flex-col items-center justify-center px-8 text-center">
                <p className="mono text-sm" style={{ color: 'var(--text-2)' }}>{active.url}</p>
                <p className="mt-2 text-sm" style={{ color: 'var(--muted)' }}>网页预览环境无法内嵌打开，装到电脑上后在这里直接显示网站。</p>
              </div>
            ) : null}

          </div>
        </main>
      </div>

    </div>
  )
}

function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex w-fit flex-wrap gap-[2px] rounded-lg p-[2px]" style={{ background: 'var(--bg)' }}>
      {options.map(([k, label]) => (
        <button key={k} onClick={() => onChange(k)}
          className="flex h-8 items-center justify-center rounded-md px-4 text-sm"
          style={value === k
            ? { background: 'var(--panel-solid)', color: 'var(--text)', fontWeight: 600, boxShadow: '0 1px 3px rgba(20,26,38,.14)' }
            : { color: 'var(--muted)' }}>{label}</button>
      ))}
    </div>
  )
}
function Switch({ on, onChange, disabled }: { on: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <button disabled={disabled} title={disabled ? '尚未接通，不能开启' : undefined}
      onClick={() => { if (!disabled) onChange(!on) }}
      className="relative h-[24px] w-[42px] shrink-0 rounded-full transition-colors"
      style={{ background: disabled ? 'var(--border)' : on ? 'var(--accent)' : 'var(--border-strong)', opacity: disabled ? 0.55 : 1, cursor: disabled ? 'not-allowed' : 'pointer' }}>
      <span className="absolute top-[3px] size-[18px] rounded-full bg-white shadow transition-all" style={{ left: on ? 21 : 3 }} />
    </button>
  )
}
function Row({ title, desc, children }: { title: string; desc?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-6 border-b py-4 last:border-0" style={{ borderColor: 'var(--border)' }}>
      <div className="min-w-0 flex-1">
        <div className="text-[15px]">{title}</div>
        {desc && <div className="mt-0.5 text-[13px] leading-relaxed" style={{ color: 'var(--muted)' }}>{desc}</div>}
      </div>
      {children}
    </div>
  )
}
function Card({ title, desc, children }: { title: string; desc?: string; children: React.ReactNode }) {
  return (
    <section className="island mb-4 px-6 py-4">
      <h3 className="text-[17px] font-semibold">{title}</h3>
      {desc && <p className="mt-1.5 text-sm leading-relaxed" style={{ color: 'var(--muted)' }}>{desc}</p>}
      <div className="mt-2">{children}</div>
    </section>
  )
}

function SettingsPage(props: {
  settings: Settings
  update: (p: Partial<Settings>) => void
  page: string
  setPage: (p: string) => void
  bookmarks: Bookmarks | null
  account: AccountState
  refreshAccount: () => void
  browserSync: BrowserSyncState
  refreshBrowserSync: () => void
  cacheBytes: number | null
  fmtBytes: (n: number) => string
  clearCache: () => void
  refreshCacheInfo: () => void
  openUrl: (url: string, title: string) => void
  previewNotif: () => void
}) {
  const { settings: s, update, page, setPage } = props
  const [confirmClear, setConfirmClear] = useState(false)
  const [autostartMsg, setAutostartMsg] = useState('')
  const [autostartBusy, setAutostartBusy] = useState(false)
  // 开机自启动以 Windows 注册表 Run 项为准：打开设置先读注册表同步开关，
  // 不拿本地设置冒充（用户在任务管理器禁用/手动改过注册表也能对上）
  useEffect(() => {
    if (!inTauri || page !== '通用') return
    let cancelled = false
    invoke<{ enabled: boolean; minimized: boolean; command: string | null }>('autostart_status')
      .then((st) => {
        if (cancelled) return
        update({ autostart: st.enabled, autostartMinimized: st.minimized })
        setAutostartMsg(st.enabled && st.command ? `已写入注册表：${st.command}` : '')
      })
      .catch((e) => { if (!cancelled) setAutostartMsg(`读取开机自启动状态失败：${e}`) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page])
  const setAutostart = async (enabled: boolean, minimized: boolean) => {
    if (!inTauri) { update({ autostart: enabled, autostartMinimized: minimized }); return }
    setAutostartBusy(true)
    try {
      const st = await invoke<{ enabled: boolean; minimized: boolean; command: string | null }>(
        'set_autostart', { enabled, minimized })
      update({ autostart: st.enabled, autostartMinimized: st.minimized })
      setAutostartMsg(st.enabled
        ? `已开启，登录 Windows 后自动启动${st.minimized ? '（最小化）' : ''}。注册表：${st.command || ''}`
        : '已关闭，注册表自启动项已删除。')
    } catch (e) {
      setAutostartMsg(`设置开机自启动失败：${e}`)
    } finally { setAutostartBusy(false) }
  }
  const [compatMsg, setCompatMsg] = useState('')
  // 兼容模式以 Rust 文件为准（WebView 创建前读取），打开设置回读同步
  useEffect(() => {
    if (!inTauri || page !== '通用') return
    let cancelled = false
    invoke<boolean>('compat_mode_status')
      .then((on) => { if (!cancelled) update({ compatMode: on }) })
      .catch(() => {})
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page])
  const setCompatMode = async (enabled: boolean) => {
    update({ compatMode: enabled })
    if (!inTauri) return
    try {
      const on = await invoke<boolean>('set_compat_mode', { enabled })
      update({ compatMode: on })
      setCompatMsg(on
        ? '兼容模式已开启（禁用 GPU 加速），重启混流后生效。视频页更稳，画质略降。'
        : '兼容模式已关闭（恢复 GPU 加速），重启混流后生效。若再闪退会自动重新开启。')
    } catch (e) { setCompatMsg(`设置兼容模式失败：${e}`) }
  }
  const [startupLog, setStartupLog] = useState('')
  const [logMsg, setLogMsg] = useState('')
  const pages = ['通用', '账号与同步', '展示', '外观', '通知', '隐私', '快捷键', '关于']
  return (
    <div data-theme={s.theme} className="scroll-thin h-full overflow-y-auto px-10 py-8" style={{ background: 'var(--panel-solid)', color: 'var(--text)' }}>
      <div className="mx-auto max-w-[880px]">
        <h1 className="text-[30px] font-semibold">设置</h1>
        <div className="mt-5 mb-7 flex flex-wrap gap-1.5">
          {pages.map((p) => (
            <button key={p} onClick={() => setPage(p)}
              className="flex h-8 items-center justify-center rounded-lg px-4 text-sm"
              style={page === p
                ? { background: 'var(--selected)', color: 'var(--text)', fontWeight: 600 }
                : { color: 'var(--text-2)' }}>
              {p}
            </button>
          ))}
        </div>
        <h2 className="mb-5 text-[22px] font-semibold">{page}</h2>

        {page === '通用' && <>
          <Card title="搜索引擎" desc="在顶部搜索框输入关键词时用哪个搜索。也可以直接点搜索框右边的 Google / Bing 切换。">
            <div className="py-3"><Seg value={s.engine} onChange={(v) => update({ engine: v })} options={[['google', 'Google（Chrome）'], ['bing', 'Bing（Edge）']]} /></div>
          </Card>
          <Card title="双浏览器隔离模式" desc="Google 模式与 Edge 模式是两个独立登录容器，数据目录分开，cookie 与登录态互不互通：同一网站可以在两个模式里同时登录不同账号（例如抖音 Google 模式一个号、Edge 模式另一个号）。选 Google 搜索或点 Google 书签，新标签进 Google 容器（标签带 Google logo）；选 Bing 搜索或点 Microsoft 收藏，新标签进 Edge 容器（标签带 Microsoft logo）。已打开标签的容器固定，切换搜索引擎不会改它。Google 头像只读 Google 容器，Microsoft 头像只读 Edge 容器。">
            <div />
          </Card>
          <Card title="账号头像与名字" desc="登录 Google 或 Microsoft 后自动获取头像和名字，显示在右上角。检测不到登录时如实显示未登录。">
            <Row title="自动获取头像与名字" desc="账号改名或换头像后，这里跟着更新（待验证）"><Switch on={s.autoFetchProfile} onChange={(v) => update({ autoFetchProfile: v })} /></Row>
            <Row title="在右上角显示名字" desc="关掉后只显示头像"><Switch on={s.showAccountName} onChange={(v) => update({ showAccountName: v })} /></Row>
          </Card>
          <Card title="启动">
            <Row title="恢复上次的标签页" desc="重新打开程序时，把上次的标签页带回来"><Switch on={s.restoreTabs} onChange={(v) => update({ restoreTabs: v })} /></Row>
            <Row title="开机自启动" desc="登录 Windows 后自动打开混流。写入当前用户注册表 Run 项（HKCU），不需要管理员权限；开关状态以注册表为准。卸载时安装包会删除该注册表项，不残留。">
              <Switch on={s.autostart} onChange={(v) => { if (!autostartBusy) void setAutostart(v, s.autostartMinimized) }} />
            </Row>
            <Row title="自启动时最小化" desc="静默启动：开机后混流最小化到任务栏，不弹窗打扰；点任务栏图标恢复。关闭自启动时此项只是预设。">
              <Switch on={s.autostartMinimized} onChange={(v) => { if (!autostartBusy) void setAutostart(s.autostart, v) }} />
            </Row>
            {autostartMsg && <p className="mono py-1 text-[12.5px] break-all" style={{ color: 'var(--muted)' }}>{autostartMsg}</p>}
            <Row title="兼容模式（禁用 GPU）" desc="默认开启：抖音等视频页走软件解码，防 GPU 进程崩溃导致白屏闪退。关闭可恢复 GPU 加速（画质更好、更省电），但若再闪退会自动重新开启。切换后重启混流生效。">
              <Switch on={s.compatMode} onChange={(v) => void setCompatMode(v)} />
            </Row>
            {compatMsg && <p className="mono py-1 text-[12.5px] break-all" style={{ color: 'var(--muted)' }}>{compatMsg}</p>}
          </Card>
        </>}

        {page === '账号与同步' && <>
          <Card title="Google 账号" desc="在程序内打开 Google 登录页，登录状态保存在程序里，之后打开其他网站可直接用 Google 账号登录，不跳转 Chrome。登录后自动获取头像和名字显示在右上角。">
            <div className="flex items-center gap-3 py-3">
              {props.account.google?.loggedIn ? (
                <>
                  {props.account.google.avatar
                    ? <img src={props.account.google.avatar} alt="" className="size-10 rounded-full object-cover" />
                    : <span className="flex size-10 items-center justify-center rounded-full font-bold" style={{ background: 'var(--selected)' }}>{(props.account.google.name || '?').slice(0, 1).toUpperCase()}</span>}
                  <span className="min-w-0 flex-1">
                    <b className="block truncate">{props.account.google.name}</b>
                    <small className="mono block truncate" style={{ color: 'var(--muted)' }}>{props.account.google.email}</small>
                  </span>
                  <span className="text-[12px] font-semibold" style={{ color: '#1a7f37' }}>已登录</span>
                </>
              ) : (
                <span className="min-w-0 flex-1 text-sm" style={{ color: 'var(--muted)' }}>
                  {props.account.fetching ? '正在检测登录状态…' : props.account.google?.error || '未登录'}
                </span>
              )}
              <button onClick={props.refreshAccount} className="flex h-9 shrink-0 items-center rounded-lg border px-4 text-sm font-semibold" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}>重新检测</button>
              <button onClick={() => props.openUrl('https://accounts.google.com/', 'Google 登录')} className="flex h-9 shrink-0 items-center rounded-lg px-5 text-sm font-semibold" style={{ background: 'var(--text)', color: 'var(--panel-solid)' }}>{props.account.google?.loggedIn ? '切换账号' : '在程序内登录 Google'}</button>
            </div>
            <Row title="同步书签" desc="当前版本读取本机 Chrome 的书签文件显示；账号云同步待验证"><Switch on={s.syncBookmarks} onChange={(v) => update({ syncBookmarks: v })} /></Row>
            <Row title="同步标签页" desc={`只读本机 Chrome 最新的 Sessions 会话文件并重放，只显示当前打开的标签（关闭的、历史导航不算），不走 Google 账号云同步。已读到 ${props.browserSync.tabs.filter((t) => t.source === 'chrome').length} 个。只读本机，不上传。`}>
              <Switch on={s.syncTabs} onChange={(v) => update({ syncTabs: v })} />
            </Row>
            <Row title="同步历史记录" desc={`读本机 Chrome 的 History 历史文件（复制副本读，不锁浏览器），搜索建议里出现历史记录。已读到 ${props.browserSync.history.filter((h) => h.source === 'chrome').length} 条。只读本机，不上传。`}>
              <Switch on={s.syncHistory} onChange={(v) => update({ syncHistory: v })} />
            </Row>
            <div className="flex items-center gap-3 py-3">
              <button onClick={props.refreshBrowserSync} className="flex h-9 items-center rounded-lg border px-4 text-sm font-semibold" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}>
                {props.browserSync.loading ? '同步中…' : '重新同步'}
              </button>
              <span className="min-w-0 flex-1 text-[12.5px]" style={{ color: props.browserSync.error ? '#e5484d' : 'var(--muted)' }}>
                {props.browserSync.error || props.browserSync.notes.join(' ')}
              </span>
            </div>
          </Card>
          <Card title="Microsoft 账号" desc="在程序内打开 Microsoft 登录页，登录状态保存在程序里，不跳转 Edge。登录后自动获取名字显示。">
            <div className="flex items-center gap-3 py-3">
              {props.account.microsoft?.loggedIn ? (
                <>
                  {props.account.microsoft.avatar
                    ? <img src={props.account.microsoft.avatar} alt="" className="size-10 rounded-full object-cover" />
                    : <span className="flex size-10 items-center justify-center rounded-full font-bold" style={{ background: 'var(--selected)' }}>{(props.account.microsoft.name || '?').slice(0, 1).toUpperCase()}</span>}
                  <span className="min-w-0 flex-1">
                    <b className="block truncate">{props.account.microsoft.name}</b>
                    <small className="mono block truncate" style={{ color: 'var(--muted)' }}>{props.account.microsoft.email}</small>
                  </span>
                  <span className="text-[12px] font-semibold" style={{ color: '#1a7f37' }}>已登录</span>
                </>
              ) : (
                <span className="min-w-0 flex-1 text-sm" style={{ color: 'var(--muted)' }}>
                  {props.account.fetching ? '正在检测登录状态…' : props.account.microsoft?.error || '未登录'}
                </span>
              )}
              <button onClick={props.refreshAccount} className="flex h-9 shrink-0 items-center rounded-lg border px-4 text-sm font-semibold" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}>重新检测</button>
              <button onClick={() => props.openUrl('https://login.microsoftonline.com/', 'Microsoft 登录')} className="flex h-9 shrink-0 items-center rounded-lg border px-5 text-sm font-semibold" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}>{props.account.microsoft?.loggedIn ? '切换账号' : '在程序内登录 Microsoft'}</button>
            </div>
            <Row title="同步标签页" desc={`只读本机 Edge 最新的 Sessions 会话文件并重放，只显示当前打开的标签（关闭的、历史导航不算），不走 Microsoft 账号云同步。已读到 ${props.browserSync.tabs.filter((t) => t.source === 'edge').length} 个。只读本机，不上传。`}>
              <Switch on={s.msSyncTabs} onChange={(v) => update({ msSyncTabs: v })} />
            </Row>
            <Row title="同步历史记录" desc={`读本机 Edge 的 History 历史文件，搜索建议里出现历史记录。已读到 ${props.browserSync.history.filter((h) => h.source === 'edge').length} 条。只读本机，不上传。`}>
              <Switch on={s.msSyncHistory} onChange={(v) => update({ msSyncHistory: v })} />
            </Row>
          </Card>
          <Card title="网站登录状态">
            <Row title="保存网站登录状态" desc="网站的 Cookie 存在程序自己的数据目录里，关掉重开不用重新登录"><Switch on={s.saveLoginState} onChange={(v) => update({ saveLoginState: v })} /></Row>
          </Card>
        </>}

        {page === '展示' && <>
          <Card title="书签行" desc="只展示一个浏览器的一行，点行首的 G / M 图标切换。显示时横贯主面板顶部，网页相应下移，不再做浮层图层。">
            <Row title="显示模式" desc="自动隐藏：平时藏起，鼠标移到顶部或按 Ctrl+Shift+B 时拉开，移开收起；新标签页自动显示。显示时在顶部展开、网页相应下移">
              <Seg value={s.bookmarkMode} onChange={(v) => update({ bookmarkMode: v })} options={[['auto', '自动隐藏'], ['always', '始终显示'], ['never', '始终隐藏']]} />
            </Row>
            <Row title="默认展示" desc="书签行先展示哪个浏览器，之后点 G / M 图标随时切换并记住">
              <Seg value={s.bookmarkSource} onChange={(v) => update({ bookmarkSource: v })} options={[['google', 'Google 书签'], ['microsoft', 'Microsoft 收藏']]} />
            </Row>
            <Row title="固定书签行" desc="和右上角标签按钮同一个开关，固定后常驻不收起">
              <Switch on={s.bookmarkPinned} onChange={(v) => update({ bookmarkPinned: v })} />
            </Row>
          </Card>
          <Card title="收藏数据" desc="直接读取本机 Chrome / Edge 的书签文件，不经过云端。读不到时如实显示为空，不会塞假书签。">
            <Row title="Google 书签" desc={`已读到 ${props.bookmarks?.chrome.length ?? 0} 项`}><span /></Row>
            <Row title="Microsoft 收藏夹" desc={`已读到 ${props.bookmarks?.edge.length ?? 0} 项`}><span /></Row>
            {(props.bookmarks?.notes || []).map((n, i) => <p key={i} className="py-1 text-[13px]" style={{ color: 'var(--muted)' }}>{n}</p>)}
          </Card>
          <Card title="标签栏">
            <Row title="标签栏状态" desc="展开：图标加名字；隐藏：收成细图标轨，悬停临时展开；锁定：常驻展开不自动隐藏">
              <Seg value={s.sidebarMode} onChange={(v) => update({ sidebarMode: v })} options={[['expanded', '展开'], ['collapsed', '隐藏'], ['locked', '锁定']]} />
            </Row>
          </Card>
        </>}

        {page === '外观' && <>
          <Card title="窗口按钮">
            <Row title="按钮位置"><Seg value={s.winBtnPos} onChange={(v) => update({ winBtnPos: v })} options={[['left', '左侧'], ['right', '右侧']]} /></Row>
            <Row title="按钮样式"><Seg value={s.winBtnStyle} onChange={(v) => update({ winBtnStyle: v })} options={[['mac', 'Mac 样式'], ['windows', 'Windows 样式']]} /></Row>
          </Card>
          <Card title="动画" desc="轻量过渡动画，接近 macOS 的顺滑感。">
            <Row title="接近 macOS 的动画"><Switch on={s.macAnim} onChange={(v) => update({ macAnim: v })} /></Row>
            <Row title="动画速度">
              <input type="range" min={0.5} max={1.5} step={0.1} value={s.animSpeed} onChange={(e) => update({ animSpeed: Number(e.target.value) })} className="w-44" style={{ accentColor: 'var(--accent)' }} />
            </Row>
            <Row title="减少动态" desc="动画退回简单的淡入淡出"><Switch on={s.reduceMotion} onChange={(v) => update({ reduceMotion: v })} /></Row>
          </Card>
          <Card title="主题">
            <Row title="主题" desc="JetBrains New UI 岛屿风格：实色面板、细边框">
              <Seg value={s.theme} onChange={(v) => update({ theme: v })} options={[['light', '亮色'], ['dark', '深色']]} />
            </Row>
          </Card>
        </>}

        {page === '通知' && <>
          <Card title="邮件通知" desc="真实的新邮件检测尚未接通，待真机验证。下面的开关先记下你的选择，点「预览通知样式」可以看弹窗长什么样。">
            <Row title="Gmail 新邮件通知"><Switch on={s.gmailNotif} onChange={(v) => update({ gmailNotif: v })} /></Row>
            <Row title="Outlook 新邮件通知"><Switch on={s.outlookNotif} onChange={(v) => update({ outlookNotif: v })} /></Row>
            <Row title="弹出位置">
              <Seg value={s.notifPos} onChange={(v) => update({ notifPos: v })} options={[['top-right', '右上角'], ['bottom-right', '右下角'], ['off', '不弹出']]} />
            </Row>
            <Row title="停留时长" desc={`${s.notifDuration} 秒后自动消失`}>
              <input type="range" min={3} max={20} step={1} value={s.notifDuration} onChange={(e) => update({ notifDuration: Number(e.target.value) })} className="w-44" style={{ accentColor: 'var(--accent)' }} />
            </Row>
            <Row title="免打扰" desc="这个时间段内不弹通知">
              <span className="flex items-center gap-2">
                <input type="time" value={s.dndStart} onChange={(e) => update({ dndStart: e.target.value })} className="mono h-8 rounded-lg border px-2 text-sm" style={{ borderColor: 'var(--border)', background: 'var(--panel-solid)', color: 'var(--text)' }} />
                <span style={{ color: 'var(--muted)' }}>–</span>
                <input type="time" value={s.dndEnd} onChange={(e) => update({ dndEnd: e.target.value })} className="mono h-8 rounded-lg border px-2 text-sm" style={{ borderColor: 'var(--border)', background: 'var(--panel-solid)', color: 'var(--text)' }} />
                <Switch on={s.dndEnabled} onChange={(v) => update({ dndEnabled: v })} />
              </span>
            </Row>
            <div className="py-3">
              <button onClick={props.previewNotif} className="flex h-9 items-center rounded-lg px-5 text-sm font-semibold" style={{ background: 'var(--text)', color: 'var(--panel-solid)' }}>预览通知样式</button>
            </div>
          </Card>
        </>}

        {page === '隐私' && <>
          <Card title="数据都在本机" desc="书签直接读本机 Chrome / Edge 的文件；网站登录状态存在程序自己的数据目录；设置和标签页存在本机。程序不上传你的浏览数据。">
            <Row title="保存网站登录状态" desc="关掉后每次打开都要重新登录（重启程序后生效）"><Switch on={s.saveLoginState} onChange={(v) => update({ saveLoginState: v })} /></Row>
          </Card>
          <Card title="缓存" desc="网页缓存太多会卡顿甚至崩溃。清理只删网页缓存和临时文件，不清登录状态、书签和设置。超过 1 GB 时启动会提示清理。刷新按钮长按或右键可清缓存并刷新当前页。">
            <Row title="当前缓存大小" desc={props.cacheBytes !== null && props.cacheBytes > 1024 ** 3 ? '已超过 1 GB，建议清理' : '网页图片、脚本等缓存文件'}>
              <span className="mono text-sm font-semibold">{props.cacheBytes === null ? '读取中…' : props.fmtBytes(props.cacheBytes)}</span>
            </Row>
            <div className="flex gap-2 py-3">
              <button onClick={() => setConfirmClear(true)}
                className="flex h-9 items-center rounded-lg px-5 text-sm font-semibold"
                style={{ background: 'var(--text)', color: 'var(--panel-solid)' }}>一键清理缓存</button>
              <button onClick={props.refreshCacheInfo}
                className="flex h-9 items-center rounded-lg border px-4 text-sm font-semibold"
                style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}>重新统计</button>
            </div>
          </Card>
          {confirmClear && (
            <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: 'rgba(0,0,0,.35)' }}
              onClick={() => setConfirmClear(false)}>
              <div className="panel-solid anim-pop w-[420px] max-w-[90vw] rounded-2xl p-6" onClick={(e) => e.stopPropagation()}>
                <h3 className="text-[17px] font-semibold">清理缓存？</h3>
                <p className="mt-2 text-sm leading-relaxed" style={{ color: 'var(--muted)' }}>
                  将清理网页缓存和临时文件（当前 {props.cacheBytes === null ? '—' : props.fmtBytes(props.cacheBytes)}）。
                  不清登录状态、书签和设置，清理后网站首次打开会稍慢一点。
                </p>
                <div className="mt-5 flex justify-end gap-2">
                  <button onClick={() => setConfirmClear(false)}
                    className="flex h-9 items-center rounded-lg border px-5 text-sm font-semibold"
                    style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}>取消</button>
                  <button onClick={() => { setConfirmClear(false); props.clearCache() }}
                    className="flex h-9 items-center rounded-lg px-5 text-sm font-semibold"
                    style={{ background: 'var(--text)', color: 'var(--panel-solid)' }}>清理</button>
                </div>
              </div>
            </div>
          )}
        </>}

        {page === '快捷键' && <>
          <Card title="快捷键">
            {[
              ['显示 / 隐藏书签行', 'Ctrl + Shift + B'],
              ['新建标签页', 'Ctrl + T'],
              ['切换到下一个标签页', 'Ctrl + Tab'],
              ['收起浮层', 'Esc'],
            ].map(([k, v]) => (
              <Row key={k} title={k}><span className="mono flex h-8 items-center rounded-lg border px-3 text-[13px]" style={{ borderColor: 'var(--border)', background: 'var(--panel)' }}>{v}</span></Row>
            ))}
          </Card>
        </>}

        {page === '关于' && <>
          <Card title="混流 HunFlow" desc="JetBrains 岛屿风格的极简标签页软件：主面板访问资料，左侧标签，书签单行切换。瘦身版：单主窗口，顶部栏在主界面内，启动快、点击即响应。">
            <Row title="版本"><span className="mono text-sm">v{APP_VERSION}</span></Row>
            <Row title="名字" desc="混流 HunFlow，以混屿的「混」起名"><span /></Row>
            <Row title="归属"><span className="text-sm">© 2026 混屿工作室 · chuxians</span></Row>
            <Row title="说明" desc="个人开源项目，完全免费。收费卖本工具的一律是骗子，请只从官方仓库下载。"><span /></Row>
          </Card>
          <Card title="启动日志" desc="启动与崩溃恢复分段记录，出问题时复制发给开发者定位。">
            <div className="flex gap-2 pb-2">
              <button className="flex h-8 items-center rounded-lg border px-4 text-sm" style={{ borderColor: 'var(--border)', background: 'var(--panel)' }} onClick={async () => {
                const text = inTauri ? await invoke<string>('read_startup_log').catch(() => '') : '网页预览无日志'
                setStartupLog(text || '暂无日志')
              }}>查看日志</button>
              <button className="flex h-8 items-center rounded-lg border px-4 text-sm" style={{ borderColor: 'var(--border)', background: 'var(--panel)' }} onClick={async () => {
                const text = startupLog || (inTauri ? await invoke<string>('read_startup_log').catch(() => '') : '')
                try { await navigator.clipboard.writeText(text); setLogMsg('启动日志已复制。') } catch { setLogMsg('复制失败，请展开日志手动复制。') }
              }}>复制日志</button>
            </div>
            {logMsg && <p className="pb-2 text-sm" style={{ color: 'var(--text-2)' }}>{logMsg}</p>}
            {startupLog && <pre className="mono max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border p-3 text-[12px] leading-relaxed" style={{ borderColor: 'var(--border)', background: 'var(--panel)' }}>{startupLog}</pre>}
          </Card>
        </>}
      </div>
    </div>
  )
}
