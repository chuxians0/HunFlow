import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  emitTo, inTauri, invoke, loadSettings, saveSettings,
  type Bookmarks, type ChromeState, type Settings, type Tab,
} from './shared'
import { Favicon, hostOf } from './Favicon'
import { BookmarkChrome, CornerChrome, SearchChrome, type ChromeCallbacks } from './chrome'
import MusicWidget from './MusicWidget'

// v0.1.4 一个整体液态玻璃，不分区：
// 左侧标签融合在外壳里，白色网页面板占满高度、大小永不变；
// 搜索/书签/右上角/音乐是浮在网页上的玻璃浮层（主窗口内透明子图层），
// 不占布局高度、不推挤不缩小页面。独立覆盖层窗口路线已彻底删除。

const uid = () => Math.random().toString(36).slice(2, 9)
const blankTab = (): Tab => ({ id: uid(), title: '新标签页', url: '', pinned: false })

export default function App() {
  const [settings, setSettings] = useState<Settings>(loadSettings)
  const [tabs, setTabs] = useState<Tab[]>(() => {
    const s = loadSettings()
    if (s.restoreTabs) {
      try {
        const saved = JSON.parse(localStorage.getItem('hunflow-tabs') || '[]') as Tab[]
        if (saved.length) return saved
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
  const [stage, setStage] = useState({ x: 246, y: 14, w: 800, h: 600 })
  const [heights, setHeights] = useState<Record<string, number>>({ search: 72, bookmark: 72, corner: 72, music: 84 })
  const [musicWide, setMusicWide] = useState(false)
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
    invoke<Bookmarks>('read_bookmarks').then(setBookmarks).catch((e) =>
      setBookmarks({ chrome: [], edge: [], notes: [`读取书签失败：${e}`] }))
  }, [])

  const navigate = useCallback((tabId: string, url: string, title?: string) => {
    setTabs((ts) => ts.map((t) => (t.id === tabId ? { ...t, url, title: title || hostOf(url) } : t)))
    setActiveId(tabId)
    setSettingsOpen(false)
    if (inTauri) invoke('content_navigate', { url }).then(() => setNavError(null)).catch((e) => {
      setNavError(`程序内打开失败：${e}。已停留在程序内，不会跳转外部浏览器。`)
      setTimeout(() => setNavError(null), 6000)
    })
  }, [])

  const openInNewTab = useCallback((url: string, title?: string) => {
    const t = blankTab()
    setTabs((ts) => [...ts, t])
    setTimeout(() => navigate(t.id, url, title), 0)
  }, [navigate])

  // 点书签/搜索新开标签，不刷新覆盖当前网站；当前是空白标签时复用
  const openSmart = useCallback((url: string, title?: string) => {
    if (!active?.url) navigate(active.id, url, title)
    else openInNewTab(url, title)
  }, [active, navigate, openInNewTab])

  const switchTab = useCallback((t: Tab) => {
    setActiveId(t.id)
    setSettingsOpen(false)
    if (t.url && inTauri) invoke('content_navigate', { url: t.url }).catch((e) => setNavError(`程序内打开失败：${e}`))
  }, [])

  const closeTab = (id: string) => {
    setTabs((ts) => {
      const next = ts.filter((t) => t.id !== id)
      if (!next.length) { const t = blankTab(); setActiveId(t.id); return [t] }
      if (id === activeId) {
        setActiveId(next[0].id)
        if (next[0].url && inTauri) invoke('content_navigate', { url: next[0].url }).catch((e) => setNavError(`程序内打开失败：${e}`))
      }
      return next
    })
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
  const bookmarkVisible = !settingsOpen && heights.search <= 72 && settings.bookmarkRows !== 'hidden' &&
    (settings.bookmarkPinned || settings.bookmarkMode === 'always' ||
      (settings.bookmarkMode === 'auto' && (bmOpen || isBlank)))

  const chromeState: ChromeState = useMemo(() => ({
    settings,
    bookmarks,
    activeUrl: active?.url || '',
    recent: tabs,
    notif,
  }), [settings, bookmarks, active?.url, tabs, notif])

  // 广播共享状态给四个浮层图层（去重，静止不重复发）
  const lastBroadcast = useRef('')
  const broadcast = useCallback((force = false) => {
    if (!inTauri) return
    const json = JSON.stringify(chromeState)
    if (!force && json === lastBroadcast.current) return
    lastBroadcast.current = json
    for (const label of ['search', 'bookmark', 'corner', 'music']) {
      emitTo(label, 'chrome-state', chromeState)
    }
  }, [chromeState])
  useEffect(() => { broadcast() }, [broadcast])

  // 浮层图层布局：白色面板大小永不变，浮层矩形紧贴组件本身。
  // 边界变化才调用 Rust，静止零调用。
  const lastLayout = useRef('')
  useEffect(() => {
    if (!inTauri) return
    const searchW = Math.min(700, Math.max(420, stage.w - 560))
    const musicW = musicWide ? stage.w - 36 : Math.min(920, stage.w - 36)
    const rects: Record<string, { x: number; y: number; width: number; height: number; visible: boolean }> = {
      content: {
        x: stage.x, y: stage.y, width: stage.w, height: stage.h,
        visible: !settingsOpen && !!active?.url,
      },
      search: {
        x: stage.x + (stage.w - searchW) / 2, y: stage.y,
        width: searchW, height: heights.search, visible: !settingsOpen,
      },
      bookmark: {
        x: stage.x + 18, y: stage.y + 66,
        width: stage.w - 36, height: heights.bookmark, visible: bookmarkVisible,
      },
      corner: {
        x: stage.x + stage.w - 392, y: stage.y,
        width: 392, height: heights.corner, visible: !settingsOpen,
      },
      music: {
        x: stage.x + (stage.w - musicW) / 2,
        y: stage.y + stage.h - heights.music,
        width: musicW, height: heights.music,
        visible: !settingsOpen && settings.musicEnabled,
      },
    }
    const json = JSON.stringify(rects)
    if (json === lastLayout.current) return
    lastLayout.current = json
    for (const [label, r] of Object.entries(rects)) {
      invoke('webview_set_bounds', { label, ...r }).catch(() => {})
    }
  }, [stage, heights, musicWide, settingsOpen, active?.url, bookmarkVisible, settings.musicEnabled])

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

  // 浮层图层 / 网页层事件
  useEffect(() => {
    if (!inTauri) return
    const uns: (() => void)[] = []
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      uns.push(await listen<{ url: string }>('content-url', (e) => {
        setTabs((ts) => ts.map((t) => (t.id === activeId ? { ...t, url: e.payload.url } : t)))
      }))
      uns.push(await listen<{ title: string }>('content-title', (e) => {
        setTabs((ts) => ts.map((t) => (t.id === activeId && t.url ? { ...t, title: e.payload.title } : t)))
      }))
      uns.push(await listen<{ url: string; title?: string }>('open-url', (e) => openInNewTab(e.payload.url, e.payload.title)))
      uns.push(await listen('chrome-ready', () => broadcast(true)))
      uns.push(await listen<{ url: string; title?: string }>('chrome-open', (e) => openSmart(e.payload.url, e.payload.title)))
      uns.push(await listen<{ url: string; title?: string }>('chrome-open-new', (e) => openInNewTab(e.payload.url, e.payload.title)))
      uns.push(await listen<Partial<Settings>>('chrome-settings-patch', (e) => update(e.payload)))
      uns.push(await listen('chrome-toggle-pin', () => {
        update({ bookmarkPinned: !settings.bookmarkPinned })
        if (!settings.bookmarkPinned) setBmOpen(true)
      }))
      uns.push(await listen<{ page: string }>('chrome-open-settings', (e) => {
        setSettingsPage(e.payload.page)
        setSettingsOpen(true)
      }))
      uns.push(await listen('chrome-bookmark-show', () => {
        if (settings.bookmarkMode === 'auto') setBmOpen(true)
      }))
      uns.push(await listen('chrome-bookmark-hide', () => {
        if (settings.bookmarkMode === 'auto' && !settings.bookmarkPinned && active?.url) setBmOpen(false)
      }))
      uns.push(await listen<{ action: string }>('chrome-history', (e) => {
        invoke('content_history', { action: e.payload.action }).catch(() => {})
      }))
      uns.push(await listen<{ action: 'min' | 'max' | 'close' }>('chrome-win', (e) => winAction(e.payload.action)))
      uns.push(await listen('chrome-notif-close', () => setNotif(null)))
      uns.push(await listen<{ kind: string; height: number; wide: boolean }>('chrome-size', (e) => {
        setHeights((prev) => (prev[e.payload.kind] === e.payload.height ? prev : { ...prev, [e.payload.kind]: e.payload.height }))
        if (e.payload.kind === 'music') setMusicWide(e.payload.wide)
      }))
    })()
    return () => uns.forEach((u) => u())
  }, [activeId, active?.url, openInNewTab, openSmart, update, settings.bookmarkPinned, settings.bookmarkMode, broadcast, winAction])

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
        const t = blankTab()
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
    openNew: openInNewTab,
    updateSettings: update,
    togglePin: () => {
      update({ bookmarkPinned: !settings.bookmarkPinned })
      if (!settings.bookmarkPinned) setBmOpen(true)
    },
    openSettings: (page) => { setSettingsPage(page); setSettingsOpen(true) },
    showBookmarks: () => { if (settings.bookmarkMode === 'auto') setBmOpen(true) },
    hideBookmarks: () => {
      if (settings.bookmarkMode === 'auto' && !settings.bookmarkPinned && active?.url) setBmOpen(false)
    },
    history: (action) => { if (inTauri) invoke('content_history', { action }).catch(() => {}) },
    winAction,
    closeNotif: () => setNotif(null),
    reportHeight: (kind, height, wide) => {
      setHeights((prev) => (prev[kind] === height ? prev : { ...prev, [kind]: height }))
      if (kind === 'music') setMusicWide(!!wide)
    },
  }

  const animClass = !settings.macAnim ? 'no-anim' : settings.reduceMotion ? 'reduce-motion' : ''
  const rootStyle = {
    '--glass-alpha': String(0.62 + settings.glassIntensity * 0.28),
    '--anim-dur': `${0.38 / settings.animSpeed}s`,
  } as React.CSSProperties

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
            className={`glass flex h-8 w-11 items-center justify-center rounded-full text-[13px] text-neutral-600 ${a === 'close' ? 'hover:bg-red-500 hover:text-white' : ''}`}>{g}</button>
        ))
      )}
    </div>
  )

  const tabRow = (t: Tab) => (
    <div
      key={t.id}
      onClick={() => switchTab(t)}
      className={`tab-row group flex items-center gap-2.5 rounded-2xl px-3 py-[11px] text-[13.5px] ${t.id === activeId && !settingsOpen
        ? 'active glass font-bold text-neutral-900'
        : 'border border-transparent text-neutral-700 hover:bg-white/50'}`}
    >
      {t.url
        ? <span className="flex size-[27px] shrink-0 items-center justify-center rounded-lg border border-white/95 bg-white/90 shadow-sm"><Favicon url={t.url} size={17} /></span>
        : <span className="flex size-[27px] shrink-0 items-center justify-center rounded-lg border border-white/95 bg-white/90 text-[11px] font-bold shadow-sm">＋</span>}
      <span className="min-w-0 flex-1 truncate">{t.title}</span>
      {t.pinned
        ? <button title="取消固定" onClick={(e) => { e.stopPropagation(); setTabs((ts) => ts.map((x) => (x.id === t.id ? { ...x, pinned: false } : x))) }} className="shrink-0 text-[11px]">📌</button>
        : (
          <span className="tab-actions flex shrink-0 items-center gap-0.5">
            <button title="固定" onClick={(e) => { e.stopPropagation(); setTabs((ts) => ts.map((x) => (x.id === t.id ? { ...x, pinned: true } : x))) }}
              className="rounded px-1 text-[11px] text-neutral-400 hover:text-neutral-900">📌</button>
            <button title="关闭" onClick={(e) => { e.stopPropagation(); closeTab(t.id) }}
              className="rounded px-1 text-sm text-neutral-400 hover:text-neutral-900">×</button>
          </span>
        )}
    </div>
  )

  return (
    <div className={`shell-bg relative flex h-full overflow-hidden ${animClass}`} style={rootStyle}>
      {/* 左侧标签：融合进整体，无卡片边框，下面留白 */}
      <aside className="relative flex w-[232px] shrink-0 flex-col px-4 pt-6 pb-5"
        onMouseDown={async (e) => {
          if ((e.target as HTMLElement).closest('button, .tab-row')) return
          if (inTauri) {
            const { getCurrentWindow } = await import('@tauri-apps/api/window')
            getCurrentWindow().startDragging().catch(() => {})
          }
        }}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button, .tab-row')) return
          winAction('max')
        }}
        onMouseEnter={() => { if (settings.bookmarkMode === 'auto' && !isBlank) setBmOpen(true) }}
      >
        {settings.winBtnPos === 'left' && <div className="px-2 pb-5">{winButtons}</div>}
        <div className="flex items-center justify-between px-3 pb-4">
          <span className="text-[13.5px] font-semibold text-neutral-700">标签页</span>
          <button
            title="新建标签页（Ctrl+T）"
            onClick={() => { const t = blankTab(); setTabs((ts) => [...ts, t]); setActiveId(t.id); setSettingsOpen(false) }}
            className="text-lg leading-none text-neutral-400 hover:text-neutral-900"
          >＋</button>
        </div>
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          {tabs.filter((t) => t.pinned).map(tabRow)}
          {tabs.some((t) => t.pinned) && tabs.some((t) => !t.pinned) && <div className="h-3" />}
          {tabs.filter((t) => !t.pinned).map(tabRow)}
        </div>
        <button
          onClick={() => { const t = blankTab(); setTabs((ts) => [...ts, t]); setActiveId(t.id); setSettingsOpen(false) }}
          className="mt-4 flex h-[42px] shrink-0 items-center justify-center gap-2 rounded-full border border-dashed border-neutral-400/50 bg-white/40 text-[13px] text-neutral-500 hover:bg-white/70 hover:text-neutral-900"
        >＋ 新标签页</button>
        <button
          onClick={() => setSettingsOpen((v) => !v)}
          className={`mt-2.5 flex h-[42px] shrink-0 items-center justify-center gap-2 rounded-full text-[13px] ${settingsOpen ? 'bg-neutral-900 font-semibold text-white shadow-lg' : 'glass text-neutral-600 hover:text-neutral-900'}`}
        >⚙ 设置</button>
      </aside>

      {/* 主面板：白色网页占满高度，大小永不变 */}
      <main className="relative min-w-0 flex-1 py-[14px] pr-[14px]">
        <div ref={stageRef} className="relative h-full w-full overflow-hidden rounded-[22px] bg-white shadow-[0_10px_36px_rgba(31,45,74,.10)]">
          {settingsOpen ? (
            <SettingsPage
              settings={settings} update={update} page={settingsPage} setPage={setSettingsPage}
              bookmarks={bookmarks}
              openUrl={(url, title) => openInNewTab(url, title)}
              previewNotif={() => {
                setSettingsOpen(false)
                setNotif({ title: '通知样式预览', body: '这是一条预览通知。真实邮件检测尚未接通，待真机验证。' })
                setTimeout(() => setNotif(null), settings.notifDuration * 1000)
              }}
            />
          ) : isBlank ? (
            <div className="anim-fade flex h-full flex-col items-center justify-center px-8 text-center">
              <div className="flex size-14 items-center justify-center rounded-full bg-neutral-900 text-2xl text-white shadow-lg">＋</div>
              <h1 className="mt-6 text-[26px] font-semibold">新标签页</h1>
              <p className="mt-2.5 text-[15px] text-neutral-400">在上面搜索，或从书签里选。网站直接在程序里打开，不跳转 Chrome / Edge。</p>
            </div>
          ) : !inTauri ? (
            <div className="flex h-full flex-col items-center justify-center px-8 text-center">
              <p className="mono text-sm text-neutral-500">{active.url}</p>
              <p className="mt-2 text-sm text-neutral-400">网页预览环境无法内嵌打开，装到电脑上后在这里直接显示网站。</p>
            </div>
          ) : null}

          {/* 网页预览环境：浮层内嵌渲染同一套组件（真机走子图层） */}
          {!inTauri && !settingsOpen && (
            <>
              <div className="absolute top-0 left-1/2 z-20 w-[700px] max-w-[calc(100%-560px)] -translate-x-1/2" style={{ height: heights.search }}>
                <SearchChrome state={chromeState} cb={cb} />
              </div>
              {bookmarkVisible && (
                <div className="absolute top-[66px] right-[18px] left-[18px] z-20" style={{ height: heights.bookmark }}>
                  <BookmarkChrome state={chromeState} cb={cb} />
                </div>
              )}
              <div className="absolute top-0 right-0 z-20 w-[392px]" style={{ height: heights.corner }}>
                <CornerChrome state={chromeState} cb={cb} />
              </div>
              {settings.musicEnabled && (
                <div className="absolute right-0 bottom-0 left-0 z-20" style={{ height: heights.music }}>
                  <MusicWidget settings={settings} openUrl={openInNewTab}
                    onLayout={(h, wide) => cb.reportHeight('music', h, wide)} />
                </div>
              )}
            </>
          )}
        </div>

        {navError && (
          <div className="anim-fade absolute bottom-8 left-1/2 z-40 max-w-[640px] -translate-x-1/2 rounded-2xl bg-neutral-900 px-5 py-3 text-sm text-white shadow-xl">
            {navError}
          </div>
        )}
      </main>
    </div>
  )
}

function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex w-fit flex-wrap gap-1 rounded-full border border-white/80 bg-white/50 p-1">
      {options.map(([k, label]) => (
        <button key={k} onClick={() => onChange(k)}
          className={`rounded-full px-5 py-2 text-sm ${value === k ? 'bg-neutral-900 font-semibold text-white shadow' : 'text-neutral-500 hover:text-neutral-900'}`}>{label}</button>
      ))}
    </div>
  )
}
function Switch({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button onClick={() => onChange(!on)} className={`relative h-[30px] w-[52px] shrink-0 rounded-full transition-colors ${on ? 'bg-neutral-900' : 'bg-neutral-300'}`}>
      <span className="absolute top-[3px] size-6 rounded-full bg-white shadow transition-all" style={{ left: on ? 25 : 3 }} />
    </button>
  )
}
function Row({ title, desc, children }: { title: string; desc?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-6 border-b border-neutral-900/5 py-4 last:border-0">
      <div className="min-w-0 flex-1">
        <div className="text-[15px]">{title}</div>
        {desc && <div className="mt-0.5 text-[13px] leading-relaxed text-neutral-400">{desc}</div>}
      </div>
      {children}
    </div>
  )
}
function Card({ title, desc, children }: { title: string; desc?: string; children: React.ReactNode }) {
  return (
    <section className="glass mb-5 rounded-[24px] px-7 py-5">
      <h3 className="text-[17px] font-semibold">{title}</h3>
      {desc && <p className="mt-1.5 text-sm leading-relaxed text-neutral-500">{desc}</p>}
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
  openUrl: (url: string, title: string) => void
  previewNotif: () => void
}) {
  const { settings: s, update, page, setPage } = props
  const pages = ['通用', '账号与同步', '展示', '外观', '通知', '隐私', '快捷键', '关于']
  return (
    <div className="shell-bg scroll-thin h-full overflow-y-auto px-12 py-9">
      <div className="mx-auto max-w-[880px]">
        <h1 className="text-[30px] font-semibold">设置</h1>
        <div className="mt-5 mb-7 flex flex-wrap gap-1.5">
          {pages.map((p) => (
            <button key={p} onClick={() => setPage(p)}
              className={`rounded-full px-5 py-2 text-sm ${page === p ? 'bg-neutral-900 font-semibold text-white shadow-lg' : 'glass text-neutral-600 hover:text-neutral-900'}`}>
              {p}
            </button>
          ))}
        </div>
        <h2 className="mb-5 text-[22px] font-semibold">{page}</h2>

        {page === '通用' && <>
          <Card title="搜索引擎" desc="在顶部搜索胶囊输入关键词时用哪个搜索。也可以直接点胶囊右边的 Google / Bing 切换。">
            <div className="py-3"><Seg value={s.engine} onChange={(v) => update({ engine: v })} options={[['google', 'Google（Chrome）'], ['bing', 'Bing（Edge）']]} /></div>
          </Card>
          <Card title="账号头像与名字" desc="登录 Google 或 Microsoft 后自动获取头像和名字，显示在右上角。自动获取尚未接通，待真机验证；现在右上角显示「未登录」占位。">
            <Row title="自动获取头像与名字" desc="账号改名或换头像后，这里跟着更新（待验证）"><Switch on={s.autoFetchProfile} onChange={(v) => update({ autoFetchProfile: v })} /></Row>
            <Row title="在右上角显示名字" desc="关掉后只显示头像"><Switch on={s.showAccountName} onChange={(v) => update({ showAccountName: v })} /></Row>
          </Card>
          <Card title="启动">
            <Row title="恢复上次的标签页" desc="重新打开程序时，把上次的标签页带回来"><Switch on={s.restoreTabs} onChange={(v) => update({ restoreTabs: v })} /></Row>
          </Card>
        </>}

        {page === '账号与同步' && <>
          <Card title="Google 账号" desc="在程序内打开 Google 登录页，登录状态保存在程序里，之后打开其他网站可直接用 Google 账号登录，不跳转 Chrome。Google 是否拦截内嵌 WebView 登录，待真机验证。">
            <div className="py-3">
              <button onClick={() => props.openUrl('https://accounts.google.com/', 'Google 登录')} className="rounded-full bg-neutral-900 px-6 py-2.5 text-sm font-semibold text-white shadow">在程序内登录 Google</button>
            </div>
            <Row title="同步书签" desc="当前版本读取本机 Chrome 的书签文件显示；账号云同步待验证"><Switch on={s.syncBookmarks} onChange={(v) => update({ syncBookmarks: v })} /></Row>
            <Row title="同步标签页" desc="待验证，尚未接通"><Switch on={s.syncTabs} onChange={(v) => update({ syncTabs: v })} /></Row>
            <Row title="同步历史记录" desc="待验证，尚未接通"><Switch on={s.syncHistory} onChange={(v) => update({ syncHistory: v })} /></Row>
          </Card>
          <Card title="Microsoft 账号" desc="在程序内打开 Microsoft 登录页，登录状态保存在程序里，不跳转 Edge。">
            <div className="py-3">
              <button onClick={() => props.openUrl('https://login.microsoftonline.com/', 'Microsoft 登录')} className="rounded-full border border-neutral-300 bg-white/70 px-6 py-2.5 text-sm font-semibold">在程序内登录 Microsoft</button>
            </div>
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
            {(props.bookmarks?.notes || []).map((n, i) => <p key={i} className="py-1 text-[13px] text-neutral-400">{n}</p>)}
          </Card>
          <Card title="音乐">
            <Row title="显示音乐胶囊" desc="底部液态玻璃胶囊，只显歌词，悬停出控制；歌单左侧浮出 5 首、展开 10 首"><Switch on={s.musicEnabled} onChange={(v) => update({ musicEnabled: v })} /></Row>
            <Row title="液态玻璃强度" desc="往右更透、往左更实，文字始终看得清">
              <input type="range" min={0} max={1} step={0.05} value={s.glassIntensity} onChange={(e) => update({ glassIntensity: Number(e.target.value) })} className="w-44 accent-neutral-900" />
            </Row>
          </Card>
        </>}

        {page === '外观' && <>
          <Card title="窗口按钮">
            <Row title="按钮位置"><Seg value={s.winBtnPos} onChange={(v) => update({ winBtnPos: v })} options={[['left', '左侧'], ['right', '右侧']]} /></Row>
            <Row title="按钮样式"><Seg value={s.winBtnStyle} onChange={(v) => update({ winBtnStyle: v })} options={[['mac', 'Mac 样式'], ['windows', 'Windows 样式']]} /></Row>
          </Card>
          <Card title="动画" desc="交互动画接近 macOS：弹性展开、书签拉开、滑入滑出。">
            <Row title="接近 macOS 的动画"><Switch on={s.macAnim} onChange={(v) => update({ macAnim: v })} /></Row>
            <Row title="动画速度">
              <input type="range" min={0.5} max={1.5} step={0.1} value={s.animSpeed} onChange={(e) => update({ animSpeed: Number(e.target.value) })} className="w-44 accent-neutral-900" />
            </Row>
            <Row title="减少动态" desc="动画退回简单的淡入淡出"><Switch on={s.reduceMotion} onChange={(v) => update({ reduceMotion: v })} /></Row>
          </Card>
          <Card title="主题">
            <Row title="主题" desc="整体液态玻璃外壳，白色网页面板"><Seg value={s.theme} onChange={() => {}} options={[['white', '液态玻璃']]} /></Row>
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
              <input type="range" min={3} max={20} step={1} value={s.notifDuration} onChange={(e) => update({ notifDuration: Number(e.target.value) })} className="w-44 accent-neutral-900" />
            </Row>
            <Row title="免打扰" desc="这个时间段内不弹通知">
              <span className="flex items-center gap-2">
                <input type="time" value={s.dndStart} onChange={(e) => update({ dndStart: e.target.value })} className="mono rounded-lg border border-neutral-200 bg-white/70 px-2 py-1 text-sm" />
                <span className="text-neutral-300">–</span>
                <input type="time" value={s.dndEnd} onChange={(e) => update({ dndEnd: e.target.value })} className="mono rounded-lg border border-neutral-200 bg-white/70 px-2 py-1 text-sm" />
                <Switch on={s.dndEnabled} onChange={(v) => update({ dndEnabled: v })} />
              </span>
            </Row>
            <div className="py-3">
              <button onClick={props.previewNotif} className="rounded-full bg-neutral-900 px-6 py-2.5 text-sm font-semibold text-white shadow">预览通知样式</button>
            </div>
          </Card>
        </>}

        {page === '隐私' && <>
          <Card title="数据都在本机" desc="书签直接读本机 Chrome / Edge 的文件；网站登录状态存在程序自己的数据目录；设置和标签页存在本机。程序不上传你的浏览数据。">
            <Row title="保存网站登录状态" desc="关掉后每次打开都要重新登录（重启程序后生效）"><Switch on={s.saveLoginState} onChange={(v) => update({ saveLoginState: v })} /></Row>
          </Card>
        </>}

        {page === '快捷键' && <>
          <Card title="快捷键">
            {[
              ['显示 / 隐藏书签行', 'Ctrl + Shift + B'],
              ['新建标签页', 'Ctrl + T'],
              ['切换到下一个标签页', 'Ctrl + Tab'],
              ['收起浮层', 'Esc'],
            ].map(([k, v]) => (
              <Row key={k} title={k}><span className="mono rounded-lg border border-neutral-200 bg-white/70 px-3 py-1 text-[13px]">{v}</span></Row>
            ))}
          </Card>
        </>}

        {page === '关于' && <>
          <Card title="混流 HunFlow" desc="一个整体液态玻璃的极简标签页软件：主面板访问资料，搜索、书签、音乐都是浮层。">
            <Row title="版本"><span className="mono text-sm">v0.1.4</span></Row>
            <Row title="名字" desc="混流 HunFlow，以混屿的「混」起名"><span /></Row>
            <Row title="归属"><span className="text-sm">© 2026 混屿工作室 · chuxians</span></Row>
            <Row title="说明" desc="个人开源项目，完全免费。收费卖本工具的一律是骗子，请只从官方仓库下载。"><span /></Row>
          </Card>
        </>}
      </div>
    </div>
  )
}
