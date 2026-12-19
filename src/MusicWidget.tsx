import { useEffect, useRef, useState } from 'react'
import type { Settings } from './shared'

// 音乐：底部液态玻璃胶囊浮层（主窗口内子图层，不是独立悬浮窗）。
// 平时只显示一行歌词逐字高亮 + 封面歌名 + 均衡器 + 歌单图标；
// 悬停才出汽水/网易云切换、喜欢、上一首、暂停、下一首。
// 歌单从左侧浮出玻璃小面板，默认 5 首、展开 10 首可滚动，
// 自动播放开关、红心、点歌切换，点外部/Esc 收起，不推挤主面板。
// 汽水/网易云真实播放与实时歌词尚未接通，歌单/歌名/歌词是标注
// 「示例」的演示；登录按钮在程序内新开标签打开网页版。

type DemoSong = { title: string; artist: string; lyric: string; hue: number }
const DEMO: DemoSong[] = [
  { title: '示例歌曲一', artist: '示例歌手', lyric: '歌词逐字唱到哪里，就亮到哪里', hue: 205 },
  { title: '示例歌曲二', artist: '示例歌手', lyric: '换一首歌，封面和歌名一起切换', hue: 340 },
  { title: '示例歌曲三', artist: '示例歌手', lyric: '悬停胶囊，控制按钮才浮出来', hue: 38 },
  { title: '示例歌曲四', artist: '示例歌手', lyric: '红心收藏过的歌，会进我喜欢的歌单', hue: 150 },
  { title: '示例歌曲五', artist: '示例歌手', lyric: '自动播放开着，播完接着下一首', hue: 265 },
  { title: '示例歌曲六', artist: '示例歌手', lyric: '歌单默认五首，展开能看十首', hue: 190 },
  { title: '示例歌曲七', artist: '示例歌手', lyric: '汽水和网易云，悬停就能切换', hue: 320 },
  { title: '示例歌曲八', artist: '示例歌手', lyric: '胶囊浮在页面上，不占页面高度', hue: 95 },
  { title: '示例歌曲九', artist: '示例歌手', lyric: '液态玻璃静止不闪，歌词看得清', hue: 250 },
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
  // 歌单展开时需要更高/更宽的图层矩形，通知主界面调整子图层边界
  onLayout: (height: number, wide: boolean) => void
}) {
  const { settings, openUrl, onLayout } = props
  const [playlistOpen, setPlaylistOpen] = useState(
    () => new URLSearchParams(location.search).has('music-playlist'))
  const [showAll, setShowAll] = useState(false)
  const [hover, setHover] = useState(false)
  const [playing, setPlaying] = useState(true)
  const [idx, setIdx] = useState(0)
  const [progress, setProgress] = useState(0.32)
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const song = DEMO[idx]
  const source = prefs.source

  useEffect(() => { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)) }, [prefs])
  useEffect(() => { onLayout(playlistOpen ? 470 : 84, playlistOpen) }, [playlistOpen, onLayout])

  // 点外部（图层失焦）/ Esc 收起歌单，不写死展开状态
  useEffect(() => {
    const close = () => { setPlaylistOpen(false); setShowAll(false) }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('blur', close); window.removeEventListener('keydown', onKey) }
  }, [])

  const next = (auto = false) => {
    setIdx((i) => (i + 1) % DEMO.length)
    setProgress(0)
    if (auto) setPlaying(true)
  }
  const prev = () => { setIdx((i) => (i + DEMO.length - 1) % DEMO.length); setProgress(0) }

  useEffect(() => {
    if (!playing) return
    // 进度 0.5 秒一跳 + CSS 线性过渡，静止不重绘、播放不频闪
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

  const cover = (s: number, radius: string, hue = song.hue) => (
    <div
      className="flex shrink-0 items-center justify-center text-white shadow-md"
      style={{
        width: s, height: s, borderRadius: radius, fontSize: s * 0.42,
        background: `conic-gradient(from 210deg, hsl(${hue} 85% 45%), #111 55%, hsl(${hue} 85% 45%))`,
        filter: playing ? 'none' : 'grayscale(.8)',
        transition: 'filter .3s',
      }}
    >♪</div>
  )
  const liked = prefs.liked.includes(idx)
  const toggleLike = () => setPrefs((p) => ({
    ...p,
    liked: liked ? p.liked.filter((i) => i !== idx) : [...p.liked, idx],
  }))
  const chars = [...song.lyric]
  const lit = Math.floor(chars.length * progress)
  const visibleSongs = showAll ? DEMO : DEMO.slice(0, 5)

  const ctl = (glyph: string, onClick: () => void, title: string, big = false) => (
    <button
      title={title}
      onClick={onClick}
      className={`flex items-center justify-center rounded-full transition-transform hover:scale-110 active:scale-95 ${big ? 'bg-neutral-900 text-white shadow-lg' : 'bg-white/70 text-neutral-900 shadow'}`}
      style={{ width: big ? 40 : 34, height: big ? 40 : 34, fontSize: big ? 15 : 13 }}
    >{glyph}</button>
  )

  return (
    <div className="relative h-full w-full">
      {/* 歌单：左侧液态玻璃小面板，默认 5 首，展开 10 首 */}
      {playlistOpen && (
        <div className="glass-strong anim-pop absolute bottom-[84px] left-[18px] w-[396px] max-w-[calc(100%-36px)] rounded-[24px] p-2">
          <div className="flex items-center gap-2.5 px-3.5 pt-2 pb-2.5">
            <b className="text-[15px]">歌单</b>
            <span className="text-[11px] text-neutral-400">{LOGIN_URLS[source].full} · 示例歌单，登录后同步</span>
            <span className="ml-auto flex items-center gap-2 text-xs text-neutral-500">
              自动播放
              <button
                title="播完自动下一首（汽水式续播）"
                onClick={() => setPrefs((p) => ({ ...p, autoplay: !p.autoplay }))}
                className={`relative h-[22px] w-[40px] rounded-full transition-colors ${prefs.autoplay ? 'bg-neutral-900' : 'bg-neutral-300'}`}
              >
                <span className="absolute top-[3px] size-4 rounded-full bg-white shadow transition-all" style={{ left: prefs.autoplay ? 21 : 3 }} />
              </button>
            </span>
          </div>
          <div className="scroll-thin overflow-y-auto" style={{ maxHeight: showAll ? 380 : 196 }}>
            {visibleSongs.map((s, i) => (
              <button
                key={i}
                onClick={() => { setIdx(i); setProgress(0); setPlaying(true) }}
                className={`flex h-[38px] w-full items-center gap-3 rounded-[13px] px-3 text-left text-[13.5px] hover:bg-white/80 ${i === idx ? 'bg-white/90 font-semibold shadow-sm' : 'text-neutral-700'}`}
              >
                <span className="mono w-5 shrink-0 text-[11.5px] text-neutral-400">{String(i + 1).padStart(2, '0')}</span>
                <span className="min-w-0 flex-1 truncate">{s.title}<span className="ml-2 text-[11.5px] font-normal text-neutral-400">{s.artist}</span></span>
                {i === idx && <span className={`eq ${playing ? 'playing' : ''}`}><i /><i /><i /></span>}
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
                  className={prefs.liked.includes(i) ? 'text-red-500' : 'text-neutral-300 hover:text-red-400'}
                >{prefs.liked.includes(i) ? '♥' : '♡'}</span>
              </button>
            ))}
          </div>
          <button
            onClick={() => setShowAll((v) => !v)}
            className="mt-1 flex h-[34px] w-full items-center justify-center gap-1.5 border-t border-white/70 text-[12.5px] text-neutral-500 hover:text-neutral-900"
          >
            {showAll ? '收回 5 首 ⌃' : '展开看 10 首 ⌄'}
          </button>
          <button
            onClick={() => openUrl(LOGIN_URLS[source].url, LOGIN_URLS[source].full)}
            className="mb-1 w-full rounded-full bg-white/60 py-1.5 text-xs text-neutral-600 shadow-sm transition hover:bg-white"
          >
            登录{LOGIN_URLS[source].full}（程序内新开标签打开网页版）
          </button>
        </div>
      )}

      {/* 底部液态玻璃胶囊：只显歌词，悬停出控制 */}
      <div
        className="glass absolute bottom-[18px] left-1/2 flex h-[52px] w-[920px] max-w-[calc(100%-36px)] -translate-x-1/2 items-center gap-4 rounded-full px-[22px]"
        onMouseEnter={() => { if (hoverTimer.current) clearTimeout(hoverTimer.current); setHover(true) }}
        onMouseLeave={() => { hoverTimer.current = setTimeout(() => setHover(false), 180) }}
      >
        <div className="absolute top-[-1px] left-[32px] h-[3px] rounded bg-neutral-900 transition-[width] duration-500 ease-linear"
          style={{ width: `${progress * 32}%` }} />
        <div className="flex shrink-0 items-center gap-2.5">
          {cover(34, '50%')}
          <span className="whitespace-nowrap">
            <b className="text-[13.5px] font-semibold">{song.title}</b>
            <small className="ml-1.5 text-xs text-neutral-500">{song.artist} · 示例</small>
          </span>
        </div>

        <div className="relative min-w-0 flex-1">
          <div
            className="truncate text-center text-[15.5px] font-semibold tracking-wide transition-opacity duration-200"
            style={{ opacity: hover ? 0.18 : 1 }}
          >
            {chars.map((c, i) => (
              <span key={i} style={{ color: i < lit ? '#111' : 'rgba(17,17,17,.32)' }}>{c}</span>
            ))}
          </div>
          {/* 悬停才出现的控制：汽水/网易云切换、喜欢、上一首、暂停、下一首 */}
          <div
            className="absolute inset-0 flex items-center justify-center gap-2.5 transition-opacity duration-200"
            style={{ opacity: hover ? 1 : 0, pointerEvents: hover ? 'auto' : 'none' }}
          >
            <span className="flex gap-0.5 rounded-full bg-white/55 p-[3px] shadow-sm">
              {(Object.keys(LOGIN_URLS) as Source[]).map((s) => (
                <button
                  key={s}
                  onClick={() => setPrefs((p) => ({ ...p, source: s }))}
                  className={`rounded-full px-3 py-1 text-xs ${source === s ? 'bg-neutral-900 font-semibold text-white' : 'text-neutral-500'}`}
                >{LOGIN_URLS[s].label}</button>
              ))}
            </span>
            {ctl(liked ? '♥' : '♡', toggleLike, liked ? '取消红心收藏' : '红心收藏')}
            {ctl('⏮', prev, '上一首')}
            {ctl(playing ? '⏸' : '▶', () => setPlaying(!playing), playing ? '暂停' : '播放', true)}
            {ctl('⏭', () => next(), '下一首')}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-3.5 text-neutral-600">
          <span className={`eq ${playing ? 'playing' : ''}`}><i /><i /><i /></span>
          <button
            title={playlistOpen ? '收起歌单' : '歌单'}
            onClick={() => { setPlaylistOpen((v) => !v); setShowAll(false) }}
            className="text-[15px] hover:text-neutral-900"
          >{playlistOpen ? '⌄' : '☰'}</button>
        </div>
      </div>
    </div>
  )
}
