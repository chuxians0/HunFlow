import { useCallback, useEffect, useRef, useState } from 'react'
import { GlassCard } from '@/components/liquid-glass/glass-card'
import { inTauri, invoke, loadSettings, type Settings } from './shared'

// v0.1 说明：汽水 / 网易云真实播放与实时歌词尚未接通。
// 这里的歌名与歌词是明确标注的「示例演示」，只用来验证液态玻璃组件的
// 触碰、展开、拖动手感；登录按钮会在主窗口程序内打开各自网页版登录页。

type DemoSong = { title: string; artist: string; lyric: string; hue: number }
const DEMO: DemoSong[] = [
  { title: '示例歌曲一', artist: '示例歌手', lyric: '歌词逐字唱到哪里，就亮到哪里', hue: 205 },
  { title: '示例歌曲二', artist: '示例歌手', lyric: '换一首歌，封面和歌名一起滑动切换', hue: 340 },
  { title: '示例歌曲三', artist: '示例歌手', lyric: '拖动这个组件，可以放到页面任何地方', hue: 38 },
]
const LOGIN_URLS = {
  qishui: { label: '汽水音乐', url: 'https://music.douyin.com/' },
  netease: { label: '网易云', url: 'https://music.163.com/' },
} as const
type Source = keyof typeof LOGIN_URLS

async function setWinSize(w: number, h: number, anchorBottom: boolean) {
  if (!inTauri) return
  const { getCurrentWindow, LogicalSize, LogicalPosition } = await import('@tauri-apps/api/window')
  const win = getCurrentWindow()
  const scale = await win.scaleFactor()
  const pos = await win.outerPosition()
  const size = await win.outerSize()
  const oldH = size.height / scale
  await win.setSize(new LogicalSize(w, h))
  if (anchorBottom) {
    await win.setPosition(new LogicalPosition(pos.x / scale, pos.y / scale + (oldH - h)))
  }
}

export default function MusicWidget() {
  const [settings, setSettings] = useState<Settings>(loadSettings)
  const [expanded, setExpanded] = useState(() => new URLSearchParams(location.search).has('expanded'))
  const [hover, setHover] = useState(false)
  const [playing, setPlaying] = useState(true)
  const [idx, setIdx] = useState(0)
  const [progress, setProgress] = useState(0.32)
  const [source, setSource] = useState<Source>('qishui')
  const dragRef = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  const song = DEMO[idx]
  const tint = 1 - settings.glassIntensity * 0.55

  useEffect(() => {
    document.body.style.background = inTauri ? 'transparent' : ''
    if (!inTauri) return
    let un: (() => void) | undefined
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      un = await listen<Settings>('settings-changed', (e) => setSettings(e.payload))
      const saved = localStorage.getItem('hunflow-music-pos')
      if (saved) {
        const { dx, dy } = JSON.parse(saved)
        await invoke('place_music', { dx, dy }).catch(() => {})
      }
      const { getCurrentWindow } = await import('@tauri-apps/api/window')
      await getCurrentWindow().show()
    })()
    return () => un?.()
  }, [])

  useEffect(() => {
    if (!playing) return
    const t = setInterval(() => setProgress((p) => (p >= 1 ? 0 : p + 0.004)), 120)
    return () => clearInterval(t)
  }, [playing])

  const resize = useCallback((mode: 'icon' | 'hover' | 'capsule') => {
    if (mode === 'capsule') setWinSize(480, 236, true)
    else if (mode === 'hover') setWinSize(292, 96, true)
    else setWinSize(96, 96, true)
  }, [])

  const toggleExpand = () => {
    const next = !expanded
    setExpanded(next)
    resize(next ? 'capsule' : hover ? 'hover' : 'icon')
  }

  // 点击与拖动自动区分：移动超过 5px 才开始原生拖窗
  const onPointerDown = (e: React.PointerEvent) => {
    dragRef.current = { x: e.clientX, y: e.clientY, moved: false }
  }
  const onPointerMove = async (e: React.PointerEvent) => {
    const d = dragRef.current
    if (!d || d.moved) return
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5) {
      d.moved = true
      if (inTauri) {
        const { getCurrentWindow } = await import('@tauri-apps/api/window')
        await getCurrentWindow().startDragging()
      }
    }
  }
  const onPointerUp = async () => {
    const d = dragRef.current
    dragRef.current = null
    if (d?.moved && inTauri) {
      const rel = await invoke<{ dx: number; dy: number }>('snap_music').catch(() => null)
      if (rel) localStorage.setItem('hunflow-music-pos', JSON.stringify(rel))
    }
  }
  const clickIfNotDragged = (fn: () => void) => () => {
    if (!dragRef.current?.moved) fn()
  }

  const openLogin = async () => {
    if (inTauri) {
      const { emitTo } = await import('@tauri-apps/api/event')
      await emitTo('main', 'open-url', { url: LOGIN_URLS[source].url, title: LOGIN_URLS[source].label })
    } else {
      window.open(LOGIN_URLS[source].url, '_blank')
    }
  }

  const cover = (size: number, radius: string) => (
    <div
      className="flex shrink-0 items-center justify-center text-white shadow-lg"
      style={{
        width: size, height: size, borderRadius: radius, fontSize: size * 0.42,
        background: `conic-gradient(from 210deg, hsl(${song.hue} 85% 45%), #111 55%, hsl(${song.hue} 85% 45%))`,
        filter: playing ? 'none' : 'grayscale(.8)',
        transition: 'filter .3s',
      }}
    >
      ♪
    </div>
  )
  const ctlBtn = (glyph: string, onClick: () => void, big = false) => (
    <button
      onClick={(e) => { e.stopPropagation(); onClick() }}
      onPointerDown={(e) => e.stopPropagation()}
      className={`flex items-center justify-center rounded-full transition-transform hover:scale-110 active:scale-95 ${big ? 'bg-neutral-900 text-white shadow-lg' : 'bg-white/60 text-neutral-900 shadow'}`}
      style={{ width: big ? 52 : 40, height: big ? 52 : 40, fontSize: big ? 18 : 15 }}
    >
      {glyph}
    </button>
  )
  const prev = () => { setIdx((idx + DEMO.length - 1) % DEMO.length); setProgress(0) }
  const next = () => { setIdx((idx + 1) % DEMO.length); setProgress(0) }
  const chars = [...song.lyric]
  const lit = Math.floor(chars.length * progress)

  if (!settings.musicEnabled) return null

  return (
    <div
      className={`flex h-full w-full ${expanded ? 'items-end justify-center' : 'items-end justify-start'} p-2`}
      style={inTauri ? undefined : { background: 'linear-gradient(135deg,#bae6fd,#fbcfe8 55%,#fde68a)' }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
    >
      {!expanded ? (
        <div
          className="flex items-center gap-2"
          onMouseEnter={() => { setHover(true); resize('hover') }}
          onMouseLeave={() => { setHover(false); resize('icon') }}
        >
          <div onClick={clickIfNotDragged(toggleExpand)} title="点击展开歌词，按住可拖动">
            <GlassCard live tint={tint} blur={2} className="flex size-[72px] cursor-pointer items-center justify-center !rounded-full p-0">
              {cover(52, '50%')}
            </GlassCard>
          </div>
          <div
            className="overflow-hidden transition-all duration-300"
            style={{ width: hover ? 168 : 0, opacity: hover ? 1 : 0 }}
          >
            <GlassCard live tint={tint} blur={2} className="flex items-center justify-center gap-2 !rounded-full px-3 py-2">
              {ctlBtn('⏮', prev)}
              {ctlBtn(playing ? '⏸' : '▶', () => setPlaying(!playing), true)}
              {ctlBtn('⏭', next)}
            </GlassCard>
          </div>
          {hover && (
            <div className="absolute bottom-[92px] left-3 whitespace-nowrap rounded-full bg-neutral-900/85 px-3 py-1 text-xs text-white">
              {song.title} · {song.artist}（示例）
            </div>
          )}
        </div>
      ) : (
        <GlassCard live tint={tint} blur={2} className="anim-pop w-[460px] !rounded-[30px] px-6 py-5">
          <div className="flex items-center gap-3" onClick={clickIfNotDragged(toggleExpand)} title="点击缩回图标，按住可拖动">
            {cover(46, '14px')}
            <div className="min-w-0">
              <div className="truncate text-[15px] font-semibold">
                {song.title}<span className="ml-2 text-xs font-normal text-neutral-500">{song.artist}</span>
              </div>
              <div className="text-[11px] text-neutral-500">示例演示 · 实时歌词待接通</div>
            </div>
            <div className="ml-auto flex shrink-0 gap-1 rounded-full bg-white/50 p-1" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
              {(Object.keys(LOGIN_URLS) as Source[]).map((s) => (
                <button
                  key={s}
                  onClick={() => setSource(s)}
                  className={`rounded-full px-3 py-1 text-xs ${source === s ? 'bg-neutral-900 font-semibold text-white' : 'text-neutral-600'}`}
                >
                  {LOGIN_URLS[s].label}
                </button>
              ))}
            </div>
          </div>
          <div className="mt-4 text-center text-[19px] font-semibold tracking-wide">
            {chars.map((c, i) => (
              <span key={i} style={{ color: i < lit ? '#111' : 'rgba(17,17,17,.3)', transition: 'color .2s' }}>{c}</span>
            ))}
          </div>
          <div className="mt-4 flex items-center justify-center gap-3">
            {ctlBtn('⏮', prev)}
            {ctlBtn(playing ? '⏸' : '▶', () => setPlaying(!playing), true)}
            {ctlBtn('⏭', next)}
          </div>
          <div className="mt-4 h-1 overflow-hidden rounded bg-neutral-900/15">
            <div className="h-full rounded bg-neutral-900" style={{ width: `${progress * 100}%` }} />
          </div>
          <button
            onClick={(e) => { e.stopPropagation(); openLogin() }}
            onPointerDown={(e) => e.stopPropagation()}
            className="mt-3 w-full rounded-full bg-white/60 py-1.5 text-xs text-neutral-700 shadow-sm transition hover:bg-white"
          >
            登录{LOGIN_URLS[source].label}（程序内打开网页版）
          </button>
        </GlassCard>
      )}
    </div>
  )
}
