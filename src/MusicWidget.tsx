import { useEffect, useRef, useState } from 'react'
import { GlassCard } from '@/components/liquid-glass/glass-card'
import type { Settings } from './shared'

// 音乐组件直接内嵌在主窗口 DOM 里（v0.1.1 起取消独立悬浮窗），
// 随主窗口移动 / 最小化 / 缩放天然跟随，不会被裁切或落在窗口外。
// 汽水 / 网易云真实播放与实时歌词尚未接通，歌名歌词是标注「示例」的演示；
// 登录按钮通过 openUrl 在主窗口程序内打开网页版，绝不跳外部浏览器。

type DemoSong = { title: string; artist: string; lyric: string; hue: number }
const DEMO: DemoSong[] = [
  { title: '示例歌曲一', artist: '示例歌手', lyric: '歌词逐字唱到哪里，就亮到哪里', hue: 205 },
  { title: '示例歌曲二', artist: '示例歌手', lyric: '换一首歌，封面和歌名一起滑动切换', hue: 340 },
  { title: '示例歌曲三', artist: '示例歌手', lyric: '拖动这个组件，可以放到窗口任何地方', hue: 38 },
]
const LOGIN_URLS = {
  qishui: { label: '汽水音乐', url: 'https://music.douyin.com/' },
  netease: { label: '网易云', url: 'https://music.163.com/' },
} as const
type Source = keyof typeof LOGIN_URLS
export type MusicRect = { x: number; y: number; w: number; h: number }

const SIZES = {
  icon: { w: 88, h: 112 },
  hover: { w: 300, h: 112 },
  capsule: { w: 480, h: 264 },
} as const
const MARGIN = 16
const POS_KEY = 'hunflow-music-pos-v2'

function clampPos(x: number, y: number, w: number, h: number) {
  return {
    x: Math.min(Math.max(x, MARGIN), Math.max(MARGIN, window.innerWidth - w - MARGIN)),
    y: Math.min(Math.max(y, MARGIN), Math.max(MARGIN, window.innerHeight - h - MARGIN)),
  }
}
function loadPos() {
  try {
    const p = JSON.parse(localStorage.getItem(POS_KEY) || 'null')
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return p as { x: number; y: number }
  } catch { /* 坏坐标直接丢弃，用默认位置自愈 */ }
  return { x: MARGIN, y: window.innerHeight - SIZES.icon.h - MARGIN }
}

export default function MusicWidget(props: {
  settings: Settings
  openUrl: (url: string, title: string) => void
  onRect: (r: MusicRect | null) => void
}) {
  const { settings, openUrl, onRect } = props
  const [expanded, setExpanded] = useState(() => new URLSearchParams(location.search).has('music-expanded'))
  const [hover, setHover] = useState(false)
  const [playing, setPlaying] = useState(true)
  const [idx, setIdx] = useState(0)
  const [progress, setProgress] = useState(0.32)
  const [source, setSource] = useState<Source>('qishui')
  const [pos, setPos] = useState(loadPos)
  const dragRef = useRef<{ dx: number; dy: number; moved: boolean } | null>(null)
  const song = DEMO[idx]
  const tint = 1 - settings.glassIntensity * 0.55
  const size = expanded ? SIZES.capsule : hover ? SIZES.hover : SIZES.icon
  // 展开/悬停时以左下角为锚点生长，位置始终钳制在主窗口内
  const clamped = clampPos(pos.x, pos.y, size.w, size.h)

  useEffect(() => {
    if (!settings.musicEnabled) { onRect(null); return }
    onRect({ x: clamped.x, y: clamped.y, w: size.w, h: size.h })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clamped.x, clamped.y, size.w, size.h, settings.musicEnabled])

  useEffect(() => {
    const onResize = () => setPos((p) => clampPos(p.x, p.y, size.w, size.h))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [size.w, size.h])

  useEffect(() => {
    if (!playing) return
    const t = setInterval(() => setProgress((p) => (p >= 1 ? 0 : p + 0.004)), 120)
    return () => clearInterval(t)
  }, [playing])

  if (!settings.musicEnabled) return null

  // 拖动用 window 级监听，不做 setPointerCapture：
  // capture 会把后续 click 的目标劫持到容器，图标/胶囊的 onClick 永远不触发
  //（v0.1.1 点击审计实测抓到的问题）。
  const onPointerDown = (e: React.PointerEvent) => {
    const startX = e.clientX
    const startY = e.clientY
    const origX = clamped.x
    const origY = clamped.y
    dragRef.current = { dx: startX - origX, dy: startY - origY, moved: false }
    const move = (ev: PointerEvent) => {
      const d = dragRef.current
      if (!d) return
      const nx = ev.clientX - d.dx
      const ny = ev.clientY - d.dy
      if (Math.hypot(nx - origX, ny - origY) > 4) d.moved = true
      if (d.moved) setPos(clampPos(nx, ny, size.w, size.h))
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      const d = dragRef.current
      // click 事件在 pointerup 之后触发，延迟清 moved 标记让 click 能判断
      setTimeout(() => { dragRef.current = null }, 0)
      if (!d?.moved) return
      setPos((cur) => {
        let { x, y } = clampPos(cur.x, cur.y, size.w, size.h)
        if (x < MARGIN + 32) x = MARGIN
        if (window.innerWidth - (x + size.w) < MARGIN + 32) x = window.innerWidth - size.w - MARGIN
        if (y < MARGIN + 32) y = MARGIN
        if (window.innerHeight - (y + size.h) < MARGIN + 32) y = window.innerHeight - size.h - MARGIN
        const next = clampPos(x, y, size.w, size.h)
        localStorage.setItem(POS_KEY, JSON.stringify(next))
        return next
      })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const clickIfNotDragged = (fn: () => void) => () => {
    if (!dragRef.current?.moved) fn()
  }

  const cover = (s: number, radius: string) => (
    <div
      className="flex shrink-0 items-center justify-center text-white shadow-lg"
      style={{
        width: s, height: s, borderRadius: radius, fontSize: s * 0.42,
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

  return (
    <div
      className="absolute z-30 touch-none select-none"
      style={{ left: clamped.x, top: clamped.y, width: size.w, height: size.h }}
      onPointerDown={onPointerDown}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      {!expanded ? (
        <div className="flex h-full flex-col justify-end">
          <div
            className="mb-1.5 w-fit max-w-full truncate rounded-full bg-neutral-900/85 px-3 py-1 text-xs whitespace-nowrap text-white transition-opacity duration-200"
            style={{ opacity: hover ? 1 : 0 }}
          >
            {song.title} · {song.artist}（示例）
          </div>
          <div className="flex items-center gap-2">
            <div onClick={clickIfNotDragged(() => setExpanded(true))} title="点击展开歌词，按住可拖动">
              <GlassCard live tint={tint} blur={2} className="flex size-[72px] cursor-pointer items-center justify-center !rounded-full p-0">
                {cover(52, '50%')}
              </GlassCard>
            </div>
            <div
              className="overflow-hidden transition-all duration-300"
              style={{ width: hover ? 196 : 0, opacity: hover ? 1 : 0 }}
            >
              <GlassCard live tint={tint} blur={2} className="flex items-center justify-center gap-2 !rounded-full px-3 py-2">
                {ctlBtn('⏮', prev)}
                {ctlBtn(playing ? '⏸' : '▶', () => setPlaying(!playing), true)}
                {ctlBtn('⏭', next)}
              </GlassCard>
            </div>
          </div>
        </div>
      ) : (
        <GlassCard live tint={tint} blur={2} className="anim-pop h-full w-full !rounded-[30px] px-6 py-5">
          <div className="flex items-center gap-3" onClick={clickIfNotDragged(() => setExpanded(false))} title="点击缩回图标，按住可拖动">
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
            onClick={(e) => { e.stopPropagation(); openUrl(LOGIN_URLS[source].url, LOGIN_URLS[source].label) }}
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
