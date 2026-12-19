import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { MusicBar, PlaylistPanel } from './MusicWidget'
import { Favicon, hostOf } from './Favicon'
import { ContainerLogo, GoogleLogo, MicrosoftLogo } from './logos'
import {
  emitTo, emptyBrowserSync, invoke, flattenBookmarks, inTauri, loadAccountCache, loadMusic, loadSettings, toUrl,
  containerOfEngine,
  type BmNode, type BookmarkSource, type ChromeState, type Container, type MusicAction, type Settings,
} from './shared'
import './styles.css'

// 浮层图层入口：搜索 / 书签 / 右上角 / 音乐，各是一个主窗口内的透明
// 子 WebView（不是独立窗口），紧贴组件矩形浮在网页之上，不占布局、
// 不缩小页面。v0.1.5 视觉换 JetBrains New UI 岛屿风格：实色面板、
// 细边框、全局按钮统一 32×32 图标居中。组件是纯 props，网页预览时
// 主界面内嵌渲染同一套。

export type ChromeCallbacks = {
  openSmart: (url: string, title?: string, container?: Container) => void
  openNew: (url: string, title?: string, container?: Container) => void
  updateSettings: (patch: Partial<Settings>) => void
  togglePin: (pinned: boolean) => void
  openSettings: (page: string) => void
  showBookmarks: () => void
  keepBookmarks: () => void
  hideBookmarks: () => void
  history: (action: 'back' | 'forward' | 'reload' | 'stop') => void
  clearCacheReload: () => void
  winAction: (action: 'min' | 'max' | 'close') => void
  closeNotif: () => void
  reportHeight: (kind: string, height: number, wide?: boolean) => void
  musicAct: (a: MusicAction) => void
  togglePlaylist: () => void
  closePlaylist: () => void
}

const animClass = (s: Settings) => (!s.macAnim ? 'no-anim' : s.reduceMotion ? 'reduce-motion' : '')

const Icon = ({ d, circle }: { d: string; circle?: boolean }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {circle && <circle cx="11" cy="11" r="7" />}
    <path d={d} />
  </svg>
)

// ---------- 搜索：JetBrains 工具栏式，Mac 普通灰放大镜 ----------
export function SearchChrome(props: { state: ChromeState; cb: ChromeCallbacks }) {
  const { state, cb } = props
  const s = state.settings
  const [value, setValue] = useState('')
  const [focused, setFocused] = useState(false)
  const [sel, setSel] = useState(0)
  const [canForward, setCanForward] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const longPressRef = useRef(false)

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
    // 同步历史记录开启后，搜索建议里出现本机 Chrome/Edge 历史
    if (s.syncHistory || s.msSyncHistory) {
      for (const h of state.browserSync.history) {
        if (items.length >= 8) break
        if (h.source === 'chrome' && !s.syncHistory) continue
        if (h.source === 'edge' && !s.msSyncHistory) continue
        if (!q || h.title.toLowerCase().includes(q) || h.url.toLowerCase().includes(q)) {
          if (!items.some((i) => i.url === h.url)) {
            items.push({
              kind: h.source === 'chrome' ? 'Chrome 历史' : 'Edge 历史',
              title: h.title, sub: hostOf(h.url), url: h.url,
            })
          }
        }
      }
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
  }, [value, state.bookmarks, state.recent, state.browserSync.history, s.engine, s.syncHistory, s.msSyncHistory])

  const open = focused && suggestions.length > 0
  useEffect(() => {
    cb.reportHeight('search', open ? 42 + Math.min(360, suggestions.length * 44 + 16) : 42)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, suggestions.length])
  useEffect(() => { setSel(0) }, [value])

  const submit = (url?: string, title?: string) => {
    const target = url || (suggestions[sel]?.url) || toUrl(value, s.engine)
    if (!target) return
    // 搜索引擎决定容器：Google 搜索进 Google 容器，Bing 进 Edge 容器
    cb.openSmart(target, title || suggestions[sel]?.title, containerOfEngine(s.engine))
    setFocused(false)
    inputRef.current?.blur()
  }

  return (
    <div data-theme={s.theme} className={`relative h-full w-full ${animClass(s)}`}
      onMouseEnter={() => cb.showBookmarks()}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest('button, input')) return
        cb.winAction('max')
      }}>
      <div className="flex h-[42px] items-center gap-2 px-1">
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
              // 长按已触发清缓存时吞掉随后的 click，不重复刷新
              if (longPressRef.current) { longPressRef.current = false; return }
              cb.history(state.pageLoading ? 'stop' : 'reload')
            }}>
            {state.pageLoading
              ? <Icon d="M6 6l12 12M18 6L6 18" />
              : <Icon d="M20 12a8 8 0 1 1-2.34-5.66M20 3v4h-4" />}
          </button>
        </div>
        <div className="flex h-8 min-w-0 flex-1 items-center gap-1 overflow-hidden rounded-lg border pr-[3px] pl-0.5 shadow-sm"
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
              <button key={k} onClick={() => cb.updateSettings({ engine: k })}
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

      {open && (
        <div className="panel-solid anim-pop absolute top-[46px] right-1 left-[124px] rounded-xl p-1.5">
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
    </div>
  )
}

// ---------- 书签：单行切换，JetBrains 实色行 ----------
export function BookmarkChrome(props: { state: ChromeState; cb: ChromeCallbacks }) {
  const { state, cb } = props
  const s = state.settings
  const source: BookmarkSource = s.bookmarkSource
  const nodes = (source === 'google' ? state.bookmarks?.chrome : state.bookmarks?.edge) || []
  const [openFolder, setOpenFolder] = useState<{ key: string; node: BmNode; x: number } | null>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  // 书签很多单行放不完：横向滑动（滚轮/触控板/拖动），左右箭头+边缘渐隐，
  // G/M 切换按钮固定不随滑动。全部书签都能滑到点到，不截断。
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

  const menuHeight = openFolder?.node.children
    ? Math.min(460, openFolder.node.children.length * 38 + 20)
    : 0
  useEffect(() => {
    cb.reportHeight('bookmark', openFolder ? 46 + menuHeight : 42)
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
    // 书签 G/M 行决定容器：Google 书签进 Google 容器，Microsoft 收藏进 Edge 容器
    cb.openSmart(n.url, n.name, source)
    cb.hideBookmarks()
  }

  const menu = (items: BmNode[]): React.ReactNode => (
    <div className="panel-solid scroll-thin max-h-[460px] w-[340px] overflow-y-auto rounded-xl p-1.5">
      {items.length === 0 && <div className="px-3 py-2.5 text-[13px]" style={{ color: 'var(--muted)' }}>这个文件夹是空的</div>}
      {items.map((n, i) => (
        <div key={i} className="group/sub relative">
          <button
            onClick={() => { if (!n.children) openBookmark(n) }}
            className="flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-left text-[13.5px]"
            style={{ color: 'var(--text-2)' }}
            onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--hover)' }}
            onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}
          >
            {n.children
              ? <span className="shrink-0 text-[15px] leading-none">📁</span>
              : <Favicon url={n.url} size={16} />}
            <span className="min-w-0 flex-1 truncate">{n.name}</span>
            {n.children && <span className="shrink-0 text-[11px]" style={{ color: 'var(--muted)' }}>›</span>}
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
    <div data-theme={s.theme} className={`relative h-full w-full ${animClass(s)}`}>
      <div
        ref={stripRef}
        className="anim-fade absolute top-0 right-0 left-0 flex h-[42px] items-center gap-1 overflow-hidden border-b px-3"
        style={{ background: 'var(--panel)', borderColor: 'var(--border)', borderRadius: '18px 18px 0 0' }}
        onMouseEnter={() => cb.keepBookmarks()}
        onMouseLeave={() => { if (!openFolder) cb.hideBookmarks() }}
      >
        <button
          title={source === 'google' ? '现在展示 Google 书签，点击切换到 Microsoft 收藏' : '现在展示 Microsoft 收藏，点击切换到 Google 书签'}
          onClick={() => {
            setOpenFolder(null)
            cb.updateSettings({ bookmarkSource: source === 'google' ? 'microsoft' : 'google' })
          }}
          className="btn relative border"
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
              onClick={(e) => {
                if (!n.children) { openBookmark(n); return }
                const key = `${source}-${i}`
                if (openFolder?.key === key) { setOpenFolder(null); return }
                const strip = stripRef.current?.getBoundingClientRect()
                const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
                setOpenFolder({ key, node: n, x: rect.left - (strip?.left || 0) })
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
      </div>
      {openFolder?.node.children && (
        <div className="anim-pop absolute top-[46px] z-10"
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
  // 乐观状态：点击图标立即翻转，不等主界面广播回来（真机曾点击毫无反应）
  const [pinOpt, setPinOpt] = useState<boolean | null>(null)
  useEffect(() => { setPinOpt(null) }, [s.bookmarkPinned])
  const pinned = pinOpt ?? s.bookmarkPinned

  useEffect(() => {
    cb.reportHeight('corner', notif && s.notifPos !== 'off' ? 272 : 42)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notif, s.notifPos])

  return (
    <div data-theme={s.theme} className={`relative h-full w-full ${animClass(s)}`}
      onMouseEnter={() => cb.showBookmarks()}
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest('button, input')) return
        cb.winAction('max')
      }}>
      <div className="flex h-[42px] items-center justify-end gap-2 px-1">
        <button
          title={pinned ? '书签行已固定常显，点击取消固定（恢复自动隐藏）' : '固定书签行常显'}
          aria-pressed={pinned}
          data-testid="bookmark-pin"
          onClick={() => { setPinOpt(!pinned); cb.togglePin(!pinned) }}
          className="btn border"
          style={pinned
            ? { background: 'var(--text)', color: 'var(--panel-solid)', borderColor: 'var(--text)' }
            : { background: 'var(--panel)', borderColor: 'var(--border)' }}
        >
          <svg width="17" height="17" viewBox="0 0 24 24" fill={pinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
            <path d="M12.6 2.6 21.4 11.4a2 2 0 0 1 0 2.8l-7.2 7.2a2 2 0 0 1-2.8 0L2.6 12.6A2 2 0 0 1 2 11.2V4a2 2 0 0 1 2-2h7.2a2 2 0 0 1 1.4.6Z" />
            <circle cx="7.5" cy="7.5" r="1.6" fill={pinned ? 'var(--text)' : 'currentColor'} stroke="none" />
          </svg>
        </button>
        {(() => {
          const g = state.account.google
          const m = state.account.microsoft
          const acct = g?.loggedIn ? g : m?.loggedIn ? m : null
          return (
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
          )
        })()}
        {s.winBtnPos === 'right' && (
          <div className="flex shrink-0 items-center gap-2 pl-1">
            {s.winBtnStyle === 'mac'
              ? ([['#ff5f57', '✕', 'close'], ['#febc2e', '−', 'min'], ['#28c840', '＋', 'max']] as const).map(([c, g, a]) => (
                <button key={a} onClick={() => cb.winAction(a)}
                  className="win-btn-mac flex size-[13px] items-center justify-center rounded-full text-[9px] text-black/60"
                  style={{ background: c }}><span className="glyph">{g}</span></button>
              ))
              : ([['─', 'min'], ['▢', 'max'], ['✕', 'close']] as const).map(([g, a]) => (
                <button key={a} onClick={() => cb.winAction(a)}
                  className={`btn ${a === 'close' ? 'danger' : ''}`} style={{ width: 44 }}>{g}</button>
              ))}
          </div>
        )}
      </div>

      {notif && s.notifPos !== 'off' && (
        <div className="panel-solid anim-notif absolute top-[46px] right-1 w-[360px] max-w-[calc(100%-8px)] rounded-xl p-4">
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

// ---------- 独立图层入口：与主界面用事件同步状态 ----------
function ChromeLayer({ kind }: { kind: string }) {
  const [state, setState] = useState<ChromeState>(() => ({
    settings: loadSettings(),
    bookmarks: null,
    activeUrl: '',
    recent: [],
    notif: null,
    music: loadMusic(),
    playlistOpen: false,
    account: loadAccountCache(),
    browserSync: emptyBrowserSync, pageLoading: false,
  }))

  useEffect(() => {
    document.body.style.background = 'transparent'
    if (!inTauri) return
    let cancelled = false
    const uns: (() => void)[] = []
    let gotState = false
    let reportTimer: ReturnType<typeof setInterval> | undefined
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      const un = await listen<ChromeState>('chrome-state', (e) => {
        gotState = true
        if (reportTimer) clearInterval(reportTimer)
        setState(e.payload)
      })
      if (cancelled) { un(); return }
      uns.push(un)
      // v0.2.4：就绪只发一次会被主界面异步注册监听错过，图层明明
      // 已显示却被看门狗判未就绪并重载。改：收到索取就重报；
      // 收到主界面状态前每 2 秒重报一次（最多约 30 秒）。
      const report = () => emitTo('main', 'chrome-ready', { kind })
      const un2 = await listen('chrome-ready-request', () => report())
      if (cancelled) { un2(); return }
      uns.push(un2)
      await report()
      let n = 0
      reportTimer = setInterval(() => {
        n += 1
        if (gotState || n > 15) { if (reportTimer) clearInterval(reportTimer); return }
        report()
      }, 2000)
    })()
    return () => { cancelled = true; if (reportTimer) clearInterval(reportTimer); uns.forEach((u) => u()) }
  }, [kind])

  const cb: ChromeCallbacks = {
    openSmart: (url, title, container) => emitTo('main', 'chrome-open', { url, title, container }),
    openNew: (url, title, container) => emitTo('main', 'chrome-open-new', { url, title, container }),
    updateSettings: (patch) => emitTo('main', 'chrome-settings-patch', patch),
    // 发目标状态而非「切换」：事件万一重复到达也不会来回翻转抵消
    // 可靠链路：经 Rust 命令广播（落日志），图层间 emit 只作兜底
    togglePin: (pinned) => {
      invoke('set_bookmark_pinned', { pinned }).catch(() => emitTo('main', 'chrome-toggle-pin', { pinned }))
    },
    openSettings: (page) => emitTo('main', 'chrome-open-settings', { page }),
    showBookmarks: () => emitTo('main', 'chrome-bookmark-show', {}),
    keepBookmarks: () => emitTo('main', 'chrome-bookmark-keep', {}),
    hideBookmarks: () => emitTo('main', 'chrome-bookmark-hide', {}),
    history: (action) => emitTo('main', 'chrome-history', { action }),
    clearCacheReload: () => emitTo('main', 'chrome-clear-cache-reload', {}),
    winAction: (action) => emitTo('main', 'chrome-win', { action }),
    closeNotif: () => emitTo('main', 'chrome-notif-close', {}),
    reportHeight: (k, height, wide) => emitTo('main', 'chrome-size', { kind: k, height, wide: !!wide }),
    musicAct: (a) => emitTo('main', 'chrome-music', a),
    togglePlaylist: () => emitTo('main', 'chrome-playlist-toggle', {}),
    closePlaylist: () => emitTo('main', 'chrome-playlist-close', {}),
  }

  if (kind === 'search') return <SearchChrome state={state} cb={cb} />
  if (kind === 'bookmark') return <BookmarkChrome state={state} cb={cb} />
  if (kind === 'corner') return <CornerChrome state={state} cb={cb} />
  const musicProps = {
    settings: state.settings,
    music: state.music,
    playlistOpen: state.playlistOpen,
    act: cb.musicAct,
    togglePlaylist: cb.togglePlaylist,
    closePlaylist: cb.closePlaylist,
    openUnique: (url: string, title: string) => cb.openNew(url, title),
  }
  if (kind === 'playlist') return <PlaylistPanel {...musicProps} />
  return <MusicBar {...musicProps} />
}

const kind = location.hash.replace('#', '') || new URLSearchParams(location.search).get('kind')
if (kind) {
  createRoot(document.getElementById('root')!).render(
    <React.StrictMode><ChromeLayer kind={kind} /></React.StrictMode>,
  )
}
