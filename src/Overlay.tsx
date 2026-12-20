import { useEffect, useState } from 'react'
import { Favicon } from './Favicon'
import { invoke, type BmNode } from './shared'

// v1.1.2 Chrome 式浮层：搜索建议 / 书签文件夹下拉渲染在这个独立
// 子 WebView 里，浮在网页之上，网页不移动不收缩。主界面通过
// overlay-state 事件下发内容，点击经 overlay_action 命令回传。

type SuggestItem = { kind: string; title: string; sub: string; url: string }
type Payload =
  | { kind: 'suggest'; theme: string; items: SuggestItem[]; sel: number }
  | { kind: 'bookmark'; theme: string; name: string; items: BmNode[] }

const action = (payload: unknown) => { invoke('overlay_action', { payload }).catch(() => {}) }

export default function Overlay() {
  const [data, setData] = useState<Payload | null>(null)
  const [openSub, setOpenSub] = useState<string | null>(null)

  useEffect(() => {
    let un: (() => void) | undefined
    let cancelled = false
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      const u = await listen<Payload>('overlay-state', (e) => {
        setData(e.payload)
        if (e.payload.kind === 'bookmark') setOpenSub(null)
      })
      if (cancelled) u(); else un = u
    })()
    return () => { cancelled = true; un?.() }
  }, [])

  // 书签下拉展开子文件夹后高度变化，通知主界面调整浮层高度
  useEffect(() => {
    if (data?.kind !== 'bookmark') return
    const count = (items: BmNode[], depth: number): number =>
      items.reduce((n, it, i) => n + 1 +
        (it.children && openSub === `${depth}-${i}-${it.name}` ? count(it.children, depth + 1) : 0), 0)
    const h = Math.min(320, count(data.items, 0) * 36 + 12)
    invoke('overlay_resize', { height: h }).catch(() => {})
  }, [data, openSub])

  if (!data) return null

  if (data.kind === 'suggest') {
    return (
      <div data-theme={data.theme} className="h-full w-full p-0">
        <div className="h-full overflow-hidden rounded-xl border p-1.5 shadow-lg"
          style={{ background: 'var(--panel-solid)', borderColor: 'var(--border)' }}>
          {data.items.map((it, i) => (
            <button key={i}
              onMouseDown={(e) => { e.preventDefault(); action({ type: 'suggest', index: i }) }}
              className="flex h-10 w-full items-center gap-3 rounded-lg px-3 text-left text-[13.5px]"
              style={i === data.sel
                ? { background: 'var(--selected)', color: 'var(--text)', fontWeight: 600 }
                : { color: 'var(--text-2)' }}>
              {it.kind === '书签' || it.kind === '最近打开' || it.kind === '直达'
                ? <Favicon url={it.url} size={18} />
                : <span className="flex size-[18px] shrink-0 items-center justify-center" style={{ color: 'var(--muted)' }}>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.8-3.8" /></svg>
                  </span>}
              <span className="min-w-0 flex-1 truncate">
                {it.title}
                {it.sub && <small className="ml-2 text-xs font-normal" style={{ color: 'var(--muted)' }}>{it.sub}</small>}
              </span>
              <span className="shrink-0 text-[11.5px]" style={{ color: 'var(--muted)' }}>{i === data.sel ? '↵ 打开' : it.kind}</span>
            </button>
          ))}
        </div>
      </div>
    )
  }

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
                else if (n.url) action({ type: 'bookmark', url: n.url, name: n.name })
              }}
              className="flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-left text-[13.5px]"
              style={{ color: 'var(--text-2)', paddingLeft: 12 + depth * 18 }}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--hover)' }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent' }}>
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
    <div data-theme={data.theme} className="h-full w-full">
      <div className="scroll-thin h-full overflow-y-auto rounded-b-xl border px-1.5 py-1.5 shadow-lg"
        style={{ background: 'var(--panel-solid)', borderColor: 'var(--border)', borderTop: 'none' }}>
        {menuItems(data.items, 0)}
      </div>
    </div>
  )
}
