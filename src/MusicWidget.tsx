import { useEffect, useRef, useState } from 'react'
import type { Settings } from './shared'

// 音乐：底部 JetBrains 状态栏（主窗口内子图层，不是独立悬浮窗）。
// 默认不开启：打开软件不唱歌、不自动播放，状态栏显示「音乐未开启」，
// 点播放才开始。播放后一行歌词逐字高亮，悬停出汽水/网易云切换、
// 喜欢、上一首、暂停、下一首。歌单左侧面板默认 5 首、展开 10 首，
// 自动播放开关、红心、点歌切换，点外部/Esc 收起。
// 汽水/网易云真实播放与实时歌词尚未接通，歌单/歌名/歌词是标注
// 「示例」的演示；登录按钮在程序内新开标签打开网页版。

type DemoSong = { title: string; artist: string; lyric: string; hue: number }
const DEMO: DemoSong[] = [
  { title: '示例歌曲一', artist: '示例歌手', lyric: '歌词逐字唱到哪里，就亮到哪里', hue: 205 },
  { title: '示例歌曲二', artist: '示例歌手', lyric: '换一首歌，封面和歌名一起切换', hue: 340 },
  { title: '示例歌曲三', artist: '示例歌手', lyric: '悬停状态栏，控制按钮才浮出来', hue: 38 },
  { title: '示例歌曲四', artist: '示例歌手', lyric: '红心收藏过的歌，会进我喜欢的歌单', hue: 150 },
  { title: '示例歌曲五', artist: '示例歌手', lyric: '自动播放开着，播完接着下一首', hue: 265 },
  { title: '示例歌曲六', artist: '示例歌手', lyric: '歌单默认五首，展开能看十首', hue: 190 },
  { title: '示例歌曲七', artist: '示例歌手', lyric: '汽水和网易云，悬停就能切换', hue: 320 },
  { title: '示例歌曲八', artist: '示例歌手', lyric: '状态栏实色清楚，不占页面高度', hue: 95 },
  { title: '示例歌曲九', artist: '示例歌手', lyric: '默认不开启，点播放才开始唱', hue: 250 },
  { title: '示例歌曲十', artist: '示例歌手', lyric: '登录之后，这里同步真实歌单', hue: 15 },
]
const LOGIN_URLS = {
  qishui: { label: '汽水', full: '汽水音乐', url: 'https://music.douyin.com/' },
  netease: { label: '网易云', full: '网易云音乐', url: 'https://music.163.com/' },
} as const
type Source = keyof typeof LOGIN_URLS

const PREF_KEY = 'hunflow-music-prefs'
type Prefs = { autoplay: boolean; liked: number[]; source: Source }
function loadPrefs(): Prefs {
  try {
    const p = JSON.parse(localStorage.getItem(PREF_KEY) || 'null')
    if (p) return {
      autoplay: p.autoplay !== false,
      liked: Array.isArray(p.liked) ? p.liked : [],
      source: p.source === 'netease' ? 'netease' : 'qishui',
    }
  } catch { /* ignore */ }
  return { autoplay: true, liked: [], source: 'qishui' }
}

export default function MusicWidget(props: {
  settings: Settings
  openUrl: (url: string, title: string) => void
  onLayout: (height: number, wide: boolean) => void
}) {
  const { settings, openUrl, onLayout } = props
  const [playlistOpen, setPlaylistOpen] = useState(
    () => new URLSearchParams(location.search).has('music-playlist'))
  const [showAll, setShowAll] = useState(false)
  const [hover, setHover] = useState(false)
  // 默认不开启：started=false 时不播放、不走进度，点播放才开始
  const [started, setStarted] = useState(
    () => new URLSearchParams(location.search).has('music-playing'))
  const [playing, setPlaying] = useState(false)
  const [idx, setIdx] = useState(0)
  const [progress, setProgress] = useState(0)
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const song = DEMO[idx]
  const source = prefs.source

  useEffect(() => { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)) }, [prefs])
  useEffect(() => { onLayout(playlistOpen ? 480 : 40, true) }, [playlistOpen, onLayout])

  useEffect(() => {
    const close = () => { setPlaylistOpen(false); setShowAll(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('blur', close); window.removeEventListener('keydown', onKey) }
  }, [])

  const start = () => { setStarted(true); setPlaying(true) }
  const next = (auto = false) => {
    setIdx((i) => (i + 1) % DEMO.length)
    setProgress(0)
    if (auto) setPlaying(true)
  }
  const prev = () => { setIdx((i) => (i + DEMO.length - 1) % DEMO.length); setProgress(0) }

  useEffect(() => {
    if (!playing) return
    const t = setInterval(() => setProgress((p) => Math.min(1, p + 0.5 / 30)), 500)
    return () => clearInterval(t)
  }, [playing])

  useEffect(() => {
    if (progress < 1) return
    if (prefs.autoplay) next(true)
    else setPlaying(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress >= 1])

  if (!settings.musicEnabled) return null

  const liked = prefs.liked.includes(idx)
  const toggleLike = () => setPrefs((p) => ({
    ...p,
    liked: liked ? p.liked.filter((i) => i !== idx) : [...p.liked, idx],
  }))
  const chars = [...song.lyric]
  const lit = Math.floor(chars.length * progress)
  const visibleSongs = showAll ? DEMO : DEMO.slice(0, 5)
  const totalSec = 222
  const curSec = Math.floor(progress * totalSec)
  const fmt = (n: number) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`

  return (
    <div data-theme={settings.theme} className="relative h-full w-full">
      {/* 歌单：左侧实色面板，默认 5 首，展开 10 首 */}
      {playlistOpen && (
        <div className="panel-solid anim-pop absolute bottom-[48px] left-2 w-[396px] max-w-[calc(100%-16px)] rounded-xl p-1.5">
          <div className="flex items-center gap-2.5 px-3 pt-2 pb-2">
            <b className="text-[14px]">歌单</b>
            <span className="text-[11px]" style={{ color: 'var(--muted)' }}>{LOGIN_URLS[source].full} · 示例歌单，登录后同步</span>
            <span className="ml-auto flex items-center gap-2 text-xs" style={{ color: 'var(--text-2)' }}>
              自动播放
              <button
                title="播完自动下一首（汽水式续播）"
                onClick={() => setPrefs((p) => ({ ...p, autoplay: !p.autoplay }))}
                className="relative h-[24px] w-[42px] shrink-0 rounded-full transition-colors"
                style={{ background: prefs.autoplay ? 'var(--accent)' : 'var(--border-strong)' }}
              >
                <span className="absolute top-[3px] size-[18px] rounded-full bg-white shadow transition-all" style={{ left: prefs.autoplay ? 21 : 3 }} />
              </button>
            </span>
          </div>
          <div className="scroll-thin overflow-y-auto" style={{ maxHeight: showAll ? 380 : 196 }}>
            {visibleSongs.map((s, i) => (
              <button
                key={i}
                onClick={() => { setIdx(i); setProgress(0); start() }}
                className="flex h-[38px] w-full items-center gap-3 rounded-lg px-3 text-left text-[13.5px]"
                style={i === idx && started
                  ? { background: 'var(--selected)', color: 'var(--text)', fontWeight: 600 }
                  : { color: 'var(--text-2)' }}
                onMouseEnter={(e) => { if (!(i === idx && started)) e.currentTarget.style.background = 'var(--hover)' }}
                onMouseLeave={(e) => { e.currentTarget.style.background = i === idx && started ? 'var(--selected)' : 'transparent' }}
              >
                <span className="mono w-5 shrink-0 text-[11.5px]" style={{ color: 'var(--muted)' }}>{String(i + 1).padStart(2, '0')}</span>
                <span className="min-w-0 flex-1 truncate">{s.title}<span className="ml-2 text-[11.5px] font-normal" style={{ color: 'var(--muted)' }}>{s.artist}</span></span>
                {i === idx && started && <span className={`eq ${playing ? 'playing' : ''}`}><i /><i /><i /></span>}
                <span
                  role="button"
                  title={prefs.liked.includes(i) ? '取消红心' : '红心收藏'}
                  onClick={(e) => {
                    e.stopPropagation()
                    setPrefs((p) => ({
                      ...p,
                      liked: p.liked.includes(i) ? p.liked.filter((x) => x !== i) : [...p.liked, i],
                    }))
                  }}
                  className="flex size-8 shrink-0 items-center justify-center rounded-lg text-[15px]"
                  style={{ color: prefs.liked.includes(i) ? '#e5484d' : 'var(--border-strong)' }}
                >{prefs.liked.includes(i) ? '♥' : '♡'}</span>
              </button>
            ))}
          </div>
          <button
            onClick={() => setShowAll((v) => !v)}
            className="mt-1 flex h-8 w-full items-center justify-center gap-1.5 border-t text-[12.5px]"
            style={{ borderColor: 'var(--border)', color: 'var(--text-2)' }}
          >
            {showAll ? '收回 5 首 ⌃' : '展开看 10 首 ⌄'}
          </button>
          <button
            onClick={() => openUrl(LOGIN_URLS[source].url, LOGIN_URLS[source].full)}
            className="mb-1 flex h-8 w-full items-center justify-center rounded-lg text-xs"
            style={{ background: 'var(--hover)', color: 'var(--text-2)' }}
          >
            登录{LOGIN_URLS[source].full}（程序内新开标签打开网页版）
          </button>
        </div>
      )}

      {/* 底部状态栏：默认不开启，点播放才唱 */}
      <div
        className="absolute right-0 bottom-0 left-0 flex h-[40px] items-center gap-4 px-3.5"
        style={{ background: 'var(--bg)', color: 'var(--text-2)' }}
        onMouseEnter={() => { if (hoverTimer.current) clearTimeout(hoverTimer.current); setHover(true) }}
        onMouseLeave={() => { hoverTimer.current = setTimeout(() => setHover(false), 180) }}
      >
        {started && (
          <div className="absolute top-0 left-0 h-[2.5px] transition-[width] duration-500 ease-linear"
            style={{ width: `${progress * 100}%`, background: 'var(--accent)' }} />
        )}
        <div className="flex shrink-0 items-center gap-2.5">
          <div className="flex size-6 shrink-0 items-center justify-center rounded-md text-[11px] text-white"
            style={{
              background: started
                ? `conic-gradient(from 210deg, hsl(${song.hue} 85% 45%), #111 55%, hsl(${song.hue} 85% 45%))`
                : 'var(--border-strong)',
              filter: started && !playing ? 'grayscale(.8)' : 'none',
            }}>♪</div>
          {started ? (
            <span className="whitespace-nowrap text-[12.5px]">
              <b style={{ color: 'var(--text)' }}>{song.title}</b>
              <small className="ml-1.5" style={{ color: 'var(--muted)' }}>{song.artist} · 示例</small>
            </span>
          ) : (
            <span className="whitespace-nowrap text-[12.5px]">
              <b style={{ color: 'var(--text)' }}>音乐未开启</b>
              <small className="ml-1.5" style={{ color: 'var(--muted)' }}>默认不播放</small>
            </span>
          )}
        </div>

        <div className="relative min-w-0 flex-1">
          {!started ? (
            <div className="truncate text-center text-[13px]" style={{ color: 'var(--muted)' }}>
              点右边播放按钮才开始唱歌，歌词显示在这里
            </div>
          ) : (
            <>
              <div className="truncate text-center text-[13.5px] font-semibold tracking-wide transition-opacity duration-200"
                style={{ opacity: hover ? 0.15 : 1 }}>
                {chars.map((c, i) => (
                  <span key={i} style={{ color: i < lit ? 'var(--text)' : 'var(--muted)' }}>{c}</span>
                ))}
              </div>
              <div className="absolute inset-0 flex items-center justify-center gap-1.5 transition-opacity duration-200"
                style={{ opacity: hover ? 1 : 0, pointerEvents: hover ? 'auto' : 'none' }}>
                <span className="flex gap-[2px] rounded-md p-[2px]" style={{ background: 'var(--hover)' }}>
                  {(Object.keys(LOGIN_URLS) as Source[]).map((src) => (
                    <button
                      key={src}
                      onClick={() => setPrefs((p) => ({ ...p, source: src }))}
                      className="flex h-8 items-center justify-center rounded-[6px] px-3 text-xs"
                      style={source === src
                        ? { background: 'var(--panel-solid)', color: 'var(--text)', fontWeight: 600, boxShadow: '0 1px 3px rgba(20,26,38,.14)' }
                        : { color: 'var(--muted)' }}
                    >{LOGIN_URLS[src].label}</button>
                  ))}
                </span>
                <button title={liked ? '取消红心收藏' : '红心收藏'} onClick={toggleLike} className="btn"
                  style={{ color: liked ? '#e5484d' : undefined }}>{liked ? '♥' : '♡'}</button>
                <button title="上一首" onClick={prev} className="btn">⏮</button>
                <button title={playing ? '暂停' : '播放'} onClick={() => setPlaying(!playing)} className="btn primary">
                  {playing ? '⏸' : '▶'}
                </button>
                <button title="下一首" onClick={() => next()} className="btn">⏭</button>
              </div>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {started && <span className={`eq ${playing ? 'playing' : ''}`}><i /><i /><i /></span>}
          {!started && (
            <button title="开启音乐并播放" onClick={start} className="btn primary">▶</button>
          )}
          <button
            title={playlistOpen ? '收起歌单' : '歌单'}
            onClick={() => { setPlaylistOpen((v) => !v); setShowAll(false) }}
            className={`btn ${playlistOpen ? 'on' : ''}`}
            style={{ width: 'auto', padding: '0 10px', gap: 6, fontSize: 12.5 }}
          >☰ 歌单</button>
          {started && <span className="mono text-[11.5px]" style={{ color: 'var(--muted)' }}>{fmt(curSec)} / {fmt(totalSec)}</span>}
        </div>
      </div>
    </div>
  )
}
