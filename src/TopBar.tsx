import { useEffect, useMemo, useRef, useState } from 'react'
import { Favicon, hostOf } from './Favicon'
import { ContainerLogo, GoogleLogo, MicrosoftLogo } from './logos'
import {
  containerOfEngine, flattenBookmarks, inTauri, invoke, toUrl,
  type BmNode, type BookmarkSource, type Container, type Settings, type TopState,
} from './shared'

// v1.1.0 瘦身：顶部工具栏 / 书签行 / 搜索建议 / 文件夹下拉全部在
// 主界面 DOM 内渲染，不再有 search/corner/bookmark/music/playlist
// 子 WebView 图层。v1.1.2：搜索建议与书签下拉改绝对定位浮层覆盖，
// 不在文档流里增高，主面板 stage 矩形打开前后不变；浮层打开时
// App 临时隐藏内容 WebView（矩形不变）避免原生网页层盖住浮层。

export type TopCallbacks = {
  openSmart: (url: string, title?: string, container?: Container) => void
  updateSettings: (patch: Partial<Settings>) => void
  togglePin: (pinned: boolean) => void
  openSettings: (page: string) => void
  showBookmarks: () => void
  keepBookmarks: () => void
  hideBookmarks: (immediate?: boolean) => void
  history: (action: 'back' | 'forward' | 'reload' | 'stop') => void
  clearCacheReload: () => void
  winAction: (action: 'min' | 'max' | 'close') => void
  dragWindow: (e: React.MouseEvent) => void
  closeNotif: () => void
  onSearchOpen: (open: boolean) => void
  onDropdownOpen: (open: boolean) => void
  setDomOverlay: (kind: string, open: boolean) => void
}

const animClass = (s: Settings) => (!s.macAnim ? 'no-anim' : s.reduceMotion ? 'reduce-motion' : '')

const Icon = ({ d, circle }: { d: string; circle?: boolean }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {circle && <circle cx="11" cy="11" r="7" />}
    <path d={d} />
  </svg>
)

function WinButtons({ s, cb }: { s: Settings; cb: TopCallbacks }) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      {s.winBtnStyle === 'mac'
        ? ([['#ff5f57', '✕', 'close'], ['#febc2e', '−', 'min'], ['#28c840', '＋', 'max']] as const).map(([c, g, a]) => (
          <button key={a} title={a === 'close' ? '关闭' : a === 'min' ? '最小化' : '最大化 / 还原'}
            onClick={() => cb.winAction(a)}
            className="win-btn-mac flex size-[13px] items-center justify-center rounded-full text-[9px] text-black/60 shadow-sm"
            style={{ background: c }}><span className="glyph">{g}</span></button>
        ))
        : ([['─', 'min'], ['▢', 'max'], ['✕', 'close']] as const).map(([g, a]) => (
          <button key={a} title={a === 'close' ? '关闭' : a === 'min' ? '最小化' : '最大化 / 还原'}
            onClick={() => cb.winAction(a)}
            className={`btn ${a === 'close' ? 'danger' : ''}`} style={{ width: 44 }}>{g}</button>
        ))}
    </div>
  )
}

// ---------- 顶部工具栏：窗口按钮 + 导航 + 搜索 + 固定 + 账号 ----------
export function TopBar({ state, cb }: { state: TopState; cb: TopCallbacks }) {
  const s = state.settings
  const [value, setValue] = useState('')
  const [focused, setFocused] = useState(false)
  const [sel, setSel] = useState(0)
  const [canForward, setCanForward] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const searchBoxRef = useRef<HTMLDivElement>(null)
  const [overlayFailed, setOverlayFailed] = useState(false)
  const suggestShownRef = useRef(false)
  const longPressRef = useRef(false)

  useEffect(() => { if (!focused) setValue(state.activeUrl) }, [state.activeUrl, focused])

  const suggestions = useMemo(() => {
    const q = value.trim().toLowerCase()
    type Item = { kind: string; title: string; sub: string; url: string }
    const items: Item[] = []
    const seen = new Set<string>()
    // 跳转包装链接（l.meta.ai、l.facebook.com、google /url、bing ck 等）
    // 不是用户要去的页面，直接过滤，不进建议。
    const isRedirectWrapper = (url: string) => {
      try {
        const u = new URL(url)
        const host = u.hostname.replace(/^www\./, '')
        if (['l.meta.ai', 'l.facebook.com', 'lm.facebook.com', 'l.instagram.com',
          'out.reddit.com', 't.co', 'go.microsoft.com', 'r.jina.ai'].includes(host)) return true
        if (/^(www\.)?google\./.test(u.hostname) && u.pathname === '/url') return true
        if (host === 'bing.com' && u.pathname.startsWith('/ck/')) return true
        if ((u.searchParams.has('u') || u.searchParams.has('url') || u.searchParams.has('target'))
          && /^https?%3A/i.test(u.search.slice(1).split('=').slice(1).join('='))) return true
        return false
      } catch { return true }
    }
    // 去重键：同标题 + 同站点合并（google.com.hk 与 google.com 的
    // 同名搜索页只留一条）；无标题时按规范化 URL 合并。
    const normHost = (url: string) => {
      const h = hostOf(url).replace(/^www\./, '').toLowerCase()
      if (/^google\.[a-z.]+$/.test(h)) return 'google'
      if (/^bing\.[a-z.]+$/.test(h)) return 'bing'
      return h
    }
    const cleanTitle = (title: string, url: string) => {
      const t = (title || '').trim()
      // 标题是原始长 URL 时不用它，显示域名更干净
      if (!t || /^https?:\/\//i.test(t) || t === url) return hostOf(url)
      return t
    }
    const push = (it: Item) => {
      if (items.length >= 8 || !it.url || isRedirectWrapper(it.url)) return
      const title = cleanTitle(it.title, it.url)
      const key = `${title.toLowerCase()}|${normHost(it.url)}`
      const urlKey = it.url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '').toLowerCase()
      if (seen.has(key) || seen.has(urlKey)) return
      seen.add(key); seen.add(urlKey)
      items.push({ ...it, title, sub: it.sub || hostOf(it.url) })
    }
    const match = (title: string, url: string) =>
      !q || title.toLowerCase().includes(q) || hostOf(url).toLowerCase().includes(q)
    const looksUrl = /^https?:\/\//i.test(value.trim()) || /^[\w-]+(\.[\w-]+)+(:\d+)?(\/\S*)?$/.test(value.trim())
    if (q && looksUrl) {
      push({ kind: '直达', title: hostOf(toUrl(value, s.engine)), sub: value.trim(), url: toUrl(value, s.engine) })
    } else if (q) {
      items.push({
        kind: s.engine === 'google' ? 'Google 搜索' : 'Bing 搜索',
        title: value.trim(), sub: '', url: toUrl(value, s.engine),
      })
    }
    // 空输入只显示最近常用（最近打开 + 历史），最多 5 条不刷屏；
    // 有输入时历史 / 书签 / 最近打开去重后最多凑满 8 条。
    const limit = q ? 8 : 5
    for (const t of state.recent) {
      if (items.length >= limit || !t.url) continue
      if (match(t.title, t.url)) push({ kind: '最近打开', title: t.title, sub: hostOf(t.url), url: t.url })
    }
    if (s.syncHistory || s.msSyncHistory) {
      for (const h of state.browserSync.history) {
        if (items.length >= limit) break
        if (h.source === 'chrome' && !s.syncHistory) continue
        if (h.source === 'edge' && !s.msSyncHistory) continue
        if (match(h.title, h.url)) {
          push({
            kind: h.source === 'chrome' ? 'Chrome 历史' : 'Edge 历史',
            title: h.title, sub: hostOf(h.url), url: h.url,
          })
        }
      }
    }
    if (q) {
      const all = [
        ...flattenBookmarks(state.bookmarks?.chrome || []),
        ...flattenBookmarks(state.bookmarks?.edge || []),
      ]
      for (const b of all) {
        if (items.length >= 8) break
        if (match(b.name, b.url)) {
          push({ kind: '书签', title: b.name, sub: b.path || hostOf(b.url), url: b.url })
        }
      }
    }
    return items.slice(0, q ? 8 : 5)
  }, [value, state.bookmarks, state.recent, state.browserSync.history, s.engine, s.syncHistory, s.msSyncHistory])

  const open = focused && suggestions.length > 0
  useEffect(() => { cb.onSearchOpen(open) }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  // Chrome 式浮层：建议渲染在 overlay 子 WebView 浮在网页之上，
  // 网页不移动不收缩；overlay 失败才回退 DOM 浮层（App 临时藏网页）
  const domSuggest = open && (!inTauri || overlayFailed)
  useEffect(() => { cb.setDomOverlay('suggest', domSuggest) }, [domSuggest]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!inTauri || overlayFailed) return
    if (open) {
      const r = searchBoxRef.current?.getBoundingClientRect()
      if (!r) return
      suggestShownRef.current = true
      invoke('overlay_show', {
        x: Math.round(r.x), y: 46, width: Math.round(r.width),
        height: suggestions.length * 40 + 12,
        payload: { kind: 'suggest', theme: s.theme, items: suggestions, sel },
      }).catch(() => { suggestShownRef.current = false; setOverlayFailed(true) })
    } else if (suggestShownRef.current) {
      suggestShownRef.current = false
      invoke('overlay_hide').catch(() => {})
    }
  }, [open, suggestions, sel, overlayFailed, s.theme])
  useEffect(() => { setSel(0) }, [value])

  const submit = (url?: string, title?: string) => {
    const target = url || (suggestions[sel]?.url) || toUrl(value, s.engine)
    if (!target) return
    // 搜索引擎决定容器：Google 搜索进 Google 容器，Bing 进 Edge 容器
    cb.openSmart(target, title || suggestions[sel]?.title, containerOfEngine(s.engine))
    setFocused(false)
    inputRef.current?.blur()
  }

  const submitRef = useRef(submit)
  submitRef.current = submit
  const suggestionsRef = useRef(suggestions)
  suggestionsRef.current = suggestions
  useEffect(() => {
    if (!inTauri) return
    let un: (() => void) | undefined
    let cancelled = false
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      const u = await listen<{ type: string; index?: number }>('overlay-action', (e) => {
        if (e.payload.type !== 'suggest') return
        const it = suggestionsRef.current[e.payload.index ?? -1]
        if (it) submitRef.current(it.url, it.title)
      })
      if (cancelled) u(); else un = u
    })()
    return () => { cancelled = true; un?.() }
  }, [])

  const g = state.account.google
  const m = state.account.microsoft
  const acct = g?.loggedIn ? g : m?.loggedIn ? m : null
  const notif = state.notif

  return (
    <div data-theme={s.theme} className={`relative shrink-0 ${animClass(s)}`}
      onMouseEnter={() => cb.showBookmarks()}
      onMouseLeave={() => cb.hideBookmarks()}>
      <div className="flex h-[42px] items-center gap-2 px-3"
        onMouseDown={cb.dragWindow}
        onDoubleClick={(e) => {
          if ((e.target as HTMLElement).closest('button, input')) return
          cb.winAction('max')
        }}>
        {s.winBtnPos === 'left' && <WinButtons s={s} cb={cb} />}
        {/* 后退 / 前进 / 刷新：JetBrains 分组按钮，与搜索框同高居中 */}
        <div className="flex h-8 shrink-0 items-center gap-[1px] rounded-[9px] border"
          style={{ background: 'var(--panel)', borderColor: 'var(--border)' }}>
          <button title="后退" className="btn" style={{ width: 36 }}
            onClick={() => { setCanForward(true); cb.history('back') }}>
            <Icon d="M14.5 5.5 8 12l6.5 6.5" />
          </button>
          <button title="前进" className={`btn ${canForward ? '' : 'off'}`} style={{ width: 36 }}
            disabled={!canForward}
            onClick={() => cb.history('forward')}>
            <Icon d="m9.5 5.5 6.5 6.5-6.5 6.5" />
          </button>
          <span className="mx-[1px] h-5 w-px shrink-0" style={{ background: 'var(--border)' }} />
          <button
            title={state.pageLoading ? '停止加载' : '刷新（长按或右键：清缓存并刷新）'}
            className="btn" style={{ width: 36 }}
            onContextMenu={(e) => { e.preventDefault(); if (!state.pageLoading) cb.clearCacheReload() }}
            onMouseDown={() => {
              longPressRef.current = false
              const t = setTimeout(() => {
                longPressRef.current = true
                if (!state.pageLoading) cb.clearCacheReload()
              }, 650)
              const clear = () => { clearTimeout(t); window.removeEventListener('mouseup', clear) }
              window.addEventListener('mouseup', clear)
            }}
            onClick={() => {
              if (longPressRef.current) { longPressRef.current = false; return }
              cb.history(state.pageLoading ? 'stop' : 'reload')
            }}>
            {state.pageLoading
              ? <Icon d="M6 6l12 12M18 6L6 18" />
              : <Icon d="M20 12a8 8 0 1 1-2.34-5.66M20 3v4h-4" />}
          </button>
        </div>
        {/* 搜索框居中，左右留白自动分配 */}
        <div className="flex min-w-0 flex-1 justify-center px-2">
          <div ref={searchBoxRef} className="flex h-8 w-full max-w-[888px] min-w-0 items-center gap-1 overflow-hidden rounded-lg border pr-[3px] pl-0.5 shadow-sm"
            style={{ background: 'var(--panel-solid)', borderColor: 'var(--border-strong)' }}>
            <button title="搜索" className="btn" style={{ color: 'var(--muted)', width: 28, height: 26 }} onClick={() => submit()}>
              <Icon circle d="m20 20-3.8-3.8" />
            </button>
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
              className="mono min-w-0 flex-1 bg-transparent text-[13.5px] outline-none"
              style={{ color: 'var(--text)' }}
            />
            <span className="flex h-[26px] shrink-0 items-center gap-[2px] rounded-[7px] p-[2px]" style={{ background: 'var(--bg)' }}>
              {([['google', 'Google'], ['bing', 'Bing']] as const).map(([k, label]) => (
                <button key={k} onMouseDown={(e) => e.preventDefault()} onClick={() => cb.updateSettings({ engine: k })}
                  className="flex h-[22px] items-center justify-center gap-1.5 rounded-[5px] px-2.5 text-[12px] leading-none"
                  style={s.engine === k
                    ? { background: 'var(--panel-solid)', color: 'var(--text)', fontWeight: 600, boxShadow: '0 1px 3px rgba(20,26,38,.14)' }
                    : { color: 'var(--muted)' }}>
                  {k === 'google' ? <GoogleLogo size={13} /> : <MicrosoftLogo size={13} />}
                  {label}
                </button>
              ))}
            </span>
          </div>
        </div>
        {/* 书签固定 + 账号 */}
        <button
          title={s.bookmarkPinned ? '书签行已固定常显，点击取消固定（恢复自动隐藏）' : '固定书签行常显'}
          aria-pressed={s.bookmarkPinned}
          data-testid="bookmark-pin"
          data-no-drag="1"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); cb.togglePin(!s.bookmarkPinned) }}
          className="flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg border px-2"
          style={s.bookmarkPinned
            ? { background: 'var(--text)', color: 'var(--panel-solid)', borderColor: 'var(--text)', minWidth: 32 }
            : { background: 'var(--panel)', color: 'var(--text-2)', borderColor: 'var(--border)', minWidth: 32 }}
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill={s.bookmarkPinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" style={{ pointerEvents: 'none' }}>
            <path d="M12.6 2.6 21.4 11.4a2 2 0 0 1 0 2.8l-7.2 7.2a2 2 0 0 1-2.8 0L2.6 12.6A2 2 0 0 1 2 11.2V4a2 2 0 0 1 2-2h7.2a2 2 0 0 1 1.4.6Z" />
            <circle cx="7.5" cy="7.5" r="1.6" fill={s.bookmarkPinned ? 'var(--panel-solid)' : 'currentColor'} stroke="none" />
          </svg>
          {s.bookmarkPinned && <span className="text-[12px] font-semibold" style={{ pointerEvents: 'none' }}>已固定</span>}
        </button>
        <button
          onClick={() => cb.openSettings('账号与同步')}
          title={acct ? `${acct.name}（${acct.email}）· ${acct.provider === 'google' ? 'Google' : 'Microsoft'} 已登录` : '未登录，点击去登录 Google / Microsoft'}
          className="flex h-8 shrink-0 items-center gap-2 rounded-lg px-2"
          style={{ color: 'var(--text-2)' }}
          onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--hover)' }}
          onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
        >
          <span className="relative flex size-[26px] shrink-0 items-center justify-center rounded-full text-xs"
            style={{ background: 'var(--border)', color: 'var(--muted)' }}>
            {acct?.avatar
              ? <img src={acct.avatar} alt="" className="size-[26px] rounded-full object-cover" />
              : acct ? <b style={{ color: 'var(--text)' }}>{(acct.name || '?').slice(0, 1).toUpperCase()}</b> : '?'}
            <span className="absolute -right-[4px] -bottom-[4px] flex size-[16px] items-center justify-center rounded-full border shadow"
              title={acct?.provider === 'microsoft' ? 'Microsoft 账号' : 'Google 账号'}
              style={{ background: '#fff', borderColor: 'var(--border)' }}>
              <ContainerLogo container={acct?.provider === 'microsoft' ? 'microsoft' : 'google'} size={11} />
            </span>
          </span>
          {s.showAccountName && (
            <b className="max-w-[80px] truncate text-[13px] font-medium"
              style={{ color: acct ? 'var(--text)' : 'var(--muted)' }}>
              {acct ? acct.name : state.account.fetching ? '检测中…' : '未登录'}
            </b>
          )}
        </button>
        {s.winBtnPos === 'right' && <WinButtons s={s} cb={cb} />}
      </div>

      {/* 搜索建议：绝对定位浮层覆盖，主面板尺寸位置不变 */}
      {domSuggest && (
        <div data-testid="search-suggestions" className="anim-pop absolute top-[46px] right-0 left-0 z-50 mx-auto w-[min(888px,calc(100%-24px))] rounded-xl border p-1.5 shadow-lg"
          style={{ background: 'var(--panel-solid)', borderColor: 'var(--border)' }}>
          {suggestions.map((it, i) => (
            <button
              key={i}
              onMouseDown={(e) => { e.preventDefault(); submit(it.url, it.title) }}
              onMouseEnter={() => setSel(i)}
              className="flex h-10 w-full items-center gap-3 rounded-lg px-3 text-left text-[13.5px]"
              style={i === sel
                ? { background: 'var(--selected)', color: 'var(--text)', fontWeight: 600 }
                : { color: 'var(--text-2)' }}
            >
              {it.kind === '书签' || it.kind === '最近打开' || it.kind === '直达'
                ? <Favicon url={it.url} size={18} />
                : <span className="flex size-[18px] shrink-0 items-center justify-center" style={{ color: 'var(--muted)' }}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.8-3.8" /></svg>
                  </span>}
              <span className="min-w-0 flex-1 truncate">
                {it.title}
                {it.sub && <small className="ml-2 text-xs font-normal" style={{ color: 'var(--muted)' }}>{it.sub}</small>}
              </span>
              <span className="shrink-0 text-[11.5px]" style={{ color: 'var(--muted)' }}>{i === sel ? '↵ 打开' : it.kind}</span>
            </button>
          ))}
        </div>
      )}

      {/* 通知预览：绝对定位浮层覆盖，不挤压主面板 */}
      {notif && s.notifPos !== 'off' && (
        <div className="anim-notif absolute top-[46px] right-3 z-50 w-[360px] max-w-[calc(100%-24px)] rounded-xl border p-4 shadow-lg"
          style={{ background: 'var(--panel-solid)', borderColor: 'var(--border)' }}>
          <div className="flex items-center gap-2 text-xs tracking-wider" style={{ color: 'var(--muted)' }}>
            <span className="font-bold text-red-500">M</span>新邮件
            <button className="btn ml-auto" onClick={cb.closeNotif}>×</button>
          </div>
          <div className="mt-1 font-semibold">{notif.title}</div>
          <p className="mt-1 text-sm leading-relaxed" style={{ color: 'var(--muted)' }}>{notif.body}</p>
          <div className="mt-3.5 flex gap-2">
            <button className="flex h-8 items-center rounded-lg px-4 text-sm font-semibold"
              style={{ background: 'var(--text)', color: 'var(--panel-solid)' }} onClick={cb.closeNotif}>打开</button>
            <button className="flex h-8 items-center rounded-lg border px-4 text-sm"
              style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }} onClick={cb.closeNotif}>忽略</button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---------- 书签行：单行 G/M 切换 + 横滑 + 文件夹下拉（文档流展开） ----------
export function BookmarkRow({ state, cb }: { state: TopState; cb: TopCallbacks }) {
  const s = state.settings
  const source: BookmarkSource = s.bookmarkSource
  const nodes = (source === 'google' ? state.bookmarks?.chrome : state.bookmarks?.edge) || []
  const [openFolder, setOpenFolder] = useState<{ key: string; node: BmNode } | null>(null)
  const [openSub, setOpenSub] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const [canLeft, setCanLeft] = useState(false)
  const [canRight, setCanRight] = useState(false)
  const dragRef = useRef<{ x: number; left: number; moved: boolean } | null>(null)
  const updateArrows = () => {
    const el = scrollRef.current
    if (!el) return
    setCanLeft(el.scrollLeft > 4)
    setCanRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4)
  }
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollLeft = 0
    updateArrows()
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY
      if (delta) { e.preventDefault(); el.scrollLeft += delta }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    const ro = new ResizeObserver(updateArrows)
    ro.observe(el)
    return () => { el.removeEventListener('wheel', onWheel); ro.disconnect() }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, nodes.length])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpenFolder(null) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // 下拉打开状态上报 App：浮层覆盖期间临时隐藏内容 WebView，
  // 主面板矩形不变；组件卸载（书签行收起）时确保恢复。
  useEffect(() => { cb.onDropdownOpen(!!openFolder) }, [openFolder]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => cb.onDropdownOpen(false), []) // eslint-disable-line react-hooks/exhaustive-deps

  const rootRef = useRef<HTMLDivElement>(null)
  const [overlayFailed, setOverlayFailed] = useState(false)
  const dropdownShownRef = useRef(false)
  const domDropdown = !!openFolder && (!inTauri || overlayFailed)
  useEffect(() => { cb.setDomOverlay('bookmark', domDropdown) }, [domDropdown]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!inTauri || overlayFailed) return
    if (openFolder?.node.children) {
      const r = rootRef.current?.getBoundingClientRect()
      if (!r) return
      dropdownShownRef.current = true
      invoke('overlay_show', {
        x: Math.round(r.x), y: Math.round(r.bottom),
        width: Math.round(Math.min(560, r.width)),
        height: Math.min(320, openFolder.node.children.length * 36 + 12),
        payload: { kind: 'bookmark', theme: s.theme, name: openFolder.node.name, items: openFolder.node.children },
      }).catch(() => { dropdownShownRef.current = false; setOverlayFailed(true) })
    } else if (dropdownShownRef.current) {
      dropdownShownRef.current = false
      invoke('overlay_hide').catch(() => {})
    }
  }, [openFolder, overlayFailed, s.theme])
  const openBookmarkRef = useRef<(url: string, name: string) => void>(() => {})
  useEffect(() => {
    if (!inTauri) return
    let un: (() => void) | undefined
    let cancelled = false
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      const u = await listen<{ type: string; url?: string; name?: string }>('overlay-action', (e) => {
        if (e.payload.type === 'bookmark' && e.payload.url) {
          openBookmarkRef.current(e.payload.url, e.payload.name || '')
        }
      })
      if (cancelled) u(); else un = u
    })()
    return () => { cancelled = true; un?.() }
  }, [])
  useEffect(() => {
    if (!openFolder) return
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpenFolder(null)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [openFolder])

  const openBookmark = (n: BmNode) => {
    if (!n.url) return
    setOpenFolder(null)
    // 书签 G/M 行决定容器：Google 书签进 Google 容器，Microsoft 收藏进 Edge 容器
    cb.openSmart(n.url, n.name, source)
    cb.hideBookmarks(true)
  }

  openBookmarkRef.current = (url, name) => {
    setOpenFolder(null)
    cb.openSmart(url, name, source)
    cb.hideBookmarks(true)
  }

  // 文件夹内容：子文件夹点击在面板内展开（不再悬停飞出，避免被网页层盖住）
  const menuItems = (items: BmNode[], depth: number): React.ReactNode => (
    <div>
      {items.length === 0 && <div className="px-3 py-2.5 text-[13px]" style={{ color: 'var(--muted)' }}>这个文件夹是空的</div>}
      {items.map((n, i) => {
        const key = `${depth}-${i}-${n.name}`
        return (
          <div key={key}>
            <button
              onClick={() => {
                if (n.children) setOpenSub(openSub === key ? null : key)
                else openBookmark(n)
              }}
              className="flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-left text-[13.5px]"
              style={{ color: 'var(--text-2)', paddingLeft: 12 + depth * 18 }}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--hover)' }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
            >
              {n.children
                ? <span className="shrink-0 text-[15px] leading-none">📁</span>
                : <Favicon url={n.url} size={16} />}
              <span className="min-w-0 flex-1 truncate">{n.name}</span>
              {n.children && <span className="shrink-0 text-[11px]" style={{ color: 'var(--muted)' }}>{openSub === key ? '⌄' : '›'}</span>}
            </button>
            {n.children && openSub === key && menuItems(n.children, depth + 1)}
          </div>
        )
      })}
    </div>
  )

  return (
    <div ref={rootRef} data-testid="bookmark-row" data-theme={s.theme} className={`relative shrink-0 ${animClass(s)}`}
      onMouseEnter={() => cb.keepBookmarks()}
      onMouseLeave={() => { if (!openFolder) cb.hideBookmarks() }}>
      <div className="anim-fade flex h-[42px] items-center gap-1 overflow-hidden border px-3"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)', borderRadius: '18px 18px 0 0', borderBottom: 'none' }}>
        <button
          title={source === 'google' ? '现在展示 Google 书签，点击切换到 Microsoft 收藏' : '现在展示 Microsoft 收藏，点击切换到 Google 书签'}
          onClick={() => {
            setOpenFolder(null)
            cb.updateSettings({ bookmarkSource: source === 'google' ? 'microsoft' : 'google' })
          }}
          className="btn relative shrink-0 border"
          style={{ background: '#fff', borderColor: 'var(--border)' }}
        >
          <ContainerLogo container={source} size={18} />
          <span className="absolute -right-[3px] -bottom-[3px] flex size-[14px] border border-white items-center justify-center rounded-full text-[8px] text-white"
            style={{ background: 'var(--accent)' }}>⇄</span>
        </button>
        <div className="relative flex min-w-0 flex-1 items-center">
          {canLeft && (
            <>
              <div className="pointer-events-none absolute top-0 bottom-0 left-0 z-10 w-10"
                style={{ background: 'linear-gradient(to right, var(--panel), transparent)' }} />
              <button title="向左滑" className="btn absolute left-[2px] z-20 shadow"
                style={{ background: 'var(--panel-solid)', border: '1px solid var(--border)', width: 28, height: 28 }}
                onClick={() => scrollRef.current?.scrollBy({ left: -320, behavior: 'smooth' })}>‹</button>
            </>
          )}
          {canRight && (
            <>
              <div className="pointer-events-none absolute top-0 right-0 bottom-0 z-10 w-10"
                style={{ background: 'linear-gradient(to left, var(--panel), transparent)' }} />
              <button title="向右滑，还有更多书签" className="btn absolute right-[2px] z-20 shadow"
                style={{ background: 'var(--panel-solid)', border: '1px solid var(--border)', width: 28, height: 28 }}
                onClick={() => scrollRef.current?.scrollBy({ left: 320, behavior: 'smooth' })}>›</button>
            </>
          )}
          <div
            key={source}
            ref={scrollRef}
            onScroll={updateArrows}
            onPointerDown={(e) => {
              dragRef.current = { x: e.clientX, left: scrollRef.current?.scrollLeft || 0, moved: false }
            }}
            onPointerMove={(e) => {
              const d = dragRef.current
              const el = scrollRef.current
              if (!d || !el || e.buttons !== 1) return
              const dx = e.clientX - d.x
              if (Math.abs(dx) > 4) d.moved = true
              if (d.moved) el.scrollLeft = d.left - dx
            }}
            onPointerUp={() => { setTimeout(() => { dragRef.current = null }, 0) }}
            onClickCapture={(e) => {
              if (dragRef.current?.moved) { e.preventDefault(); e.stopPropagation() }
            }}
            className="no-scrollbar flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto whitespace-nowrap"
            style={{ cursor: 'grab' }}
          >
            {nodes.length === 0 && (
              <span className="px-3 text-[13px]" style={{ color: 'var(--muted)' }}>
                {state.bookmarks ? `没有读到 ${source === 'google' ? 'Google' : 'Microsoft'} 收藏（见设置说明）` : '正在读取收藏…'}
              </span>
            )}
            {nodes.map((n, i) => (
              <button
                key={i}
                onClick={() => {
                  if (!n.children) { openBookmark(n); return }
                  const key = `${source}-${i}`
                  setOpenSub(null)
                  setOpenFolder(openFolder?.key === key ? null : { key, node: n })
                }}
                className="flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-[13px]"
                style={openFolder?.key === `${source}-${i}`
                  ? { background: 'var(--hover)', color: 'var(--text)', fontWeight: 600 }
                  : { color: 'var(--text-2)' }}
                onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--hover)' }}
                onMouseLeave={(e) => { e.currentTarget.style.background = openFolder?.key === `${source}-${i}` ? 'var(--hover)' : 'transparent' }}
              >
                {n.children
                  ? <span className="text-[14px] leading-none">📁</span>
                  : <Favicon url={n.url} size={16} />}
                {n.name}
                {n.children && <span className="text-[10px]" style={{ color: 'var(--muted)' }}>⌄</span>}
              </button>
            ))}
          </div>
        </div>
        {openFolder && (
          <button title="收起文件夹" className="btn shrink-0" onClick={() => setOpenFolder(null)}>×</button>
        )}
      </div>
      {/* 文件夹下拉：绝对定位浮层覆盖网页，最高 320px 内滚，主面板不变 */}
      {domDropdown && openFolder?.node.children && (
        <div data-testid="bookmark-dropdown" className="anim-pop scroll-thin absolute top-full left-0 z-50 max-h-[320px] w-[min(560px,100%)] overflow-y-auto rounded-b-xl border px-1.5 py-1.5 shadow-lg"
          style={{ background: 'var(--panel-solid)', borderColor: 'var(--border)', borderTop: 'none' }}>
          <div>{menuItems(openFolder.node.children, 0)}</div>
        </div>
      )}
    </div>
  )
}
