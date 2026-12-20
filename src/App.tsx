import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  APP_VERSION, allSongs, containerOfEngine, emitTo, inTauri, invoke, loadAccountCache, loadMusic, loadSettings,
  tabContainer, tabWebviewLabel,
  resolveQishuiShare, saveAccountCache, saveMusic, saveSettings,
  emptyBrowserSync,
  type AccountProfile, type AccountState, type Bookmarks, type BrowserSyncState,
  type ChromeState, type Container,
  type MusicAction, type MusicState, type Settings, type Song, type Tab,
} from './shared'
import { Favicon, hostOf } from './Favicon'
import { ContainerLogo } from './logos'
import { BookmarkChrome, CornerChrome, SearchChrome, type ChromeCallbacks } from './chrome'
import { MusicBar, PlaylistPanel } from './MusicWidget'

// v0.1.7 紧急修复：
// - 歌单点不开：面板 blur 自动关闭在图层显隐时误触发，点开瞬间被关掉；
//   去掉 blur 关闭，开关走 force 绕过边界缓存，失败弹提示不再没反应。
// - Google/Microsoft 已登录但右上角未登录：接通账号资料自动获取。
// - 同步标签页/历史记录是未接通半成品：禁用并标注，不再能拨动假装生效。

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
  const [bookmarks, setBookmarks] = useState<Bookmarks | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(() => new URLSearchParams(location.search).has('settings'))
  const [settingsPage, setSettingsPage] = useState(() => new URLSearchParams(location.search).get('settings') || '通用')
  const [notif, setNotif] = useState<null | { title: string; body: string }>(null)
  const [navError, setNavError] = useState<string | null>(null)
  // 图层看门狗：3 秒未就绪自动重试，8 秒仍失败主界面报错给重试按钮
  const readyKinds = useRef(new Set<string>())
  const [layoutTick, setLayoutTick] = useState(0)
  const [layerError, setLayerError] = useState<string | null>(
    () => new URLSearchParams(location.search).has('seed-layer-fail') ? '顶部/底部图层加载失败（种子演示）。' : null)
  const bootAt = useRef(Date.now())
  const logBoot = useCallback((msg: string) => {
    if (inTauri) invoke('log_event', { msg: `+${Date.now() - bootAt.current}ms ${msg}` }).catch(() => {})
  }, [])
  const [stage, setStage] = useState({ x: 246, y: 14, w: 800, h: 600 })
  const [heights, setHeights] = useState<Record<string, number>>({ search: 42, bookmark: 42, corner: 42 })
  const [rootSize, setRootSize] = useState({ w: 1440, h: 900 })
  const [sidebarHover, setSidebarHover] = useState(false)
  const [music, setMusic] = useState<MusicState>(() => {
    const m = loadMusic()
    const q = new URLSearchParams(location.search)
    if (q.has('music-playing')) { m.started = true; m.playing = true }
    return m
  })
  const [playlistOpen, setPlaylistOpen] = useState(
    () => new URLSearchParams(location.search).has('music-playlist'))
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
      setNavError('已清理缓存，释放 1.24 GB（网页预览种子数据）。登录状态、书签、歌单、设置未动。')
      setTimeout(() => setNavError(null), 6000)
      return
    }
    try {
      const r = await invoke<{ freedBytes: number; remainingBytes: number; skipped: number }>('clear_cache')
      setCacheBytes(r.remainingBytes)
      setCacheBanner(false)
      setNavError(`已清理缓存，释放 ${fmtBytes(r.freedBytes)}${r.skipped ? `，${r.skipped} 个占用文件跳过` : ''}。登录状态、书签、歌单、设置未动。`)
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
  const musicRef = useRef(music)
  musicRef.current = music
  // 书签自动隐藏：悬停顶部滑出，离开顶部区域限时收回。
  // 旧版只靠书签条 mouseLeave 收回，鼠标从顶部移到侧栏/网页时
  // 书签条收不到 leave，bmOpen 卡住常驻遮挡网页——这是根因。
  const bmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showBookmarksTemp = useCallback(() => {
    if (bmTimer.current) clearTimeout(bmTimer.current)
    setBmOpen(true)
    bmTimer.current = setTimeout(() => setBmOpen(false), 2600)
  }, [])
  const keepBookmarks = useCallback(() => {
    if (bmTimer.current) clearTimeout(bmTimer.current)
    setBmOpen(true)
  }, [])
  const hideBookmarksNow = useCallback(() => {
    if (bmTimer.current) clearTimeout(bmTimer.current)
    setBmOpen(false)
  }, [])
  const rootSizeRef = useRef(rootSize)
  rootSizeRef.current = rootSize
  const togglePlaylist = useCallback(() => {
    setPlaylistOpen((open) => {
      const next = !open
      if (inTauri) {
        // 点击必有反馈：force 绕过边界缓存直接显隐，失败弹提示并回滚状态
        const { w, h } = rootSizeRef.current
        invoke('webview_set_bounds', {
          label: 'playlist', x: 0, y: h - 40 - 460,
          width: 428, height: 460, visible: next, force: true,
        }).catch((e) => {
          setPlaylistOpen(open)
          setNavError(`歌单${next ? '打开' : '关闭'}失败：${e}`)
          setTimeout(() => setNavError(null), 6000)
        })
        void w
      }
      return next
    })
  }, [])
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
  useEffect(() => { saveMusic(music) }, [music])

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
    setTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, url, title: title || hostOf(url), container: cont } : t)))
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

  // 登录/音乐页只开一个标签：已有同页标签就切换过去，不重复开
  // （修多次点登录开出一排重复汽水标签）。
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
    if (active && !active.url) navigate(active.id, url, title, cont)
    else openInNewTab(url, title, cont)
  }, [active, navigate, openInNewTab, touchPool])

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

  // 音乐动作：主界面持有状态，状态栏/歌单图层发动作过来。
  // 导入歌曲播放前确保音频流新鲜（签名会过期，按分享链接重解析）。
  const ensureAudio = useCallback(async (song: Song): Promise<Song> => {
    if (song.demo) return song
    if (song.neteaseId) {
      if (song.audioUrl && song.resolvedAt && Date.now() - song.resolvedAt < 20 * 60 * 1000) return song
      const fresh = await invoke<{ audioUrl: string | null; lyrics: Song['lyrics'] }>(
        'netease_song', { id: song.neteaseId })
      if (!fresh.audioUrl) throw new Error('netease-unplayable')
      const merged = { ...song, audioUrl: fresh.audioUrl, lyrics: fresh.lyrics, resolvedAt: Date.now() }
      setMusic((m) => ({
        ...m,
        neteaseSongs: m.neteaseSongs.map((x) => (x.id === song.id ? merged : x)),
      }))
      return merged
    }
    if (!song.shareUrl) return song
    // 汽水签名流过期快且直连易被防盗链拦：每次播放前重新解析，
    // Rust 带 Referer 下载到本地文件，asset 协议播本地文件
    const fresh = await resolveQishuiShare(song.shareUrl)
    if (inTauri) {
      const path = await invoke<string>('fetch_qishui_audio', { shareUrl: song.shareUrl })
      const { convertFileSrc } = await import('@tauri-apps/api/core')
      fresh.audioUrl = convertFileSrc(path)
    }
    setMusic((m) => ({
      ...m,
      imported: m.imported.map((x) => (x.id === song.id ? { ...x, ...fresh, id: x.id } : x)),
    }))
    return { ...song, ...fresh, id: song.id }
  }, [])

  type NeteaseSyncResult = {
    loggedIn: boolean; nickname: string
    playlists: MusicState['neteasePlaylists']
    playlistId: number; songs: Song[]; likedIds?: number[]
  }
  const syncNetease = useCallback(async (playlistId?: number) => {
    if (!inTauri) return
    setMusic((m) => ({ ...m, neteaseSyncing: true, neteaseError: null }))
    try {
      const r = await invokeTimeout<NeteaseSyncResult>('netease_sync', {
        playlistId: playlistId ?? (musicRef.current.neteasePlaylistId || null),
      }, 15000)
      setMusic((m) => ({
        ...m,
        neteaseSyncing: false,
        neteaseLoggedIn: r.loggedIn,
        neteaseNickname: r.nickname,
        neteasePlaylists: r.playlists,
        neteasePlaylistId: r.playlistId,
        neteaseSongs: r.songs,
        // 喜欢歌单的歌红心点亮（替换网易云部分，保留汽水红心）
        liked: [...m.liked.filter((x) => !x.startsWith('netease-')),
          ...(r.likedIds || []).map((id) => `netease-${id}`)],
        neteaseError: r.loggedIn ? null : '还没检测到网易云登录，在程序里登录网易云后会自动同步。',
      }))
    } catch (e) {
      setMusic((m) => ({
        ...m, neteaseSyncing: false,
        neteaseError: `网易云同步失败：${e}。歌单保留上次同步结果，不用示例冒充。`,
      }))
    }
  }, [])
  // 启动自动检测登录并同步；之后在程序内打开网易云页也触发
  // 音乐默认不开启，网易云同步延后后台跑，面板打开先显示上次歌单
  useEffect(() => { const t = setTimeout(() => syncNetease(), 9000); return () => clearTimeout(t) }, [syncNetease])

  // 本机汽水音乐桌面端：读 LunaCache 缓存歌曲 + SMTC 正在播放。
  // 方法参考岛仔 Daozai（MIT）：汽水无公开歌单接口，靠桌面端缓存与
  // 系统媒体会话。缓存是播过的歌，不是账号歌单/喜欢，如实标注。
  const syncSoda = useCallback(async () => {
    if (!inTauri) return
    setMusic((m) => ({ ...m, sodaSyncing: true }))
    try {
      const r = await invokeTimeout<{ songs: Song[]; note: string }>('soda_cache_songs', {}, 15000)
      setMusic((m) => ({ ...m, sodaSyncing: false, sodaSongs: r.songs, sodaNote: r.note }))
    } catch (e) {
      setMusic((m) => ({ ...m, sodaSyncing: false, sodaNote: `读取本机汽水缓存失败：${e}` }))
    }
  }, [])
  const pollSodaNow = useCallback(async () => {
    if (!inTauri) return
    try {
      const now = await invokeTimeout<MusicState['sodaNow']>('soda_now_playing', {}, 8000)
      setMusic((m) => (JSON.stringify(m.sodaNow) === JSON.stringify(now) ? m : { ...m, sodaNow: now }))
    } catch { /* 轮询失败静默，下轮重试 */ }
  }, [])
  // 切到汽水页才轮询正在播放（2 秒一次），不抢启动与标签切换
  useEffect(() => {
    if (music.source !== 'qishui') return
    void pollSodaNow()
    const t = setInterval(pollSodaNow, 2000)
    return () => clearInterval(t)
  }, [music.source, pollSodaNow])

  const musicAct = useCallback(async (a: MusicAction) => {
    const m = musicRef.current
    const songs = allSongs(m)
    const playSong = async (song: Song | undefined) => {
      if (!song) return
      if (song.sodaCache) {
        // 缓存歌没有音频流，播放靠汽水客户端；正在播这首就切播放/暂停
        const now = musicRef.current.sodaNow
        if (now && now.title === song.title) {
          await invoke('soda_control', { action: 'toggle' }).catch((e) =>
            setMusic((prev) => ({ ...prev, notice: String(e) })))
          void pollSodaNow()
        } else {
          setMusic((prev) => ({
            ...prev, started: true, currentId: song.id, playing: false,
            notice: '这是本机汽水缓存里的歌，要在汽水音乐电脑版里点播，混流会同步歌名和歌词。',
          }))
        }
        return
      }
      setMusic((prev) => ({ ...prev, started: true, playing: false, currentId: song.id, notice: null }))
      try {
        await ensureAudio(song)
        setMusic((prev) => (prev.currentId === song.id ? { ...prev, playing: true } : prev))
      } catch (e) {
        setMusic((prev) => ({
          ...prev, playing: false,
          notice: String(e).includes('netease-unplayable')
            ? '这首歌在网易云受版权/会员限制，拿不到播放地址，换一首试试。'
            : '这首歌播放失败，点播放重试；还不行就打开分享页听。',
        }))
      }
    }
    switch (a.type) {
      case 'play':
        await playSong(a.id ? songs.find((x) => x.id === a.id) : songs.find((x) => x.id === m.currentId) || songs[0])
        break
      case 'toggle':
        if (!m.started) await playSong(songs.find((x) => x.id === m.currentId) || songs[0])
        else if (m.playing) setMusic((prev) => ({ ...prev, playing: false }))
        else await playSong(songs.find((x) => x.id === m.currentId) || songs[0])
        break
      case 'next': case 'prev': {
        const i = Math.max(0, songs.findIndex((x) => x.id === m.currentId))
        const n = songs[(i + (a.type === 'next' ? 1 : songs.length - 1)) % songs.length]
        await playSong(n)
        break
      }
      case 'ended':
        if (m.autoplay) {
          const i = Math.max(0, songs.findIndex((x) => x.id === m.currentId))
          await playSong(songs[(i + 1) % songs.length])
        } else setMusic((prev) => ({ ...prev, playing: false }))
        break
      case 'like': {
        const wasLiked = musicRef.current.liked.includes(a.id)
        setMusic((prev) => ({
          ...prev,
          liked: wasLiked ? prev.liked.filter((x) => x !== a.id) : [...prev.liked, a.id],
        }))
        const target = songs.find((x) => x.id === a.id)
        if (inTauri && target?.neteaseId) {
          invoke('netease_like', { id: target.neteaseId, like: !wasLiked }).catch((e) => {
            // 失败回滚并提示
            setMusic((prev) => ({
              ...prev,
              liked: wasLiked ? [...prev.liked, a.id] : prev.liked.filter((x) => x !== a.id),
              notice: `红心同步网易云失败：${e}`,
            }))
          })
        }
        break
      }
      case 'source':
        setMusic((prev) => ({ ...prev, source: a.source }))
        if (a.source === 'netease') void syncNetease() // 先开界面，后台同步带「同步中」提示
        else void syncSoda()
        break
      case 'sodaSync': await syncSoda(); void pollSodaNow(); break
      case 'sodaControl':
        await invoke('soda_control', { action: a.action }).catch((e) =>
          setMusic((prev) => ({ ...prev, notice: String(e) })))
        void pollSodaNow()
        break
      case 'sodaLaunch':
        await invoke('soda_launch').catch((e) =>
          setMusic((prev) => ({ ...prev, sodaNote: String(e) })))
        break
      case 'autoplay': setMusic((prev) => ({ ...prev, autoplay: a.value })); break
      case 'import':
        setMusic((prev) => ({
          ...prev,
          imported: [a.song, ...prev.imported.filter((x) => x.id !== a.song.id)],
          currentId: prev.started ? prev.currentId : a.song.id,
        }))
        break
      case 'remove':
        setMusic((prev) => ({
          ...prev,
          imported: prev.imported.filter((x) => x.id !== a.id),
          liked: prev.liked.filter((x) => x !== a.id),
        }))
        break
      case 'removeDemo': setMusic((prev) => ({ ...prev, demoRemoved: true })); break
      case 'notice': setMusic((prev) => ({ ...prev, notice: a.notice, playing: a.notice ? false : prev.playing })); break
      case 'neteaseSync': await syncNetease(); break
      case 'neteaseSelect':
        setMusic((prev) => ({ ...prev, neteasePlaylistId: a.playlistId }))
        await syncNetease(a.playlistId)
        break
    }
  }, [ensureAudio, syncNetease, syncSoda, pollSodaNow])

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

  // 搜索建议下拉打开时藏起书签带，避免两层浮层互相遮挡
  // 固定时强制常显：不受搜索下拉高度/自动隐藏/rows 设置覆盖
  const bookmarkVisible = !settingsOpen &&
    (settings.bookmarkPinned ||
      (heights.search <= 42 && settings.bookmarkRows !== 'hidden' &&
        (settings.bookmarkMode === 'always' ||
          (settings.bookmarkMode === 'auto' && (bmOpen || isBlank)))))

  const chromeState: ChromeState = useMemo(() => ({
    settings,
    bookmarks,
    activeUrl: active?.url || '',
    recent: tabs,
    notif,
    music,
    playlistOpen,
    account,
    // 广播瘦身：历史只发最近 80 条给浮层，减小每次切换的序列化开销
    browserSync: { ...browserSync, history: browserSync.history.slice(0, 80) },
    pageLoading,
  }), [settings, bookmarks, active?.url, tabs, notif, music, playlistOpen, account, browserSync, pageLoading])

  // 广播共享状态给浮层图层（v1.0.0 性能：分层瘦身 + 逐层去重）。
  // 旧版每次状态变化把含歌单/历史的全量状态序列化发给五个图层，
  // 音乐进度每 0.5 秒变化就全量广播，标签切换也跟着卡。
  // 现：search/bookmark/corner 只收瘦身状态（无歌单全量），
  // music/playlist 收全量；逐层 JSON 去重，内容没变不发。
  const lastBroadcast = useRef<Record<string, string>>({})
  const broadcast = useCallback((force = false) => {
    if (!inTauri) return
    const slim: ChromeState = {
      ...chromeState,
      music: { ...chromeState.music, imported: [], neteasePlaylists: [], neteaseSongs: [], sodaSongs: [] },
      browserSync: { ...chromeState.browserSync, history: chromeState.browserSync.history.slice(0, 30) },
    }
    for (const label of ['search', 'bookmark', 'corner', 'music', 'playlist'] as const) {
      if (label === 'playlist' && !chromeState.playlistOpen && !force) continue
      const payload = label === 'music' || label === 'playlist' ? chromeState : slim
      const json = JSON.stringify(payload)
      if (!force && lastBroadcast.current[label] === json) continue
      lastBroadcast.current[label] = json
      emitTo(label, 'chrome-state', payload)
    }
  }, [chromeState])
  useEffect(() => { broadcast() }, [broadcast])

  // 关闭音乐组件：收歌单、停播放，底部不留空（footer 不占高）
  useEffect(() => {
    if (!settings.musicEnabled) {
      setPlaylistOpen(false)
      setMusic((m) => (m.playing ? { ...m, playing: false } : m))
    }
  }, [settings.musicEnabled])

  // 浮层图层布局：白色面板大小永不变，浮层矩形紧贴组件本身。
  // 边界变化才调用 Rust，静止零调用。
  const lastLayout = useRef('')
  const lastBoundsAt = useRef(0)
  const boundsTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (!inTauri) return
    // 右上角图层宽度随窗口按钮位置/样式变：右侧时按钮+固定+账号
    // 总宽超过旧 300px，按钮会被挤出图层裁掉（真机右侧不显示根因）
    const cornerW = settings.winBtnPos === 'right'
      ? (settings.winBtnStyle === 'windows' ? 470 : 380)
      : 300
    const searchW = Math.min(888, Math.max(420, rootSize.w - cornerW - 180))
    const rects: Record<string, { x: number; y: number; width: number; height: number; visible: boolean }> = {
      // 双容器共用回退视图各一个，活动标签在池里时都隐藏
      content: {
        x: stage.x + 1, y: stage.y + 1, width: stage.w - 2, height: stage.h - 1,
        visible: !settingsOpen && !!active?.url && tabContainer(active) === 'google' && !pooledIds.includes(active.id),
      },
      'content-edge': {
        x: stage.x + 1, y: stage.y + 1, width: stage.w - 2, height: stage.h - 1,
        visible: !settingsOpen && !!active?.url && tabContainer(active) === 'microsoft' && !pooledIds.includes(active.id),
      },
      // 池里每个标签一个 WebView（label 带容器前缀），只显示活动的
      ...Object.fromEntries(pooledIds.flatMap((id) => {
        const t = tabsRef.current.find((x) => x.id === id)
        if (!t) return []
        return [[tabWebviewLabel(t), {
          x: stage.x + 1, y: stage.y + 1, width: stage.w - 2, height: stage.h - 1,
          visible: !settingsOpen && active?.id === id,
        }]]
      })),
      search: {
        x: Math.round((rootSize.w - searchW) / 2), y: 0,
        width: searchW, height: heights.search, visible: true,
      },
      bookmark: {
        x: stage.x, y: stage.y,
        width: stage.w, height: heights.bookmark, visible: bookmarkVisible,
      },
      corner: {
        x: rootSize.w - cornerW - 8, y: 0,
        width: cornerW, height: heights.corner, visible: true,
      },
      // 音乐状态栏高度恒定 40，永不缩放
      music: {
        x: 0, y: rootSize.h - 40,
        width: rootSize.w, height: 40,
        visible: settings.musicEnabled,
      },
      // 歌单独立固定尺寸图层：开关只切 visible，位置/尺寸永不变，
      // 不产生中间帧（修点歌单闪一下）
      playlist: {
        x: 0, y: rootSize.h - 40 - 460,
        width: 428, height: 460,
        visible: settings.musicEnabled && playlistOpen,
      },
    }
    const json = JSON.stringify(rects)
    if (json === lastLayout.current) return
    // bounds 节流：侧栏展开/收起动画时 stage 每帧变化，旧版每帧对
    // 四个图层发 bounds + Rust 写日志，是响应慢来源之一。合并到
    // 最多每 50ms 一批，尾随保证动画结束的最终矩形一定应用。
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
      // 只同步变化的图层，切换标签不重复调用全部 bounds
      if (JSON.stringify(prev[label]) === JSON.stringify(r)) continue
      const apply = (attempt: number) => {
        invoke('webview_set_bounds', { label, ...r, force: attempt > 0 }).catch((e) => {
          // v0.2.2：bounds 失败不许静默吞掉。池视图创建是异步的，
          // 赶在创建前发的 bounds 会失败；短间隔 force 重试到贴合为止
          // （矩形已变化则放弃旧矩形，由新一轮布局负责）。
          const cur = lastLayout.current ? JSON.parse(lastLayout.current) : {}
          if (attempt < 4 && JSON.stringify(cur[label]) === JSON.stringify(r)) {
            setTimeout(() => apply(attempt + 1), 250)
            return
          }
          if (label === 'playlist' && r.visible) {
            setNavError(`歌单打开失败：${e}`)
            setTimeout(() => setNavError(null), 6000)
          }
        })
      }
      apply(0)
    }
  }, [stage, heights, rootSize, settingsOpen, active?.url, active?.id, pooledIds, bookmarkVisible, settings.musicEnabled, playlistOpen, settings.winBtnPos, settings.winBtnStyle, layoutTick])

  // 图层看门狗（v0.2.4 优化）：真机日志显示图层 3-8 秒轮流未就绪，
  // 旧版 3 秒就把全部图层重载，已就绪的也被打回重来、互相拖慢，
  // music 甚至等到用户点重试才就绪。根因叠加：图层 chrome-ready
  // 只发一次，主界面监听注册是异步的，赶在注册前发的就绪事件丢失，
  // 图层其实已显示却被判未就绪。
  // 新策略：① 主界面周期向图层索取就绪（chrome-ready-request），
  // 图层收到重报，就绪判定以收到回报为准、不靠一次性事件；
  // ② 4 秒未就绪只强制重定位+索取回报，不重载（图层已创建且
  // 可见时重载只会拖慢）；③ 10 秒仍未就绪才只重载缺失的那几个；
  // ④ 20 秒仍缺失才报错给重试。图层 setup 已按默认布局显示，
  // 就绪回报慢不等于界面空白，不再 8 秒就弹红横幅吓人。
  useEffect(() => {
    if (!inTauri) return
    logBoot('主界面挂载，等待图层就绪')
    const need = settings.musicEnabled ? ['search', 'corner', 'music'] : ['search', 'corner']
    const missing = () => need.filter((k) => !readyKinds.current.has(k))
    const askReady = () => { for (const k of need) emitTo(k, 'chrome-ready-request', {}) }
    askReady()
    const askTimer = setInterval(() => { if (missing().length) askReady() }, 2000)
    const t1 = setTimeout(() => {
      const m = missing()
      logBoot(m.length ? `4秒检查：图层未回报就绪 ${m.join(',')}（只重定位不重载）` : '4秒检查：图层全部就绪')
      if (m.length) { lastLayout.current = ''; setLayoutTick((t) => t + 1); askReady(); broadcast(true) }
    }, 4000)
    const t2 = setTimeout(() => {
      const m = missing()
      if (m.length) {
        logBoot(`10秒检查：图层仍未就绪 ${m.join(',')}，只重载缺失图层`)
        invoke('reload_chrome_layers', { kinds: m }).catch(() => {})
      }
    }, 10000)
    const t3 = setTimeout(() => {
      const m = missing()
      if (m.length) {
        logBoot(`20秒检查：图层仍未就绪 ${m.join(',')}`)
        setLayerError(`顶部/底部图层加载失败（${m.join('、')}），点重试恢复；详情在设置→关于的启动日志。`)
      }
    }, 20000)
    const stopAsk = setTimeout(() => clearInterval(askTimer), 30000)
    return () => { clearInterval(askTimer); clearTimeout(t1); clearTimeout(t2); clearTimeout(t3); clearTimeout(stopAsk) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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
    const measureRoot = () => {
      const r = rootRef.current?.getBoundingClientRect()
      if (r) setRootSize((prev) => {
        const next = { w: Math.round(r.width), h: Math.round(r.height) }
        return prev.w === next.w && prev.h === next.h ? prev : next
      })
    }
    measure()
    measureRoot()
    const ro = new ResizeObserver(() => { measure(); measureRoot() })
    ro.observe(el)
    if (rootRef.current) ro.observe(rootRef.current)
    window.addEventListener('resize', measure)
    return () => { ro.disconnect(); window.removeEventListener('resize', measure) }
  }, [settingsOpen])

  // 浮层图层 / 网页层事件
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
        setTabs((ts) => ts.map((t) => (t.id === tid ? { ...t, url: e.payload.url } : t)))
        if (/music\.163\.com/.test(e.payload.url)) {
          // 登录后回到网易云页，自动同步真实歌单
          setTimeout(() => syncNetease(), 1500)
        }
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
        setTabs((ts) => ts.map((t) => (t.id === tid && t.url ? { ...t, title: e.payload.title } : t)))
      }))
      reg(await listen<{ url: string; title?: string; container?: Container }>('open-url', (e) => {
        // 页面内新窗口继承来源标签容器，不串容器；登录类弹窗只开一个
        const cont = e.payload.container
        if (/accounts\.google\.com|login\.microsoftonline\.com|music\.163\.com|music\.douyin\.com/.test(e.payload.url)) {
          openUnique(e.payload.url, e.payload.title, cont)
        } else openInNewTab(e.payload.url, e.payload.title, cont)
      }))
      reg(await listen<{ kind?: string }>('chrome-ready', (e) => {
        if (e.payload?.kind) {
          const first = !readyKinds.current.has(e.payload.kind)
          readyKinds.current.add(e.payload.kind)
          if (first) logBoot(`图层 ${e.payload.kind} 就绪`)
          const need = settingsRef.current.musicEnabled ? ['search', 'corner', 'music'] : ['search', 'corner']
          if (need.every((k) => readyKinds.current.has(k))) setLayerError(null)
        }
        broadcast(true)
      }))
      reg(await listen<{ url: string; title?: string; container?: Container }>('chrome-open', (e) => openSmart(e.payload.url, e.payload.title, e.payload.container)))
      reg(await listen<{ url: string; title?: string; container?: Container }>('chrome-open-new', (e) => openUnique(e.payload.url, e.payload.title, e.payload.container)))
      reg(await listen<MusicAction>('chrome-music', (e) => { musicAct(e.payload) }))
      reg(await listen('chrome-playlist-toggle', () => togglePlaylist()))
      reg(await listen('chrome-playlist-close', () => setPlaylistOpen(false)))
      reg(await listen<Partial<Settings>>('chrome-settings-patch', (e) => update(e.payload)))
      reg(await listen<{ pinned?: boolean }>('chrome-toggle-pin', (e) => {
        // 目标状态幂等设置：重复事件不会来回翻转抵消（点击没用根因之一）
        const pinned = typeof e.payload?.pinned === 'boolean' ? e.payload.pinned : !settingsRef.current.bookmarkPinned
        logBoot(`书签固定按钮：pinned=${pinned}`)
        update({ bookmarkPinned: pinned })
        if (pinned) keepBookmarks()
        else hideBookmarksNow()
      }))
      reg(await listen<{ page: string }>('chrome-open-settings', (e) => {
        setSettingsPage(e.payload.page)
        setSettingsOpen(true)
      }))
      reg(await listen('chrome-bookmark-show', () => {
        if (settings.bookmarkMode === 'auto' && !settings.bookmarkPinned) showBookmarksTemp()
      }))
      reg(await listen('chrome-bookmark-keep', () => keepBookmarks()))
      reg(await listen('chrome-bookmark-hide', () => {
        if (settings.bookmarkMode === 'auto' && !settings.bookmarkPinned && active?.url) hideBookmarksNow()
      }))
      reg(await listen<{ action: string }>('chrome-history', (e) => {
        invoke('content_history', { tabId: activeIdRef.current, action: e.payload.action, container: tabContainer(tabsRef.current.find((t) => t.id === activeIdRef.current) || blankTab()) }).catch(() => {})
      }))
      reg(await listen('chrome-clear-cache-reload', () => { clearCache(true) }))
      reg(await listen<{ action: 'min' | 'max' | 'close' }>('chrome-win', (e) => winAction(e.payload.action)))
      reg(await listen('chrome-notif-close', () => setNotif(null)))
      reg(await listen<{ label: string; kind: number; name: string }>('webview-crashed', (e) => {
        // ProcessFailed 原生事件：Rust 已按进程类型自动恢复，这里只提示
        setNotif({ title: '页面进程异常，已自动恢复', body: `${e.payload.name}（${e.payload.label}）。详情已写入设置→关于启动日志。` })
        setTimeout(() => setNotif(null), 8000)
      }))
      reg(await listen<{ kind: string; height: number; wide: boolean }>('chrome-size', (e) => {
        setHeights((prev) => (prev[e.payload.kind] === e.payload.height ? prev : { ...prev, [e.payload.kind]: e.payload.height }))
      }))
    })()
    return () => { cancelled = true; uns.forEach((u) => u()) }
  }, [activeId, active?.url, openInNewTab, openSmart, openUnique, musicAct, syncNetease, fetchAccount, togglePlaylist, clearCache, update, settings.bookmarkPinned, settings.bookmarkMode, broadcast, winAction])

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
      if (e.key === 'Escape') { setBmOpen(false); setNotif(null); setPlaylistOpen(false) }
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

  const cb: ChromeCallbacks = {
    openSmart,
    openNew: openUnique,
    updateSettings: update,
    togglePin: (pinned: boolean) => {
      update({ bookmarkPinned: pinned })
      if (pinned) keepBookmarks()
      else hideBookmarksNow()
    },
    openSettings: (page) => { setSettingsPage(page); setSettingsOpen(true) },
    showBookmarks: () => { if (settings.bookmarkMode === 'auto' && !settings.bookmarkPinned) showBookmarksTemp() },
    keepBookmarks,
    hideBookmarks: () => {
      if (settings.bookmarkMode === 'auto' && !settings.bookmarkPinned && active?.url) hideBookmarksNow()
    },
    history: (action) => {
      setPageLoading(action !== 'stop')
      if (inTauri) invoke('content_history', { tabId: activeIdRef.current, action, container: active ? tabContainer(active) : 'google' }).catch(() => setPageLoading(false))
    },
    clearCacheReload: () => { clearCache(true) },
    winAction,
    closeNotif: () => setNotif(null),
    reportHeight: (kind, height) => {
      setHeights((prev) => (prev[kind] === height ? prev : { ...prev, [kind]: height }))
    },
    musicAct: (a) => { musicAct(a) },
    togglePlaylist,
    closePlaylist: () => setPlaylistOpen(false),
  }

  const animClass = !settings.macAnim ? 'no-anim' : settings.reduceMotion ? 'reduce-motion' : ''
  const rootStyle = {} as React.CSSProperties
  const sidebarExpanded = settings.sidebarMode !== 'collapsed' || sidebarHover

  const winButtons = (
    <div className="flex shrink-0 items-center gap-2">
      {settings.winBtnStyle === 'mac' ? (
        ([['#ff5f57', '✕', 'close'], ['#febc2e', '−', 'min'], ['#28c840', '＋', 'max']] as const).map(([c, g, a]) => (
          <button key={a} onClick={() => winAction(a)}
            className="win-btn-mac flex size-[13px] items-center justify-center rounded-full text-[9px] text-black/60 shadow-sm"
            style={{ background: c }}><span className="glyph">{g}</span></button>
        ))
      ) : (
        ([['─', 'min'], ['▢', 'max'], ['✕', 'close']] as const).map(([g, a]) => (
          <button key={a} onClick={() => winAction(a)}
            className={`btn ${a === 'close' ? 'danger' : ''}`} style={{ width: 44 }}>{g}</button>
        ))
      )}
    </div>
  )

  const newTab = () => {
    const t = blankTab(containerOfEngine(settings.engine))
    setTabs((ts) => [...ts, t]); setActiveId(t.id); setSettingsOpen(false)
  }
  const dragWindow = async (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, .tab-row, input')) return
    if (inTauri) {
      const { getCurrentWindow } = await import('@tauri-apps/api/window')
      getCurrentWindow().startDragging().catch(() => {})
    }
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
      {/* 工具栏：搜索/右上角子图层浮在这一行（真机），预览内嵌渲染 */}
      <header className="flex h-[42px] shrink-0 items-center gap-2 px-3"
        onMouseDown={dragWindow}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button, input')) return
          winAction('max')
        }}
        onMouseEnter={() => { if (settings.bookmarkMode === 'auto' && !settings.bookmarkPinned && !isBlank) showBookmarksTemp() }}
      >
        {settings.winBtnPos === 'left' && winButtons}
        <div className="min-w-0 flex-1" />
        {!inTauri && (
          <div className="absolute top-0 left-1/2 z-20 w-[888px] max-w-[calc(100%-460px)] -translate-x-1/2" style={{ height: heights.search }}>
            <SearchChrome state={chromeState} cb={cb} />
          </div>
        )}
        {!inTauri && (
          <div className="absolute top-0 right-2 z-20" style={{ height: heights.corner, width: settings.winBtnPos === 'right' ? (settings.winBtnStyle === 'windows' ? 470 : 380) : 300 }}>
            <CornerChrome state={chromeState} cb={cb} />
          </div>
        )}
      </header>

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

        {/* 主面板岛：白色网页占满，访问资料唯一主角 */}
        <main className="relative min-w-0 flex-1">
          <div ref={stageRef} className="relative h-full w-full overflow-hidden border" style={{ borderRadius: '18px 18px 0 0', background: 'var(--panel-solid)', borderColor: 'var(--border)' }}
            >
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

            {!inTauri && bookmarkVisible && (
              <div className="absolute top-0 right-0 left-0 z-20" style={{ height: heights.bookmark }}>
                <BookmarkChrome state={chromeState} cb={cb} />
              </div>
            )}
          </div>

          {cacheBanner && (
            <div className="anim-fade absolute top-4 left-1/2 z-40 flex max-w-[640px] -translate-x-1/2 items-center gap-3 rounded-xl px-5 py-3 text-sm shadow-xl"
              style={{ background: 'var(--text)', color: 'var(--panel-solid)' }}>
              <span>网页缓存已达 {cacheBytes !== null ? fmtBytes(cacheBytes) : ''}，超过 1 GB，清理可避免卡顿崩溃。只清缓存，不清登录状态。</span>
              <button className="shrink-0 rounded-lg px-3 py-1.5 font-semibold"
                style={{ background: 'var(--panel-solid)', color: 'var(--text)' }}
                onClick={() => { setCacheBanner(false); setSettingsPage('隐私'); setSettingsOpen(true) }}>去清理</button>
              <button className="shrink-0" onClick={() => setCacheBanner(false)}>知道了</button>
            </div>
          )}
          {layerError && (
            <div className="anim-fade absolute top-4 left-1/2 z-40 flex max-w-[640px] -translate-x-1/2 items-center gap-3 rounded-xl px-5 py-3 text-sm shadow-xl"
              style={{ background: '#b42318', color: '#fff' }}>
              <span>{layerError}</span>
              <button className="shrink-0 rounded-lg bg-white px-3 py-1.5 font-semibold text-black"
                onClick={() => {
                  setLayerError(null)
                  readyKinds.current.clear()
                  lastLayout.current = ''
                  if (inTauri) invoke('reload_chrome_layers', { kinds: null }).catch(() => {})
                  logBoot('用户点重试：重载图层')
                  setTimeout(() => {
                    const missing = (settings.musicEnabled ? ['search', 'corner', 'music'] : ['search', 'corner']).filter((k) => !readyKinds.current.has(k))
                    if (missing.length) setLayerError(`图层仍未恢复（${missing.join('、')}），请把设置→关于的启动日志发给开发者。`)
                  }, 8000)
                }}>重试</button>
            </div>
          )}
          {navError && (
            <div className="anim-fade absolute bottom-4 left-1/2 z-40 max-w-[640px] -translate-x-1/2 rounded-xl px-5 py-3 text-sm shadow-xl"
              style={{ background: 'var(--text)', color: 'var(--panel-solid)' }}>
              {navError}
            </div>
          )}
        </main>
      </div>

      {/* 底部状态栏：音乐子图层浮在这一行（默认不开启） */}
      {settings.musicEnabled && <footer className="h-[40px] shrink-0" onMouseDown={dragWindow} />}
      {!inTauri && settings.musicEnabled && (
        <>
          {playlistOpen && (
            <div className="absolute bottom-[40px] left-0 z-20" style={{ width: 428, height: 460 }}>
              <PlaylistPanel settings={settings} music={music} playlistOpen={playlistOpen}
                act={cb.musicAct} togglePlaylist={cb.togglePlaylist}
                closePlaylist={cb.closePlaylist} openUnique={openUnique} />
            </div>
          )}
          <div className="absolute right-0 bottom-0 left-0 z-20" style={{ height: 40 }}>
            <MusicBar settings={settings} music={music} playlistOpen={playlistOpen}
              act={cb.musicAct} togglePlaylist={cb.togglePlaylist}
              closePlaylist={cb.closePlaylist} openUnique={openUnique} />
          </div>
        </>
      )}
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
          <Card title="书签行" desc="只展示一个浏览器的一行，点行首的 G / M 图标切换。显示时拉开横贯整行，浮在网页上，不缩小页面。">
            <Row title="显示模式" desc="自动隐藏：平时藏起，鼠标移到顶部、点标签按钮或按 Ctrl+Shift+B 时拉开，移开收起；新标签页自动显示">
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
          <Card title="音乐">
            <Row title="音乐组件" desc="开启：底部状态栏一行歌词+歌单入口，默认不播放、点播放才开始。关闭：状态栏和歌单入口消失，主面板向下占满不留空白"><Switch on={s.musicEnabled} onChange={(v) => update({ musicEnabled: v })} /></Row>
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
          <Card title="缓存" desc="网页缓存太多会卡顿甚至崩溃。清理只删网页缓存和临时文件，不清登录状态、书签、歌单和设置。超过 1 GB 时启动会提示清理。刷新按钮长按或右键可清缓存并刷新当前页。">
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
                  不清登录状态、书签、歌单和设置，清理后网站首次打开会稍慢一点。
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
          <Card title="混流 HunFlow" desc="JetBrains 岛屿风格的极简标签页软件：主面板访问资料，左侧标签，书签单行切换，音乐默认不开启。">
            <Row title="版本"><span className="mono text-sm">v{APP_VERSION}</span></Row>
            <Row title="名字" desc="混流 HunFlow，以混屿的「混」起名"><span /></Row>
            <Row title="归属"><span className="text-sm">© 2026 混屿工作室 · chuxians</span></Row>
            <Row title="说明" desc="个人开源项目，完全免费。收费卖本工具的一律是骗子，请只从官方仓库下载。"><span /></Row>
          </Card>
          <Card title="启动日志" desc="图层就绪与启动耗时分段记录，出问题时复制发给开发者定位。">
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
