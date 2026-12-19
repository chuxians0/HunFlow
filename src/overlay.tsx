import React, { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import MusicWidget from './MusicWidget'
import { Favicon } from './Favicon'
import { inTauri, invoke, loadSettings, type Settings } from './shared'
import './styles.css'

// 覆盖层窗口入口：音乐组件与书签下拉各一个透明窗口，跟随主窗口（Rust 同步），
// 真正浮在原生网页层之上，不推挤网页。kind 由 URL 参数决定。

type BmNode = { name: string; url?: string; children?: BmNode[] }

async function emitToMain(event: string, payload: unknown) {
  if (!inTauri) return
  const { emitTo } = await import('@tauri-apps/api/event')
  await emitTo('main', event, payload)
}

function MusicOverlay() {
  const [settings, setSettings] = useState<Settings>(loadSettings)
  const [mainSize, setMainSize] = useState({ w: 1440, h: 900 })

  useEffect(() => {
    document.body.style.background = 'transparent'
    if (!inTauri) return
    const uns: (() => void)[] = []
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      uns.push(await listen<Settings>('settings-changed', (e) => setSettings(e.payload)))
      uns.push(await listen<{ w: number; h: number }>('main-size', (e) => setMainSize(e.payload)))
      // 请主窗口报一次当前尺寸，免得初始位置按默认尺寸算
      emitToMain('music-ready', {})
    })()
    return () => uns.forEach((u) => u())
  }, [])

  return (
    <MusicWidget
      settings={settings}
      mainSize={mainSize}
      openUrl={(url, title) => emitToMain('open-url', { url, title })}
      report={(x, y, w, h, visible) => {
        if (inTauri) invoke('overlay_set', { kind: 'music', x, y, width: w, height: h, visible }).catch(() => {})
      }}
    />
  )
}

function DropdownOverlay() {
  const [nodes, setNodes] = useState<BmNode[]>(() =>
    new URLSearchParams(location.search).has('demo')
      ? [
          { name: '一个 Vue 3 UI 框架 | Element Plus', url: 'https://element-plus.org/zh-CN/' },
          { name: 'Kimi.ai - 帮你看更大的世界', url: 'https://kimi.moonshot.cn/' },
          { name: '子文件夹示例', children: [{ name: 'Apache ECharts', url: 'https://echarts.apache.org/' }] },
        ]
      : [])

  useEffect(() => {
    document.body.style.background = 'transparent'
    if (!inTauri) return
    const uns: (() => void)[] = []
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      uns.push(await listen<{ nodes: BmNode[] }>('dropdown-show', (e) => setNodes(e.payload.nodes)))
    })()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        invoke('overlay_hide', { kind: 'dropdown' }).catch(() => {})
        emitToMain('dropdown-closed', {})
      }
    }
    window.addEventListener('keydown', onKey)
    return () => { uns.forEach((u) => u()); window.removeEventListener('keydown', onKey) }
  }, [])

  const open = (n: BmNode) => {
    if (!n.url) return
    emitToMain('dropdown-open', { url: n.url, title: n.name })
    if (inTauri) invoke('overlay_hide', { kind: 'dropdown' }).catch(() => {})
  }

  // Chrome 书签栏式下拉：纯白菜单、圆角、阴影、真实图标+标题一行、
  // 悬停高亮、过长滚动、子文件夹右箭头飞出子菜单。
  const menu = (items: BmNode[]): React.ReactNode => (
    <div className="anim-fade max-h-full w-[330px] overflow-y-auto rounded-xl border border-neutral-200 bg-white py-1.5 shadow-[0_16px_44px_rgba(0,0,0,.18)]">
      {items.length === 0 && <div className="px-4 py-2 text-[13px] text-neutral-400">这个文件夹是空的</div>}
      {items.map((n, i) => (
        <div key={i} className="group/sub relative">
          <button
            onClick={() => { if (!n.children) open(n) }}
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
              {menu(n.children)}
            </div>
          )}
        </div>
      ))}
    </div>
  )

  return <div className="h-full p-1">{menu(nodes)}</div>
}

const kind = new URLSearchParams(location.search).get('kind')
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>{kind === 'dropdown' ? <DropdownOverlay /> : <MusicOverlay />}</React.StrictMode>,
)
