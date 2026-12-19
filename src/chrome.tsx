import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import MusicWidget from './MusicWidget'
import { Favicon, hostOf } from './Favicon'
import {
  emitTo, flattenBookmarks, inTauri, loadSettings, toUrl,
  type BmNode, type BookmarkSource, type ChromeState, type Settings,
} from './shared'
import './styles.css'

// 浮层图层入口：搜索 / 书签 / 右上角 / 音乐，各是一个主窗口内的透明
// 子 WebView（不是独立窗口），紧贴组件矩形浮在网页之上，不占布局、
// 不缩小页面。组件本身是纯 props 组件，网页预览时主界面内嵌渲染同一套。

export type ChromeCallbacks = {
  openSmart: (url: string, title?: string) => void
  openNew: (url: string, title?: string) => void
  updateSettings: (patch: Partial<Settings>) => void
  togglePin: () => void
  openSettings: (page: string) => void
  showBookmarks: () => void
  hideBookmarks: () => void
  history: (action: 'back' | 'forward' | 'reload') => void
  winAction: (action: 'min' | 'max' | 'close') => void
  closeNotif: () => void
  reportHeight: (kind: string, height: number, wide?: boolean) => void
}

const glassStyle = (s: Settings) => ({
  '--glass-alpha': String(0.62 + s.glassIntensity * 0.28),
  '--anim-dur': `${0.38 / s.animSpeed}s`,
} as React.CSSProperties)
const animClass = (s: Settings) => (!s.macAnim ? 'no-anim' : s.reduceMotion ? 'reduce-motion' : '')

// ---------- 搜索：仿 Mac 居中液态玻璃胶囊 + 玻璃建议下拉 ----------
export function SearchChrome(props: { state: ChromeState; cb: ChromeCallbacks }) {
  const { state, cb } = props
  const s = state.settings
  const [value, setValue] = useState('')
  const [focused, setFocused] = useState(false)
  const [sel, setSel] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  // 未编辑时跟随当前标签网址
  useEffect(() => { if (!focused) setValue(state.activeUrl) }, [state.activeUrl, focused])

  const suggestions = useMemo(() => {
    const q = value.trim().toLowerCase()
    const items: { kind: string; title: string; sub: string; url: string }[] = []
    const looksUrl = /^https?:\/\//i.test(value.trim()) || /^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(value.trim())
    if (q && looksUrl) {
      items.push({ kind: '直达', title: value.trim(), sub: hostOf(toUrl(value, s.engine)), url: toUrl(value, s.engine) })
    } else if (q) {
      items.push({
        kind: s.engine === 'google' ? 'Google 搜索' : 'Bing 搜索',
        title: value.trim(), sub: '', url: toUrl(value, s.engine),
      })
    }
    const all = [
      ...flattenBookmarks(state.bookmarks?.chrome || []).map((b) => ({ ...b, src: 'Google 书签' })),
      ...flattenBookmarks(state.bookmarks?.edge || []).map((b) => ({ ...b, src: 'Microsoft 收藏' })),
    ]
    for (const b of all) {
      if (items.length >= 7) break
      if (!q || b.name.toLowerCase().includes(q) || b.url.toLowerCase().includes(q)) {
        items.push({ kind: '书签', title: b.name, sub: b.path || hostOf(b.url), url: b.url })
      }
    }
    for (const t of state.recent) {
      if (items.length >= 8 || !t.url) continue
      if (!q || t.title.toLowerCase().includes(q) || t.url.toLowerCase().includes(q)) {
        if (!items.some((i) => i.url === t.url)) {
          items.push({ kind: '最近打开', title: t.title, sub: hostOf(t.url), url: t.url })
        }
      }
    }
    return items
  }, [value, state.bookmarks, state.recent, s.engine])

  const open = focused && suggestions.length > 0
  useEffect(() => {
    cb.reportHeight('search', open ? 72 + Math.min(360, suggestions.length * 52 + 16) : 72)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, suggestions.length])
  useEffect(() => { setSel(0) }, [value])

  const submit = (url?: string, title?: string) => {
    const target = url || (suggestions[sel]?.url) || toUrl(value, s.engine)
    if (!target) return
    cb.openSmart(target, title || suggestions[sel]?.title)
    setFocused(false)
    inputRef.current?.blur()
  }

  return (
    <div className={`relative h-full w-full ${animClass(s)}`} style={glassStyle(s)}
      onMouseEnter={() => cb.showBookmarks()}>
      <div className="flex items-start gap-2 px-2 pt-[14px]">
        <div className="flex shrink-0 gap-1.5 pt-[5px]">
          {([['‹', 'back', '后退'], ['›', 'forward', '前进'], ['↻', 'reload', '刷新']] as const).map(([g, a, t]) => (
            <button key={a} title={t} onClick={() => cb.history(a)}
              className="glass flex size-9 items-center justify-center rounded-full text-[15px] text-neutral-600 hover:text-neutral-900">{g}</button>
          ))}
        </div>
        <div className="glass flex h-[46px] min-w-0 flex-1 items-center gap-2.5 rounded-full pr-2 pl-5">
          <span className="shrink-0 text-[17px] text-neutral-400">⌕</span>
          <input
            ref={inputRef}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onFocus={(e) => { setFocused(true); e.target.select() }}
            onBlur={() => setTimeout(() => setFocused(false), 120)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submit()
              else if (e.key === 'ArrowDown') { e.preventDefault(); setSel((v) => Math.min(suggestions.length - 1, v + 1)) }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((v) => Math.max(0, v - 1)) }
              else if (e.key === 'Escape') { setFocused(false); inputRef.current?.blur() }
            }}
            placeholder="搜索或输入网址"
            className="mono min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:font-sans placeholder:text-neutral-400"
          />
          <span className="flex shrink-0 gap-0.5 rounded-full bg-white/55 p-[3px] shadow-sm">
            {([['google', 'Google'], ['bing', 'Bing']] as const).map(([k, label]) => (
              <button key={k} onClick={() => cb.updateSettings({ engine: k })}
                className={`rounded-full px-3.5 py-1 text-[12.5px] ${s.engine === k ? 'bg-neutral-900 font-semibold text-white' : 'text-neutral-500 hover:text-neutral-900'}`}>
                {label}
              </button>
            ))}
          </span>
        </div>
      </div>

      {open && (
        <div className="glass-strong anim-pop absolute top-[68px] right-2 left-[122px] rounded-[24px] p-2">
          {suggestions.map((it, i) => (
            <button
              key={i}
              onMouseDown={(e) => { e.preventDefault(); submit(it.url, it.title) }}
              onMouseEnter={() => setSel(i)}
              className={`flex w-full items-center gap-3 rounded-2xl px-3.5 py-2.5 text-left text-[14.5px] ${i === sel ? 'bg-white/90 font-semibold shadow-sm' : 'text-neutral-700'}`}
            >
              {it.kind === '书签' || it.kind === '最近打开' || it.kind === '直达'
                ? <Favicon url={it.url} size={20} />
                : <span className="flex size-5 shrink-0 items-center justify-center text-neutral-400">⌕</span>}
              <span className="min-w-0 flex-1 truncate">
                {it.title}
                {it.sub && <small className="ml-2 text-xs font-normal text-neutral-400">{it.sub}</small>}
              </span>
              <span className="shrink-0 text-[11.5px] text-neutral-400">{i === sel ? '↵ 打开' : it.kind}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

// ---------- 书签：单行切换，显示时拉开整行玻璃带 ----------
export function BookmarkChrome(props: { state: ChromeState; cb: ChromeCallbacks }) {
  const { state, cb } = props
  const s = state.settings
  const source: BookmarkSource = s.bookmarkSource
  const nodes = (source === 'google' ? state.bookmarks?.chrome : state.bookmarks?.edge) || []
  const [openFolder, setOpenFolder] = useState<{ key: string; node: BmNode; x: number } | null>(null)
  const stripRef = useRef<HTMLDivElement>(null)

  const menuHeight = openFolder?.node.children
    ? Math.min(460, openFolder.node.children.length * 38 + 20)
    : 0
  useEffect(() => {
    cb.reportHeight('bookmark', openFolder ? 72 + menuHeight : 72)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openFolder, menuHeight])

  useEffect(() => {
    const close = () => setOpenFolder(null)
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('blur', close); window.removeEventListener('keydown', onKey) }
  }, [])

  const openBookmark = (n: BmNode) => {
    if (!n.url) return
    setOpenFolder(null)
    cb.openSmart(n.url, n.name)
    cb.hideBookmarks()
  }

  // 文件夹玻璃下拉：真实图标+标题、悬停高亮、滚动、子文件夹飞出
  const menu = (items: BmNode[]): React.ReactNode => (
    <div className="glass-strong scroll-thin max-h-[460px] w-[340px] overflow-y-auto rounded-[20px] p-1.5">
      {items.length === 0 && <div className="px-4 py-2.5 text-[13px] text-neutral-400">这个文件夹是空的</div>}
      {items.map((n, i) => (
        <div key={i} className="group/sub relative">
          <button
            onClick={() => { if (!n.children) openBookmark(n) }}
            className="flex w-full items-center gap-2.5 rounded-[13px] px-3.5 py-2 text-left text-[13.5px] text-neutral-800 hover:bg-white/90 active:bg-white"
          >
            {n.children
              ? <span className="shrink-0 text-[15px] leading-none">📁</span>
              : <Favicon url={n.url} size={16} />}
            <span className="min-w-0 flex-1 truncate">{n.name}</span>
            {n.children && <span className="shrink-0 text-[11px] text-neutral-400">›</span>}
          </button>
          {n.children && (
            <div className="invisible absolute top-0 left-full z-10 pl-1.5 opacity-0 transition-opacity group-hover/sub:visible group-hover/sub:opacity-100">
              {menu(n.children)}
            </div>
          )}
        </div>
      ))}
    </div>
  )

  return (
    <div className={`relative h-full w-full ${animClass(s)}`} style={glassStyle(s)}>
      <div
        ref={stripRef}
        className="glass anim-bm-open absolute top-[8px] right-0 left-0 flex h-[52px] items-center gap-1 rounded-full pr-4 pl-[7px]"
        onMouseLeave={() => { if (!openFolder) cb.hideBookmarks() }}
      >
        <button
          title={source === 'google' ? '现在展示 Google 书签，点击切换到 Microsoft 收藏' : '现在展示 Microsoft 收藏，点击切换到 Google 书签'}
          onClick={() => {
            setOpenFolder(null)
            cb.updateSettings({ bookmarkSource: source === 'google' ? 'microsoft' : 'google' })
          }}
          className="relative flex size-[38px] shrink-0 items-center justify-center rounded-full border border-white/95 bg-white/90 text-[16px] font-extrabold shadow-md"
          style={{ color: source === 'google' ? '#4285f4' : '#00a4ef' }}
        >
          {source === 'google' ? 'G' : 'M'}
          <span className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full bg-neutral-900 text-[9px] text-white">⇄</span>
        </button>
        <div key={source} className="anim-bm-items no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap">
          {nodes.length === 0 && (
            <span className="px-3 text-[13px] text-neutral-400">
              {state.bookmarks ? `没有读到 ${source === 'google' ? 'Google' : 'Microsoft'} 收藏（见设置说明）` : '正在读取收藏…'}
            </span>
          )}
          {nodes.map((n, i) => (
            <button
              key={i}
              onClick={(e) => {
                if (!n.children) { openBookmark(n); return }
                const key = `${source}-${i}`
                if (openFolder?.key === key) { setOpenFolder(null); return }
                const strip = stripRef.current?.getBoundingClientRect()
                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                setOpenFolder({ key, node: n, x: rect.left - (strip?.left || 0) })
              }}
              className={`flex shrink-0 items-center gap-1.5 rounded-full px-3 py-[7px] text-[13.5px] text-neutral-700 hover:bg-white/90 hover:font-semibold hover:shadow-sm active:bg-white ${openFolder?.key === `${source}-${i}` ? 'bg-white/95 font-bold text-neutral-900 shadow-sm' : ''}`}
            >
              {n.children
                ? <span className="text-[14px] leading-none">📁</span>
                : <Favicon url={n.url} size={16} />}
              {n.name}
              {n.children && <span className="text-[10px] text-neutral-400">⌄</span>}
            </button>
          ))}
        </div>
      </div>
      {openFolder?.node.children && (
        <div className="anim-pop absolute top-[66px] z-10"
          style={{ left: Math.max(0, Math.min(openFolder.x, window.innerWidth - 700)) }}>
          {menu(openFolder.node.children)}
        </div>
      )}
    </div>
  )
}

// ---------- 右上角：标签固定 + 账号 + 通知预览 ----------
export function CornerChrome(props: { state: ChromeState; cb: ChromeCallbacks }) {
  const { state, cb } = props
  const s = state.settings
  const notif = state.notif

  useEffect(() => {
    cb.reportHeight('corner', notif && s.notifPos !== 'off' ? 280 : 72)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notif, s.notifPos])

  return (
    <div className={`relative h-full w-full ${animClass(s)}`} style={glassStyle(s)}
      onMouseEnter={() => cb.showBookmarks()}>
      <div className="flex items-start justify-end gap-2.5 px-2 pt-[14px]">
        {s.winBtnPos === 'right' && (
          <div className="flex shrink-0 items-center gap-2 pt-[5px]">
            {s.winBtnStyle === 'mac'
              ? ([['#ff5f57', '✕', 'close'], ['#febc2e', '−', 'min'], ['#28c840', '＋', 'max']] as const).map(([c, g, a]) => (
                <button key={a} onClick={() => cb.winAction(a)}
                  className="win-btn-mac flex size-[13px] items-center justify-center rounded-full text-[9px] text-black/60"
                  style={{ background: c }}><span className="glyph">{g}</span></button>
              ))
              : ([['─', 'min'], ['▢', 'max'], ['✕', 'close']] as const).map(([g, a]) => (
                <button key={a} onClick={() => cb.winAction(a)}
                  className={`glass flex h-9 w-11 items-center justify-center rounded-full text-[13px] text-neutral-600 ${a === 'close' ? 'hover:bg-red-500 hover:text-white' : ''}`}>{g}</button>
              ))}
          </div>
        )}
        <button
          title={s.bookmarkPinned ? '书签行已固定，点击取消固定' : '固定书签行（标签）'}
          onClick={cb.togglePin}
          className={`flex size-[46px] shrink-0 items-center justify-center rounded-full transition-colors ${s.bookmarkPinned ? 'bg-neutral-900 text-white shadow-lg' : 'glass text-neutral-600 hover:text-neutral-900'}`}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill={s.bookmarkPinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
            <path d="M12.6 2.6 21.4 11.4a2 2 0 0 1 0 2.8l-7.2 7.2a2 2 0 0 1-2.8 0L2.6 12.6A2 2 0 0 1 2 11.2V4a2 2 0 0 1 2-2h7.2a2 2 0 0 1 1.4.6Z" />
            <circle cx="7.5" cy="7.5" r="1.6" fill={s.bookmarkPinned ? '#111' : 'currentColor'} stroke="none" />
          </svg>
        </button>
        <button
          onClick={() => cb.openSettings('账号与同步')}
          title="账号（登录后自动获取头像和名字，待真机验证）"
          className="glass flex shrink-0 items-center gap-2.5 rounded-full py-[6px] pr-4 pl-[6px]"
        >
          <span className="relative flex size-[34px] items-center justify-center rounded-full bg-neutral-200 text-xs text-neutral-500">
            ?
            <span className="absolute -right-[3px] -bottom-[3px] flex size-[14px] items-center justify-center rounded-full bg-white text-[9px] font-extrabold text-[#4285f4] shadow">G</span>
          </span>
          {s.showAccountName && <b className="text-[13.5px] font-medium text-neutral-500">未登录</b>}
        </button>
      </div>

      {notif && s.notifPos !== 'off' && (
        <div className="glass-strong anim-notif absolute top-[72px] right-2 w-[360px] max-w-[calc(100%-16px)] rounded-[22px] p-5">
          <div className="flex items-center gap-2 text-xs tracking-wider text-neutral-400">
            <span className="font-bold text-red-500">M</span>新邮件
            <button className="ml-auto text-neutral-300 hover:text-neutral-700" onClick={cb.closeNotif}>×</button>
          </div>
          <div className="mt-2 font-semibold">{notif.title}</div>
          <p className="mt-1 text-sm leading-relaxed text-neutral-500">{notif.body}</p>
          <div className="mt-3.5 flex gap-2">
            <button className="rounded-full bg-neutral-900 px-5 py-1.5 text-sm font-semibold text-white" onClick={cb.closeNotif}>打开</button>
            <button className="rounded-full border border-neutral-200 bg-white/70 px-5 py-1.5 text-sm" onClick={cb.closeNotif}>忽略</button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------- 独立图层入口：与主界面用事件同步状态 ----------
function ChromeLayer({ kind }: { kind: string }) {
  const [state, setState] = useState<ChromeState>(() => ({
    settings: loadSettings(),
    bookmarks: null,
    activeUrl: '',
    recent: [],
    notif: null,
  }))

  useEffect(() => {
    document.body.style.background = 'transparent'
    if (!inTauri) return
    const uns: (() => void)[] = []
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      uns.push(await listen<ChromeState>('chrome-state', (e) => setState(e.payload)))
      await emitTo('main', 'chrome-ready', { kind })
    })()
    return () => uns.forEach((u) => u())
  }, [kind])

  const cb: ChromeCallbacks = {
    openSmart: (url, title) => emitTo('main', 'chrome-open', { url, title }),
    openNew: (url, title) => emitTo('main', 'chrome-open-new', { url, title }),
    updateSettings: (patch) => emitTo('main', 'chrome-settings-patch', patch),
    togglePin: () => emitTo('main', 'chrome-toggle-pin', {}),
    openSettings: (page) => emitTo('main', 'chrome-open-settings', { page }),
    showBookmarks: () => emitTo('main', 'chrome-bookmark-show', {}),
    hideBookmarks: () => emitTo('main', 'chrome-bookmark-hide', {}),
    history: (action) => emitTo('main', 'chrome-history', { action }),
    winAction: (action) => emitTo('main', 'chrome-win', { action }),
    closeNotif: () => emitTo('main', 'chrome-notif-close', {}),
    reportHeight: (k, height, wide) => emitTo('main', 'chrome-size', { kind: k, height, wide: !!wide }),
  }

  if (kind === 'search') return <SearchChrome state={state} cb={cb} />
  if (kind === 'bookmark') return <BookmarkChrome state={state} cb={cb} />
  if (kind === 'corner') return <CornerChrome state={state} cb={cb} />
  return (
    <div className={animClass(state.settings)} style={{ ...glassStyle(state.settings), height: '100%' }}>
      <MusicWidget
        settings={state.settings}
        openUrl={(url, title) => cb.openNew(url, title)}
        onLayout={(height, wide) => cb.reportHeight('music', height, wide)}
      />
    </div>
  )
}

const kind = location.hash.replace('#', '') || new URLSearchParams(location.search).get('kind')
if (kind) {
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode><ChromeLayer kind={kind} /></React.StrictMode>,
  )
}
