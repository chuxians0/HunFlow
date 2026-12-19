import { useEffect, useRef, useState, type ReactNode } from 'react'
import { inTauri, type Settings } from './shared'

// 音乐组件跑在跟随主窗口的透明覆盖层窗口里：真正浮在网页之上，
// 不推挤网页、不留白；位置由 Rust 按主窗口内框同步，移动/最小化/失焦跟随。
// v0.1.3 稳定性优先（真机反馈频闪）：去掉 GlassCard live 每帧 DOM 快照 +
// WebGL 重绘与 Sweep 整页动画——透明覆盖层里它们采不到原生网页像素，
// 只会让 DWM 反复合成。材质改静态近不透明磨砂卡（Arc/Opera 迷你播放器
// 式实色卡片），静止时零动画帧、零重绘，底下网页文字不透出来。
// 汽水 / 网易云真实播放与实时歌词尚未接通，歌单/歌名/歌词是标注「示例」的
// 演示；登录按钮通过 openUrl 在主窗口程序内新开标签打开网页版。

type DemoSong = { title: string; artist: string; lyric: string; hue: number }
const DEMO: DemoSong[] = [
  { title: '示例歌曲一', artist: '示例歌手', lyric: '歌词逐字唱到哪里，就亮到哪里', hue: 205 },
  { title: '示例歌曲二', artist: '示例歌手', lyric: '换一首歌，封面和歌名一起滑动切换', hue: 340 },
  { title: '示例歌曲三', artist: '示例歌手', lyric: '拖动这个组件，可以放到窗口任何地方', hue: 38 },
  { title: '示例歌曲四', artist: '示例歌手', lyric: '红心收藏过的歌，会进我喜欢的歌单', hue: 150 },
  { title: '示例歌曲五', artist: '示例歌手', lyric: '自动播放开着，播完接着下一首', hue: 265 },
]
const LOGIN_URLS = {
  qishui: { label: '汽水音乐', url: 'https://music.douyin.com/' },
  netease: { label: '网易云', url: 'https://music.163.com/' },
} as const
type Source = keyof typeof LOGIN_URLS

const SIZES = {
  icon: { w: 88, h: 112 },
  hover: { w: 300, h: 112 },
  capsule: { w: 480, h: 348 },
  playlist: { w: 480, h: 568 },
} as const
const MARGIN = 16
const POS_KEY = 'hunflow-music-pos-v3'
const PREF_KEY = 'hunflow-music-prefs'

type Prefs = { autoplay: boolean; liked: number[] }
function loadPrefs(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(PREF_KEY) || 'null')
    if (p) return { autoplay: p.autoplay !== false, liked: Array.isArray(p.liked) ? p.liked : [] }
  } catch { /* ignore */ }
  return { autoplay: true, liked: [] }
}
// 位置以左下锚点存（x 距左、bottom 距底），展开/收起时底边不动、向上生长。
function loadPos() {
  try {
    const p = JSON.parse(localStorage.getItem(POS_KEY) || 'null')
    if (p && Number.isFinite(p.x) && Number.isFinite(p.bottom)) return p as { x: number; bottom: number }
  } catch { /* 坏坐标丢弃自愈 */ }
  return { x: MARGIN, bottom: MARGIN }
}

// 静态磨砂卡：实色近不透明 + 内高光 + 柔和阴影，无 backdrop-filter、
// 无 WebGL、无每帧重绘。参考 Arc 侧栏媒体卡 / Opera 可分离迷你播放器
// 的实色卡片做法——浮在网页上靠阴影分层，不靠透明折射。
function StableCard(props: { alpha: number; className?: string; children: ReactNode }) {
  return (
    <div
      className={props.className}
      style={{
        background: `linear-gradient(160deg, rgba(255,255,255,${props.alpha}) 0%, rgba(248,248,250,${props.alpha}) 100%)`,
        border: '1px solid rgba(17,17,17,.09)',
        boxShadow: '0 18px 44px rgba(15,23,42,.20), 0 2px 8px rgba(15,23,42,.10), inset 0 1px 0 rgba(255,255,255,.9)',
      }}
    >
      {props.children}
    </div>
  )
}

export default function MusicWidget(props: {
  settings: Settings
  mainSize: { w: number; h: number }
  openUrl: (url: string, title: string) => void
  report: (x: number, y: number, w: number, h: number, visible: boolean) => void
}) {
  const { settings, mainSize, openUrl, report } = props
  const [expanded, setExpanded] = useState(() => new URLSearchParams(location.search).has('music-expanded'))
  const [showPlaylist, setShowPlaylist] = useState(false)
  const [hover, setHover] = useState(false)
  const [playing, setPlaying] = useState(true)
  const [idx, setIdx] = useState(0)
  const [progress, setProgress] = useState(0.32)
  const [source, setSource] = useState<Source>('qishui')
  const [pos, setPos] = useState(loadPos)
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs)
  const dragRef = useRef<{ moved: boolean } | null>(null)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const song = DEMO[idx]
  // 玻璃强度只调卡片不透明度（0.92–0.99），再透也看得清歌词
  const cardAlpha = 0.99 - settings.glassIntensity * 0.07
  const size = expanded ? (showPlaylist ? SIZES.playlist : SIZES.capsule) : hover ? SIZES.hover : SIZES.icon

  const clamp = (x: number, bottom: number, w: number, h: number) => ({
    x: Math.min(Math.max(x, MARGIN), Math.max(MARGIN, mainSize.w - w - MARGIN)),
    bottom: Math.min(Math.max(bottom, MARGIN), Math.max(MARGIN, mainSize.h - h - MARGIN)),
  })
  const clamped = clamp(pos.x, pos.bottom, size.w, size.h)
  const top = mainSize.h - clamped.bottom - size.h

  // 把覆盖层窗口的位置/尺寸报给 Rust（相对主窗口客户区）
  useEffect(() => {
    report(clamped.x, top, size.w, size.h, settings.musicEnabled)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clamped.x, top, size.w, size.h, settings.musicEnabled])

  useEffect(() => { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)) }, [prefs])

  // 主界面点其他地方 / Esc / 打开设置时，主窗口发来收起信号，不写死展开状态
  useEffect(() => {
    if (!inTauri) return
    let un: (() => void) | undefined
    ;(async () => {
      const { listen } = await import('@tauri-apps/api/event')
      un = await listen('music-collapse', () => { setExpanded(false); setShowPlaylist(false) })
    })()
    return () => un?.()
  }, [])

  const next = (auto = false) => {
    setIdx((i) => (i + 1) % DEMO.length)
    setProgress(0)
    if (auto) setPlaying(true)
  }
  const prev = () => { setIdx((i) => (i + DEMO.length - 1) % DEMO.length); setProgress(0) }

  useEffect(() => {
    if (!playing) return
    // 进度 0.5 秒一跳 + CSS 线性过渡，静止/播放都不高频重渲染整个组件
    const t = setInterval(() => setProgress((p) => Math.min(1, p + 0.5 / 30)), 500)
    return () => clearInterval(t)
  }, [playing])

  // 自动播放（汽水式续播）：播完自动下一首；关掉则停在结尾
  useEffect(() => {
    if (progress < 1) return
    if (prefs.autoplay) next(true)
    else setPlaying(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress >= 1])

  if (!settings.musicEnabled) return null

  const expand = () => setExpanded(true) // 一次性淡入展开，无持续动画

  const onPointerDown = (e: React.PointerEvent) => {
    const startX = e.clientX
    const startY = e.clientY
    const orig = { ...clamped }
    dragRef.current = { moved: false }
    const move = (ev: PointerEvent) => {
      const d = dragRef.current
      if (!d) return
      const dx = ev.screenX - (e.screenX)
      const dy = ev.screenY - (e.screenY)
      if (Math.hypot(ev.clientX - startX + dx * 0, dy) > 4 || Math.hypot(dx, dy) > 4) d.moved = true
      if (d.moved) setPos(clamp(orig.x + dx, orig.bottom - dy, size.w, size.h))
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      const d = dragRef.current
      setTimeout(() => { dragRef.current = null }, 0)
      if (!d?.moved) return
      setPos((cur) => {
        let { x, bottom } = clamp(cur.x, cur.bottom, size.w, size.h)
        if (x < MARGIN + 32) x = MARGIN
        if (mainSize.w - (x + size.w) < MARGIN + 32) x = mainSize.w - size.w - MARGIN
        if (bottom < MARGIN + 32) bottom = MARGIN
        if (mainSize.h - (bottom + size.h) < MARGIN + 32) bottom = mainSize.h - size.h - MARGIN
        const snapped = clamp(x, bottom, size.w, size.h)
        localStorage.setItem(POS_KEY, JSON.stringify(snapped))
        return snapped
      })
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const clickIfNotDragged = (fn: () => void) => () => {
    if (!dragRef.current?.moved) fn()
  }

  const cover = (s: number, radius: string, hue = song.hue) => (
    <div
      className="flex shrink-0 items-center justify-center text-white shadow-lg"
      style={{
        width: s, height: s, borderRadius: radius, fontSize: s * 0.42,
        background: `conic-gradient(from 210deg, hsl(${hue} 85% 45%), #111 55%, hsl(${hue} 85% 45%))`,
        filter: playing ? 'none' : 'grayscale(.8)',
        transition: 'filter .3s',
      }}
    >
      ♪
    </div>
  )
  const ctlBtn = (glyph: string, onClick: () => void, big = false, title?: string) => (
    <button
      title={title}
      onClick={(e) => { e.stopPropagation(); onClick() }}
      onPointerDown={(e) => e.stopPropagation()}
      className={`flex items-center justify-center rounded-full transition-transform hover:scale-110 active:scale-95 ${big ? 'bg-neutral-900 text-white shadow-lg' : 'bg-white/60 text-neutral-900 shadow'}`}
      style={{ width: big ? 52 : 40, height: big ? 52 : 40, fontSize: big ? 18 : 15 }}
    >
      {glyph}
    </button>
  )
  const liked = prefs.liked.includes(idx)
  const toggleLike = () => setPrefs((p) => ({
    ...p,
    liked: liked ? p.liked.filter((i) => i !== idx) : [...p.liked, idx],
  }))
  const chars = [...song.lyric]
  const lit = Math.floor(chars.length * progress)

  return (
    <div
      ref={rootRef}
      className="absolute inset-0 touch-none select-none"
      onPointerDown={onPointerDown}
      onMouseEnter={() => { if (hoverTimer.current) clearTimeout(hoverTimer.current); setHover(true) }}
      onMouseLeave={() => { hoverTimer.current = setTimeout(() => setHover(false), 180) }}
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
            <div onClick={clickIfNotDragged(expand)} title="点击展开歌词，按住可拖动">
              <StableCard alpha={cardAlpha} className="flex size-[72px] cursor-pointer items-center justify-center rounded-full p-0">
                {cover(52, '50%')}
              </StableCard>
            </div>
            {hover && (
            <div className="anim-fade">
              <StableCard alpha={cardAlpha} className="flex items-center justify-center gap-2 rounded-full px-3 py-2">
                {ctlBtn('⏮', prev, false, '上一首')}
                {ctlBtn(playing ? '⏸' : '▶', () => setPlaying(!playing), true, playing ? '暂停' : '播放')}
                {ctlBtn('⏭', () => next(), false, '下一首')}
              </StableCard>
            </div>
            )}
          </div>
        </div>
      ) : (
        <StableCard alpha={cardAlpha} className="anim-fade flex h-full w-full flex-col rounded-[30px] px-6 py-5">
          <div className="flex items-center gap-3" onClick={clickIfNotDragged(() => { setExpanded(false); setShowPlaylist(false) })} title="点击缩回图标，按住可拖动">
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
              <span key={i} style={{ color: i < lit ? '#111' : 'rgba(17,17,17,.3)' }}>{c}</span>
            ))}
          </div>
          <div className="mt-4 flex items-center justify-center gap-3">
            {ctlBtn(liked ? '♥' : '♡', toggleLike, false, liked ? '取消红心收藏' : '红心收藏')}
            {ctlBtn('⏮', prev, false, '上一首')}
            {ctlBtn(playing ? '⏸' : '▶', () => setPlaying(!playing), true, playing ? '暂停' : '播放')}
            {ctlBtn('⏭', () => next(), false, '下一首')}
            {ctlBtn('☰', () => setShowPlaylist((v) => !v), false, '歌单')}
          </div>
          <div className="mt-3 flex items-center justify-center gap-2 text-xs text-neutral-600"
            onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
            <span>自动播放</span>
            <button
              title="播完自动下一首（汽水式续播）"
              onClick={() => setPrefs((p) => ({ ...p, autoplay: !p.autoplay }))}
              className={`relative h-[22px] w-[40px] rounded-full transition-colors ${prefs.autoplay ? 'bg-neutral-900' : 'bg-neutral-300'}`}
            >
              <span className="absolute top-[3px] size-4 rounded-full bg-white shadow transition-all" style={{ left: prefs.autoplay ? 21 : 3 }} />
            </button>
            <span className="text-neutral-400">{prefs.autoplay ? '播完接着下一首' : '播完停下'}</span>
          </div>
          <div className="mt-3 h-1 overflow-hidden rounded bg-neutral-900/15">
            <div className="h-full rounded bg-neutral-900 transition-[width] duration-500 ease-linear" style={{ width: `${progress * 100}%` }} />
          </div>
          {showPlaylist && (
            <div className="mt-3 min-h-0 flex-1 overflow-y-auto rounded-2xl bg-white/90 p-2"
              onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
              <div className="px-2 pt-1 pb-2 text-xs font-semibold text-neutral-500">
                {LOGIN_URLS[source].label}歌单 · 我喜欢的音乐（示例歌单，登录后同步真实歌单）
              </div>
              {DEMO.map((s, i) => (
                <button
                  key={i}
                  onClick={() => { setIdx(i); setProgress(0); setPlaying(true) }}
                  className={`flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left text-sm hover:bg-white/80 ${i === idx ? 'bg-white font-semibold shadow-sm' : ''}`}
                >
                  {cover(34, '9px', s.hue)}
                  <span className="min-w-0 flex-1 truncate">{s.title}<span className="ml-2 text-xs font-normal text-neutral-400">{s.artist}</span></span>
                  {prefs.liked.includes(i) && <span className="text-red-500">♥</span>}
                  {i === idx && <span className="text-xs text-neutral-400">{playing ? '播放中' : '已暂停'}</span>}
                </button>
              ))}
            </div>
          )}
          <button
            onClick={(e) => { e.stopPropagation(); openUrl(LOGIN_URLS[source].url, LOGIN_URLS[source].label) }}
            onPointerDown={(e) => e.stopPropagation()}
            className="mt-3 w-full shrink-0 rounded-full bg-white/60 py-1.5 text-xs text-neutral-700 shadow-sm transition hover:bg-white"
          >
            登录{LOGIN_URLS[source].label}（程序内新开标签打开网页版）
          </button>
        </StableCard>
      )}
    </div>
  )
}
