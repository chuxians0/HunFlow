import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { inTauri, invoke, loadSettings, saveSettings, type Settings } from './shared'
import { Favicon, hostOf } from './Favicon'

type Tab = { id: string; title: string; url: string; pinned: boolean }
type BmNode = { name: string; url?: string; children?: BmNode[] }
type Bookmarks = { chrome: BmNode[]; edge: BmNode[]; notes: string[] }

const uid = () => Math.random().toString(36).slice(2, 9)
const blankTab = (): Tab => ({ id: uid(), title: '新标签页', url: '', pinned: false })
const faviconLetter = (t: Tab) => (t.url ? hostOf(t.url).replace(/^www\./, '')[0]?.toUpperCase() : '＋')

function toUrl(input: string, engine: Settings['engine']): string {
  const s = input.trim()
  if (/^https?:\/\//i.test(s)) return s
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(s) && !s.includes(' ')) return `https://${s}`
  return engine === 'google'
    ? `https://www.google.com/search?q=${encodeURIComponent(s)}`
    : `https://www.bing.com/search?q=${encodeURIComponent(s)}`
}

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
  const [address, setAddress] = useState('')
  const [editing, setEditing] = useState(false)
  const [bmOpen, setBmOpen] = useState(false)
  const [bookmarks, setBookmarks] = useState<Bookmarks | null>(null)
  const [openFolder, setOpenFolder] = useState<{ key: string; node: BmNode; x: number } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(() => new URLSearchParams(location.search).has('settings'))
  const [settingsPage, setSettingsPage] = useState(() => new URLSearchParams(location.search).get('settings') || '通用')
  const [notif, setNotif] = useState<null | { title: string; body: string }>(null)
  const [navError, setNavError] = useState<string | null>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const active = tabs.find((t) => t.id === activeId) || tabs[0]
  const isBlank = !active?.url

  const update = useCallback((patch: Partial<Settings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch }
      saveSettings(next)
      return next
    })
  }, [])

  const emitTo = useCallback(async (target: string, event: string, payload: unknown) => {
    if (!inTauri) return
    const { emitTo } = await import('@tauri-apps/api/event')
    emitTo(target, event, payload).catch(() => {})
  }, [])

  // 设置变化同步给音乐覆盖层；主窗口尺寸同步给它算拖动边界
  useEffect(() => { emitTo('music', 'settings-changed', settings) }, [settings, emitTo])
  useEffect(() => {
    // 尺寸没变不重复发，免得音乐层重算位置再上报、互相触发重绘
    let last = ''
    const send = () => {
      const key = `${window.innerWidth}x${window.innerHeight}`
      if (key === last) return
      last = key
      emitTo('music', 'main-size', { w: window.innerWidth, h: window.innerHeight })
    }
    send()
    window.addEventListener('resize', send)
    return () => window.removeEventListener('resize', send)
  }, [emitTo])

  useEffect(() => {
    localStorage.setItem('hunflow-tabs', JSON.stringify(tabs))
  }, [tabs])

  useEffect(() => {
    if (!editing) setAddress(active?.url || '')
  }, [active?.url, editing])

  // 读取本机 Chrome / Edge 书签文件（真实数据，读不到如实空状态）
  useEffect(() => {
    if (!inTauri) { setBookmarks({ chrome: [], edge: [], notes: ['网页预览环境读不到本机书签，装到电脑上后自动读取 Chrome / Edge 的收藏。'] }); return }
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

  // 打开书签/搜索的规则：新开一个标签页，绝不刷新覆盖当前网站；
  // 只有当前就是空白新标签页时才直接用它，免得留一堆空标签。
  const openSmart = useCallback((url: string, title?: string) => {
    if (!active?.url) navigate(active.id, url, title)
    else openInNewTab(url, title)
  }, [active, navigate, openInNewTab])

  // 程序内子 WebView 跟随中间区域；设置页 / 新标签页时必须隐藏。
  // v0.1.2 的 bug：设置打开时中间区域已卸载、ref 为空就提前 return，
  // 隐藏命令根本没发出去，网页层一直挡在设置前面。现在先判隐藏再取区域。
  // 音乐/下拉已是覆盖层浮在网页上，网页区不再内缩让位、不留白。
  const lastBounds = useRef('')
  const syncBounds = useCallback(() => {
    if (!inTauri) return
    const args = settingsOpen || !active?.url || !contentRef.current
      ? { x: 0, y: 0, width: 1, height: 1, visible: false }
      : (() => {
          const r = contentRef.current!.getBoundingClientRect()
          return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height), visible: true }
        })()
    const key = JSON.stringify(args)
    if (key === lastBounds.current) return // 边界没变不重复调用，防网页层闪
    lastBounds.current = key
    invoke('content_set_bounds', args).catch(() => {})
  }, [settingsOpen, active?.url])

  useEffect(() => {
    syncBounds()
    const ro = new ResizeObserver(syncBounds)
    if (contentRef.current) ro.observe(contentRef.current)
    window.addEventListener('resize', syncBounds)
    return () => { ro.disconnect(); window.removeEventListener('resize', syncBounds) }
  }, [syncBounds, bmOpen, notif])

  // 子 WebView 导航回传 + 音乐窗请求打开登录页
  useEffect(() => {
    if (!inTauri) return
    const uns: (() => void)[] = []
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      uns.push(await listen<{ url: string }>('content-url', (e) => {
        setTabs((ts) => ts.map((t) => (t.id === activeId ? { ...t, url: e.payload.url } : t)))
        setAddress(e.payload.url)
      }))
      // 网页真实标题（Rust on_document_title_changed 回传），不再域名截断
      uns.push(await listen<{ title: string }>('content-title', (e) => {
        setTabs((ts) => ts.map((t) => (t.id === activeId && t.url ? { ...t, title: e.payload.title } : t)))
      }))
      uns.push(await listen<{ url: string; title?: string }>('open-url', (e) => openInNewTab(e.payload.url, e.payload.title)))
      uns.push(await listen<{ url: string; title?: string }>('dropdown-open', (e) => {
        setOpenFolder(null)
        openSmart(e.payload.url, e.payload.title)
      }))
      uns.push(await listen('dropdown-closed', () => setOpenFolder(null)))
      uns.push(await listen('music-ready', () => {
        emitTo('music', 'main-size', { w: window.innerWidth, h: window.innerHeight })
        emitTo('music', 'settings-changed', loadSettings())
      }))
    })()
    return () => uns.forEach((u) => u())
  }, [activeId, openInNewTab, openSmart, emitTo])

  // 主界面里任何 <a href> / window.open 一律转程序内新标签，绝不跳外部浏览器
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest?.('a[href]') as HTMLAnchorElement | null
      if (!a) return
      const href = a.getAttribute('href') || ''
      if (/^https?:\/\//i.test(href)) {
        e.preventDefault()
        openInNewTab(href, hostOf(href))
      } else if (href && !href.startsWith('#')) {
        e.preventDefault()
      }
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

  // 切换标签时子 WebView 跟随导航（v0.1 单子 WebView，标签保留各自网址）
  const switchTab = (t: Tab) => {
    setActiveId(t.id)
    setSettingsOpen(false)
    if (t.url && inTauri) invoke('content_navigate', { url: t.url }).catch((e) => setNavError(`程序内打开失败：${e}`))
  }

  const closeOverlays = useCallback(() => {
    setOpenFolder(null)
    if (inTauri) invoke('overlay_hide', { kind: 'dropdown' }).catch(() => {})
    emitTo('music', 'music-collapse', {})
  }, [emitTo])

  // 点其他地方一律取消展开状态（下拉/音乐/收藏行），不写死
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const el = e.target as HTMLElement
      if (!el.closest('[data-bm]')) {
        setOpenFolder(null)
        if (inTauri) invoke('overlay_hide', { kind: 'dropdown' }).catch(() => {})
      }
      if (!el.closest('[data-top]') && settings.bookmarkMode === 'auto' && !settings.bookmarkPinned && active?.url) {
        setBmOpen(false)
      }
      emitTo('music', 'music-collapse', {})
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [settings.bookmarkMode, settings.bookmarkPinned, active?.url, emitTo])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { closeOverlays(); setBmOpen(false); setNotif(null) }
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'b') { e.preventDefault(); setBmOpen((v) => !v) }
      if (e.ctrlKey && e.key.toLowerCase() === 't') { e.preventDefault(); const t = blankTab(); setTabs((ts) => [...ts, t]); setActiveId(t.id); setSettingsOpen(false) }
      if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault()
        const i = tabs.findIndex((t) => t.id === activeId)
        switchTab(tabs[(i + 1) % tabs.length])
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const submitAddress = () => {
    if (!address.trim()) return
    openSmart(toUrl(address, settings.engine))
    setEditing(false)
    setBmOpen(false)
  }

  const closeTab = (id: string) => {
    setTabs((ts) => {
      const next = ts.filter((t) => t.id !== id)
      if (!next.length) { const t = blankTab(); setActiveId(t.id); return [t] }
      if (id === activeId) { setActiveId(next[0].id); if (next[0].url && inTauri) invoke('content_navigate', { url: next[0].url }).catch((e) => setNavError(`程序内打开失败：${e}`)) }
      return next
    })
  }

  const winAction = async (action: 'min' | 'max' | 'close') => {
    if (!inTauri) return
    const { getCurrentWindow } = await import('@tauri-apps/api/window')
    const w = getCurrentWindow()
    if (action === 'min') w.minimize()
    else if (action === 'max') w.toggleMaximize()
    else w.close()
  }

  const showBmRows = settings.bookmarkRows !== 'hidden' &&
    (settings.bookmarkPinned || settings.bookmarkMode === 'always' ||
      (settings.bookmarkMode === 'auto' && (bmOpen || (isBlank && !settingsOpen))))
  const rows: { key: string; label: string; nodes: BmNode[] }[] = useMemo(() => {
    const all = [
      { key: 'google', label: 'Google 书签', nodes: bookmarks?.chrome || [] },
      { key: 'microsoft', label: 'Microsoft 收藏夹', nodes: bookmarks?.edge || [] },
    ]
    return settings.bookmarkRows === 'all' ? all : all.filter((r) => r.key === settings.bookmarkRows)
  }, [bookmarks, settings.bookmarkRows])

  const animClass = !settings.macAnim ? 'no-anim' : settings.reduceMotion ? 'reduce-motion' : ''
  const animDur = `${0.38 / settings.animSpeed}s`

  const winButtons = (
    <div className="flex shrink-0 items-center gap-2">
      {settings.winBtnStyle === 'mac' ? (
        <>
          {([['#ff5f57', '✕', 'close'], ['#febc2e', '−', 'min'], ['#28c840', '＋', 'max']] as const).map(([c, g, a]) => (
            <button key={a} onClick={() => winAction(a)} className="win-btn-mac flex size-[13px] items-center justify-center rounded-full text-[9px] text-black/60" style={{ background: c }}>
              <span className="glyph">{g}</span>
            </button>
          ))}
        </>
      ) : (
        <>
          {([['─', 'min'], ['▢', 'max'], ['✕', 'close']] as const).map(([g, a]) => (
            <button key={a} onClick={() => winAction(a)} className={`flex h-8 w-11 items-center justify-center text-[13px] text-neutral-600 ${a === 'close' ? 'hover:bg-red-500 hover:text-white' : 'hover:bg-neutral-100'}`}>{g}</button>
          ))}
        </>
      )}
    </div>
  )

  const openBookmark = (n: BmNode) => {
    if (!n.url) return
    openSmart(n.url, n.name)
    if (!settings.bookmarkPinned) setBmOpen(false)
    setOpenFolder(null)
  }

  // 文件夹下拉走覆盖层窗口，完整浮在网页之上，不被原生网页层截断；
  // 网页预览环境（无 Tauri）退回内嵌菜单供审计截图。
  const toggleFolder = (key: string, n: BmNode, btn: HTMLElement) => {
    if (openFolder?.key === key) {
      setOpenFolder(null)
      if (inTauri) invoke('overlay_hide', { kind: 'dropdown' }).catch(() => {})
      return
    }
    const rect = btn.getBoundingClientRect()
    setOpenFolder({ key, node: n, x: rect.left })
    if (inTauri && n.children) {
      const h = Math.min(window.innerHeight * 0.72, n.children.length * 34 + 16)
      const x = Math.max(8, Math.min(rect.left, window.innerWidth - 690))
      invoke('overlay_set', { kind: 'dropdown', x, y: rect.bottom + 2, width: 682, height: h, visible: true })
        .then(() => emitTo('dropdown', 'dropdown-show', { nodes: n.children }))
        .catch(() => {})
    }
  }

  // Chrome 书签栏式下拉：纯白菜单、圆角、阴影、真实图标+标题一行、
  // 悬停高亮、过长滚动、子文件夹右箭头飞出子菜单。
  const bmMenu = (nodes: BmNode[]): React.ReactNode => (
    <div className="anim-fade max-h-[70vh] w-[330px] overflow-y-auto rounded-xl border border-neutral-200 bg-white py-1.5 shadow-[0_16px_44px_rgba(0,0,0,.18)]">
      {nodes.length === 0 && <div className="px-4 py-2 text-[13px] text-neutral-400">这个文件夹是空的</div>}
      {nodes.map((n, i) => (
        <div key={i} className="group/sub relative">
          <button
            onClick={() => { if (!n.children) openBookmark(n) }}
            className="flex w-full items-center gap-2.5 px-4 py-[7px] text-left text-[13px] text-neutral-800 hover:bg-neutral-100 active:bg-neutral-200"
          >
            {n.children
              ? <span className="shrink-0 text-[15px] leading-none">📁</span>
              : <Favicon url={n.url} size={16} />}
            <span className="min-w-0 flex-1 truncate">{n.name}</span>
            {n.children && <span className="shrink-0 text-[11px] text-neutral-400">›</span>}
          </button>
          {n.children && (
            <div className="invisible absolute top-0 left-full z-10 pl-1 opacity-0 transition-opacity group-hover/sub:visible group-hover/sub:opacity-100">
              {bmMenu(n.children)}
            </div>
          )}
        </div>
      ))}
    </div>
  )

  const bmRow = (row: { key: string; label: string; nodes: BmNode[] }) => (
    <div key={row.key} className="relative border-b border-neutral-100 last:border-0">
      <div className="scroll-thin flex h-[38px] items-center gap-1 overflow-x-auto px-3 whitespace-nowrap">
        <span className="mr-2 shrink-0 text-[13px] font-semibold">{row.label}</span>
        {row.nodes.length === 0 && <span className="text-[13px] text-neutral-400">没有读到收藏（见设置里的说明）</span>}
        {row.nodes.map((n, i) => (
          <button
            key={i}
            onClick={(e) => {
              if (n.children) toggleFolder(`${row.key}-${i}`, n, e.currentTarget as HTMLElement)
              else openBookmark(n)
            }}
            className={`flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] text-neutral-700 hover:bg-neutral-100 active:bg-neutral-200 ${openFolder?.key === `${row.key}-${i}` ? 'bg-neutral-100 font-semibold' : ''}`}
          >
            {n.children
              ? <span className="text-[14px] leading-none">📁</span>
              : <Favicon url={n.url} size={16} />}
            {n.name}{n.children ? <span className="text-[10px] text-neutral-400">▾</span> : null}
          </button>
        ))}
      </div>
      {!inTauri && openFolder && openFolder.key.startsWith(`${row.key}-`) && openFolder.node.children && (
        <div className="absolute top-[40px] z-30" style={{ left: Math.min(openFolder.x, window.innerWidth - 350) }}>
          {bmMenu(openFolder.node.children)}
        </div>
      )}
    </div>
  )

  const tabRow = (t: Tab) => (
    <div
      key={t.id}
      onClick={() => switchTab(t)}
      className={`tab-row group flex cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2.5 text-sm ${t.id === activeId && !settingsOpen ? 'active border border-neutral-200 bg-white font-semibold shadow-sm' : 'border border-transparent text-neutral-700 hover:bg-neutral-50'}`}
    >
      {t.url
        ? <Favicon url={t.url} size={20} />
        : <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-neutral-200 bg-white text-[11px] font-bold">{faviconLetter(t)}</span>}
      <span className="min-w-0 flex-1 truncate">{t.title}</span>
      <span className="tab-actions flex shrink-0 items-center gap-1">
        <button
          title={t.pinned ? '取消固定' : '固定'}
          onClick={(e) => { e.stopPropagation(); setTabs((ts) => ts.map((x) => (x.id === t.id ? { ...x, pinned: !x.pinned } : x))) }}
          className={`rounded px-1 text-xs ${t.pinned ? 'text-neutral-900' : 'text-neutral-300 hover:text-neutral-700'}`}
        >📌</button>
        <button title="关闭" onClick={(e) => { e.stopPropagation(); closeTab(t.id) }} className="rounded px-1 text-sm text-neutral-300 hover:text-neutral-900">×</button>
      </span>
    </div>
  )

  return (
    <div className={`relative flex h-full flex-col overflow-hidden bg-white ${animClass}`} style={{ '--anim-dur': animDur } as React.CSSProperties}>
      {/* 顶部：单行自定义标题栏 + 搜索/链接栏 */}
      <header data-top
        className="flex h-[62px] shrink-0 items-center gap-3 border-b border-neutral-100 px-4"
        onMouseDown={async (e) => {
          // 只有点在标题栏空白处才拖窗；按钮/输入框等可点击元素一律放行
          if ((e.target as HTMLElement).closest('button, input, a, [data-nodrag]')) return
          if (inTauri) {
            const { getCurrentWindow } = await import('@tauri-apps/api/window')
            getCurrentWindow().startDragging().catch(() => {})
          }
        }}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button, input, a')) return
          winAction('max')
        }}
        onMouseEnter={() => { if (settings.bookmarkMode === 'auto' && !isBlank) setBmOpen(true) }}
      >
        {settings.winBtnPos === 'left' && winButtons}
        <div className="flex shrink-0 items-center gap-1 text-neutral-500">
          <button title="后退" onClick={() => inTauri && invoke('content_history', { action: 'back' })} className="rounded-lg px-2 py-1 text-lg hover:bg-neutral-100">‹</button>
          <button title="前进" onClick={() => inTauri && invoke('content_history', { action: 'forward' })} className="rounded-lg px-2 py-1 text-lg hover:bg-neutral-100">›</button>
          <button title="刷新" onClick={() => inTauri && invoke('content_history', { action: 'reload' })} className="rounded-lg px-2 py-1 hover:bg-neutral-100">↻</button>
        </div>
        <div className="mx-auto flex h-[42px] w-full max-w-[920px] items-center gap-2 rounded-full border border-neutral-200 px-4 focus-within:border-neutral-400">
          <span className="shrink-0 text-neutral-400">🔗</span>
          <input
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            onFocus={() => setEditing(true)}
            onBlur={() => setEditing(false)}
            onKeyDown={(e) => e.key === 'Enter' && submitAddress()}
            placeholder="搜索或粘贴链接，回车打开"
            className="mono min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:font-sans placeholder:text-neutral-400"
          />
          <div className="flex shrink-0 gap-0.5 rounded-full border border-neutral-100 bg-neutral-50 p-[3px]">
            {([['google', 'G Google'], ['bing', 'Bing']] as const).map(([k, label]) => (
              <button
                key={k}
                onClick={() => update({ engine: k })}
                className={`rounded-full px-3.5 py-1 text-[13px] ${settings.engine === k ? 'bg-neutral-900 font-semibold text-white' : 'text-neutral-500'}`}
              >{label}</button>
            ))}
          </div>
        </div>
        <button
          title={settings.bookmarkPinned ? '收藏行已固定，点击取消固定' : '固定收藏行（标签）'}
          onClick={() => {
            const pinned = !settings.bookmarkPinned
            update({ bookmarkPinned: pinned })
            if (pinned) setBmOpen(true)
          }}
          className={`flex size-9 shrink-0 items-center justify-center rounded-[10px] border transition-colors ${settings.bookmarkPinned ? 'border-neutral-900 bg-neutral-900 text-white' : 'border-neutral-200 text-neutral-600 hover:bg-neutral-50'}`}
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill={settings.bookmarkPinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
            <path d="M12.6 2.6 21.4 11.4a2 2 0 0 1 0 2.8l-7.2 7.2a2 2 0 0 1-2.8 0L2.6 12.6A2 2 0 0 1 2 11.2V4a2 2 0 0 1 2-2h7.2a2 2 0 0 1 1.4.6Z" />
            <circle cx="7.5" cy="7.5" r="1.6" fill={settings.bookmarkPinned ? '#111' : 'currentColor'} stroke="none" />
          </svg>
        </button>
        <button
          onClick={() => { closeOverlays(); setSettingsOpen(true); setSettingsPage('账号与同步') }}
          title="账号（登录后自动获取头像和名字，待真机验证）"
          className="flex shrink-0 items-center gap-2 rounded-full border border-neutral-200 py-1 pr-3.5 pl-1 hover:bg-neutral-50"
        >
          <span className="flex size-[30px] items-center justify-center rounded-full bg-neutral-200 text-xs text-neutral-500">?</span>
          {settings.showAccountName && <span className="text-sm text-neutral-500">未登录</span>}
        </button>
        <button title="设置" onClick={() => { closeOverlays(); setSettingsOpen((v) => !v) }} className="shrink-0 rounded-lg px-2 py-1 text-lg text-neutral-500 hover:bg-neutral-100">⚙</button>
        {settings.winBtnPos === 'right' && winButtons}
      </header>

      {/* 收藏行（自动隐藏时滑下） */}
      {showBmRows && !settingsOpen && (
        <div data-top data-bm className="anim-slide-down shrink-0 border-b border-neutral-100 bg-white" onMouseLeave={() => { if (settings.bookmarkMode === 'auto' && !settings.bookmarkPinned && !isBlank && !openFolder) setBmOpen(false) }}>
          {rows.map(bmRow)}
        </div>
      )}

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
      ) : (
        <div className="flex min-h-0 flex-1">
          {/* 左侧标签栏 */}
          <aside className="flex w-[248px] shrink-0 flex-col border-r border-neutral-100 px-3 py-4">
            <div className="flex items-center justify-between px-2 pb-2">
              <span className="text-[15px] font-semibold">标签页</span>
              <button
                title="新建标签页（Ctrl+T）"
                onClick={() => { const t = blankTab(); setTabs((ts) => [...ts, t]); setActiveId(t.id) }}
                className="flex size-7 items-center justify-center rounded-lg bg-neutral-900 text-lg font-light text-white hover:bg-neutral-700"
              >+</button>
            </div>
            <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
              {tabs.some((t) => t.pinned) && <>
                <div className="px-2 pt-3 pb-1.5 text-[11px] tracking-[.16em] text-neutral-300">已固定</div>
                {tabs.filter((t) => t.pinned).map(tabRow)}
              </>}
              <div className="px-2 pt-3 pb-1.5 text-[11px] tracking-[.16em] text-neutral-300">刚打开</div>
              {tabs.filter((t) => !t.pinned).map(tabRow)}
            </div>
            <p className="px-2 pt-3 text-xs leading-relaxed text-neutral-300">搜索或点收藏，标签页出现在这里。<br />图钉固定，× 直接关闭。</p>
          </aside>

          {/* 中间：程序内网页（子 WebView 覆盖此区域） */}
          <main className="relative min-w-0 flex-1">
            <div ref={contentRef} className="relative h-full w-full bg-white">
              {isBlank && (
                <div className="anim-fade flex h-full flex-col items-center justify-center px-8 text-center">
                  <div className="flex size-14 items-center justify-center rounded-full bg-neutral-900 text-2xl text-white">＋</div>
                  <h1 className="mt-6 text-[26px] font-semibold">新标签页</h1>
                  <p className="mt-2.5 text-[15px] text-neutral-400">在上面搜索，或从收藏里选。网站直接在程序里打开，不跳转 Chrome / Edge。</p>
                </div>
              )}
              {!inTauri && !isBlank && (
                <div className="flex h-full flex-col items-center justify-center px-8 text-center">
                  <p className="mono text-sm text-neutral-500">{active.url}</p>
                  <p className="mt-2 text-sm text-neutral-400">网页预览环境无法内嵌打开，装到电脑上后在这里直接显示网站。</p>
                </div>
              )}
            </div>
            {notif && settings.notifPos !== 'off' && (
              <div className={`anim-notif absolute right-5 z-10 w-[384px] rounded-[18px] border border-neutral-200 bg-white p-5 shadow-[0_20px_50px_rgba(0,0,0,.14)] ${settings.notifPos === 'bottom-right' ? 'bottom-5' : 'top-5'}`}>
                <div className="flex items-center gap-2 text-xs tracking-wider text-neutral-400">
                  <span className="font-bold text-red-500">M</span>新邮件
                  <button className="ml-auto text-neutral-300 hover:text-neutral-700" onClick={() => setNotif(null)}>×</button>
                </div>
                <div className="mt-2 font-semibold">{notif.title}</div>
                <p className="mt-1 text-sm leading-relaxed text-neutral-500">{notif.body}</p>
                <div className="mt-3.5 flex gap-2">
                  <button className="rounded-full bg-neutral-900 px-5 py-1.5 text-sm font-semibold text-white" onClick={() => setNotif(null)}>打开</button>
                  <button className="rounded-full border border-neutral-200 px-5 py-1.5 text-sm" onClick={() => setNotif(null)}>忽略</button>
                </div>
              </div>
            )}
          </main>
        </div>
      )}
      {navError && (
        <div className="anim-fade absolute bottom-6 left-1/2 z-40 max-w-[640px] -translate-x-1/2 rounded-2xl bg-neutral-900 px-5 py-3 text-sm text-white shadow-xl">
          {navError}
        </div>
      )}
    </div>
  )
}

function Seg<T extends string>({ value, options, onChange }: { value: T; options: [T, string][]; onChange: (v: T) => void }) {
  return (
    <div className="flex w-fit gap-1 rounded-full border border-neutral-100 bg-neutral-50 p-1">
      {options.map(([k, label]) => (
        <button key={k} onClick={() => onChange(k)} className={`rounded-full px-5 py-2 text-sm ${value === k ? 'bg-neutral-900 font-semibold text-white' : 'text-neutral-500 hover:text-neutral-900'}`}>{label}</button>
      ))}
    </div>
  )
}
function Switch({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button onClick={() => onChange(!on)} className={`relative h-[30px] w-[52px] shrink-0 rounded-full transition-colors ${on ? 'bg-neutral-900' : 'bg-neutral-200'}`}>
      <span className="absolute top-[3px] size-6 rounded-full bg-white shadow transition-all" style={{ left: on ? 25 : 3 }} />
    </button>
  )
}
function Row({ title, desc, children }: { title: string; desc?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-6 border-b border-neutral-100 py-4 last:border-0">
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
    <section className="mb-5 rounded-[20px] border border-neutral-200 px-7 py-5">
      <h3 className="text-[17px] font-semibold">{title}</h3>
      {desc && <p className="mt-1.5 text-sm leading-relaxed text-neutral-400">{desc}</p>}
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
    <div className="flex min-h-0 flex-1">
      <aside className="w-[248px] shrink-0 border-r border-neutral-100 px-3 py-5">
        <h2 className="px-3 pb-3 text-lg font-semibold">设置</h2>
        {pages.map((p) => (
          <button
            key={p}
            onClick={() => setPage(p)}
            className={`block w-full rounded-xl px-3.5 py-2.5 text-left text-[15px] ${page === p ? 'border border-neutral-200 font-semibold shadow-sm' : 'border border-transparent text-neutral-600 hover:bg-neutral-50'}`}
          >{p}</button>
        ))}
      </aside>
      <main className="scroll-thin min-w-0 flex-1 overflow-y-auto px-14 py-9">
        <div className="max-w-[860px]">
          <h1 className="mb-7 text-[30px] font-semibold">{page}</h1>

          {page === '通用' && <>
            <Card title="搜索引擎" desc="在顶部搜索栏输入关键词时用哪个搜索。也可以直接点搜索栏右边的 Google / Bing 切换。">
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
                <button onClick={() => props.openUrl('https://accounts.google.com/', 'Google 登录')} className="rounded-full bg-neutral-900 px-6 py-2.5 text-sm font-semibold text-white">在程序内登录 Google</button>
              </div>
              <Row title="同步书签" desc="当前版本读取本机 Chrome 的书签文件显示；账号云同步待验证"><Switch on={s.syncBookmarks} onChange={(v) => update({ syncBookmarks: v })} /></Row>
              <Row title="同步标签页" desc="待验证，尚未接通"><Switch on={s.syncTabs} onChange={(v) => update({ syncTabs: v })} /></Row>
              <Row title="同步历史记录" desc="待验证，尚未接通"><Switch on={s.syncHistory} onChange={(v) => update({ syncHistory: v })} /></Row>
            </Card>
            <Card title="Microsoft 账号" desc="在程序内打开 Microsoft 登录页，登录状态保存在程序里，不跳转 Edge。">
              <div className="py-3">
                <button onClick={() => props.openUrl('https://login.microsoftonline.com/', 'Microsoft 登录')} className="rounded-full border border-neutral-300 px-6 py-2.5 text-sm font-semibold">在程序内登录 Microsoft</button>
              </div>
            </Card>
            <Card title="网站登录状态">
              <Row title="保存网站登录状态" desc="网站的 Cookie 存在程序自己的数据目录里，关掉重开不用重新登录"><Switch on={s.saveLoginState} onChange={(v) => update({ saveLoginState: v })} /></Row>
            </Card>
          </>}

          {page === '展示' && <>
            <Card title="收藏行" desc="上面的 Google 书签和 Microsoft 收藏夹两行，什么时候显示。">
              <Row title="收藏行模式" desc="自动隐藏：平时只剩搜索栏，鼠标移到顶部、点书签图标或按 Ctrl+Shift+B 时滑下来；新标签页自动显示，打开网页后收起">
                <Seg value={s.bookmarkMode} onChange={(v) => update({ bookmarkMode: v })} options={[['auto', '自动隐藏'], ['always', '始终显示'], ['never', '始终隐藏']]} />
              </Row>
              <Row title="显示哪行">
                <Seg value={s.bookmarkRows} onChange={(v) => update({ bookmarkRows: v })} options={[['all', '全部'], ['google', '只显示 Google'], ['microsoft', '只显示 Microsoft'], ['hidden', '隐藏']]} />
              </Row>
            </Card>
            <Card title="收藏数据" desc="直接读取本机 Chrome / Edge 的书签文件，不经过云端。读不到时如实显示为空，不会塞假书签。">
              <Row title="Google 书签" desc={`已读到 ${props.bookmarks?.chrome.length ?? 0} 项`}><span /></Row>
              <Row title="Microsoft 收藏夹" desc={`已读到 ${props.bookmarks?.edge.length ?? 0} 项`}><span /></Row>
              {(props.bookmarks?.notes || []).map((n, i) => <p key={i} className="py-1 text-[13px] text-neutral-400">{n}</p>)}
            </Card>
            <Card title="音乐组件">
              <Row title="显示音乐组件" desc="稳定磨砂卡片，浮在网页之上，可拖到窗口任意位置"><Switch on={s.musicEnabled} onChange={(v) => update({ musicEnabled: v })} /></Row>
              <Row title="音乐卡片透明度" desc="往右更透、往左更实，歌词始终看得清">
                <input type="range" min={0} max={1} step={0.05} value={s.glassIntensity} onChange={(e) => update({ glassIntensity: Number(e.target.value) })} className="w-44 accent-neutral-900" />
              </Row>
            </Card>
          </>}

          {page === '外观' && <>
            <Card title="窗口按钮">
              <Row title="按钮位置"><Seg value={s.winBtnPos} onChange={(v) => update({ winBtnPos: v })} options={[['left', '左侧'], ['right', '右侧']]} /></Row>
              <Row title="按钮样式"><Seg value={s.winBtnStyle} onChange={(v) => update({ winBtnStyle: v })} options={[['mac', 'Mac 样式'], ['windows', 'Windows 样式']]} /></Row>
            </Card>
            <Card title="动画" desc="交互动画接近 macOS：弹性展开、滑入滑出。">
              <Row title="接近 macOS 的动画"><Switch on={s.macAnim} onChange={(v) => update({ macAnim: v })} /></Row>
              <Row title="动画速度">
                <input type="range" min={0.5} max={1.5} step={0.1} value={s.animSpeed} onChange={(e) => update({ animSpeed: Number(e.target.value) })} className="w-44 accent-neutral-900" />
              </Row>
              <Row title="减少动态" desc="动画退回简单的淡入淡出"><Switch on={s.reduceMotion} onChange={(v) => update({ reduceMotion: v })} /></Row>
            </Card>
            <Card title="主题">
              <Row title="主题" desc="当前版本只有纯白"><Seg value={s.theme} onChange={() => {}} options={[['white', '纯白']]} /></Row>
            </Card>
          </>}

          {page === '通知' && <>
            <Card title="邮件通知" desc="真实的新邮件检测尚未接通，待真机验证。下面的开关先记下你的选择，点「预览通知样式」可以看弹窗长什么样。">
              <Row title="Gmail 新邮件通知"><Switch on={s.gmailNotif} onChange={(v) => update({ gmailNotif: v })} /></Row>
              <Row title="Outlook 新邮件通知"><Switch on={s.outlookNotif} onChange={(v) => update({ outlookNotif: v })} /></Row>
              <Row title="弹出位置">
                <Seg value={s.notifPos} onChange={(v) => update({ notifPos: v })} options={[['top-right', '右上角'], ['bottom-right', '右下角'], ['off', '不弹出']]} />
              </Row>
              <Row title="停留时长" desc={`${s.notifDuration} 秒后自动消失，鼠标放上去不消失`}>
                <input type="range" min={3} max={20} step={1} value={s.notifDuration} onChange={(e) => update({ notifDuration: Number(e.target.value) })} className="w-44 accent-neutral-900" />
              </Row>
              <Row title="免打扰" desc="这个时间段内不弹通知">
                <span className="flex items-center gap-2">
                  <input type="time" value={s.dndStart} onChange={(e) => update({ dndStart: e.target.value })} className="mono rounded-lg border border-neutral-200 px-2 py-1 text-sm" />
                  <span className="text-neutral-300">–</span>
                  <input type="time" value={s.dndEnd} onChange={(e) => update({ dndEnd: e.target.value })} className="mono rounded-lg border border-neutral-200 px-2 py-1 text-sm" />
                  <Switch on={s.dndEnabled} onChange={(v) => update({ dndEnabled: v })} />
                </span>
              </Row>
              <div className="py-3">
                <button onClick={props.previewNotif} className="rounded-full bg-neutral-900 px-6 py-2.5 text-sm font-semibold text-white">预览通知样式</button>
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
                ['显示 / 隐藏收藏行', 'Ctrl + Shift + B'],
                ['新建标签页', 'Ctrl + T'],
                ['切换到下一个标签页', 'Ctrl + Tab'],
              ].map(([k, v]) => (
                <Row key={k} title={k}><span className="mono rounded-lg border border-neutral-200 px-3 py-1 text-[13px]">{v}</span></Row>
              ))}
            </Card>
          </>}

          {page === '关于' && <>
            <Card title="混流 HunFlow" desc="极简标签页软件：左侧标签、收藏行自动隐藏、程序内打开网站、稳定音乐组件。">
              <Row title="版本"><span className="mono text-sm">v0.1.3</span></Row>
              <Row title="名字" desc="混流 HunFlow，以混屿的「混」起名"><span /></Row>
              <Row title="归属"><span className="text-sm">© 2026 混屿工作室 · chuxians</span></Row>
              <Row title="说明" desc="个人开源项目，完全免费。收费卖本工具的一律是骗子，请只从官方仓库下载。"><span /></Row>
            </Card>
          </>}
        </div>
      </main>
    </div>
  )
}
