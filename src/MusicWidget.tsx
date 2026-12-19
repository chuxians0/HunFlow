import { useEffect, useRef, useState } from 'react'
import {
  allSongs, resolveQishuiShare,
  type LyricLine, type MusicAction, type MusicState, type Settings, type Song,
} from './shared'

// 音乐 v0.1.6：
// - 状态栏图层高度恒定 40，歌单是独立固定尺寸图层，只显隐不缩放、
//   无入场动画（修 v0.1.5 点歌单闪一下：旧版图层 40↔480 高度与位置
//   分步调整产生中间帧）。
// - 默认不开启，点播放才开始。导入的汽水歌曲用分享页音频流真实播放，
//   一行歌词按时间同步逐字高亮；示例歌曲是标注「示例」的演示，可移除。
// - 汽水没有网页听歌入口（合作平台不是听歌），不再误导登录，
//   改分享链接导入；网易云登录保留，同一页面只开一个标签。

export type MusicProps = {
  settings: Settings
  music: MusicState
  playlistOpen: boolean
  act: (a: MusicAction) => void
  togglePlaylist: () => void
  closePlaylist: () => void
  openUnique: (url: string, title: string) => void
}

const fmt = (n: number) =>
  `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(Math.floor(n % 60)).padStart(2, '0')}`


// ---------- 一行歌词平滑扫光 ----------
// 旧版逐字 span 硬切换 + 时间 500ms 一跳，末字突然变淡很生硬。
// 新版：requestAnimationFrame 连续插值播放时间（真实音频直接读
// audio.currentTime，示例/汽水本机用粗粒度时间外推并柔和校正），
// 整行文字用线性渐变背景裁剪，按句内进度百分比连续扫光，
// 扫光边缘留约 1.5 个字的柔和过渡带；换行淡入上移。
// 减少动态/关闭动画时退回整行高亮，不跑 rAF。
function SmoothLyric(props: {
  lines: LyricLine[]
  timeMs: number
  playing: boolean
  reduceMotion: boolean
  getExactMs?: () => number | null
  emptyText: string
}) {
  const { lines, timeMs, playing, reduceMotion, getExactMs, emptyText } = props
  const [smoothMs, setSmoothMs] = useState(timeMs)
  const smoothRef = useRef(timeMs)
  const anchorRef = useRef({ ms: timeMs, stamp: performance.now() })
  const exactRef = useRef(getExactMs)
  exactRef.current = getExactMs

  // 粗粒度时间（500ms 一跳）到达时只更新锚点，不直接跳显示值
  useEffect(() => {
    anchorRef.current = { ms: timeMs, stamp: performance.now() }
    if (!playing || reduceMotion) { smoothRef.current = timeMs; setSmoothMs(timeMs) }
  }, [timeMs, playing, reduceMotion])

  useEffect(() => {
    if (!playing || reduceMotion) return
    let raf = 0
    let last = performance.now()
    const tick = (now: number) => {
      const dt = Math.min(100, now - last)
      last = now
      const exact = exactRef.current?.()
      const target = exact != null && Number.isFinite(exact)
        ? exact
        : anchorRef.current.ms + (now - anchorRef.current.stamp)
      const diff = target - smoothRef.current
      // 大跳变（切歌/拖动）直接吸附，小误差柔和逼近，不硬跳
      smoothRef.current = Math.abs(diff) > 2000
        ? target
        : smoothRef.current + diff * Math.min(1, dt / 70)
      setSmoothMs(smoothRef.current)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [playing, reduceMotion])

  const t = reduceMotion || !playing ? timeMs : smoothMs
  const line = lines.find((l) => t >= l.startMs && t < l.endMs)
    || [...lines].reverse().find((l) => t >= l.startMs)
    || lines[0]
  if (!line) return <span style={{ color: 'var(--muted)' }}>{emptyText}</span>
  if (reduceMotion) {
    return <span key={`${line.startMs}-${line.text}`} style={{ color: 'var(--text)' }}>{line.text}</span>
  }
  const span = Math.max(1, line.endMs - line.startMs)
  const pct = Math.min(100, Math.max(0, ((t - line.startMs) / span) * 100))
  // 柔和过渡带约 1.5 个字宽
  const feather = Math.min(12, Math.max(3, 150 / Math.max(1, [...line.text].length)))
  const from = Math.max(0, pct - feather)
  const to = Math.min(100, pct + feather)
  return (
    <span key={`${line.startMs}-${line.text}`} className="lyric-line-in inline-block max-w-full">
      <span
        className="lyric-sweep"
        style={{
          backgroundImage: `linear-gradient(90deg, var(--text) ${from}%, var(--muted) ${to}%)`,
        }}
      >{line.text}</span>
    </span>
  )
}

// ---------- 底部状态栏（恒定 40 高） ----------
export function MusicBar(props: MusicProps) {
  const { settings, music, playlistOpen, act, togglePlaylist, openUnique } = props
  const songs = allSongs(music)
  const song = songs.find((s) => s.id === music.currentId) || songs[0]
  const [hover, setHover] = useState(false)
  const [time, setTime] = useState(0)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const demoTimer = useRef<ReturnType<typeof setInterval> | null>(null)

  // 真实音频：导入歌曲走 <audio>，签名流过期由主界面播放前重解析
  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    if (song?.audioUrl && !song.demo) {
      if (audio.dataset.songId !== song.id || audio.dataset.src !== song.audioUrl) {
        audio.dataset.songId = song.id
        audio.dataset.src = song.audioUrl
        audio.src = song.audioUrl
        setTime(0)
      }
      if (music.playing) audio.play().catch(() => {
        act({ type: 'notice', notice: '这首歌的播放地址失效了，点播放会重新解析；还不行就打开分享页听。' })
      })
      else audio.pause()
    } else {
      audio.pause()
      if (audio.dataset.songId) { audio.removeAttribute('src'); delete audio.dataset.songId; delete audio.dataset.src }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [song?.id, song?.audioUrl, music.playing])

  // 示例歌曲：模拟进度（无真实音频）
  useEffect(() => {
    if (demoTimer.current) clearInterval(demoTimer.current)
    if (music.playing && song?.demo) {
      demoTimer.current = setInterval(() => {
        setTime((t) => {
          if (t + 0.5 >= 30) { act({ type: 'ended' }); return 0 }
          return t + 0.5
        })
      }, 500)
    }
    return () => { if (demoTimer.current) clearInterval(demoTimer.current) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [music.playing, song?.id, song?.demo])

  useEffect(() => { setTime(0) }, [song?.id])

  // 本机汽水正在播放：状态栏同步歌名/一行歌词，控制走系统媒体会话
  const soda = music.source === 'qishui' ? music.sodaNow : null
  const [sodaTick, setSodaTick] = useState(0)
  useEffect(() => {
    if (!soda?.playing) return
    const t = setInterval(() => setSodaTick((x) => x + 0.5), 500)
    return () => clearInterval(t)
  }, [soda?.playing, soda?.title])
  useEffect(() => { setSodaTick(0) }, [soda?.title, soda?.position])
  if (settings.musicEnabled && soda) {
    const pos = Math.min(soda.duration || Infinity, soda.position + (soda.playing ? sodaTick : 0))
    const posMs = pos * 1000
    return (
      <div data-theme={settings.theme} className="relative h-full w-full">
        <div className="absolute right-0 bottom-0 left-0 flex h-[40px] items-center gap-4 px-3.5"
          style={{ background: 'var(--bg)', color: 'var(--text-2)' }}>
          {soda.duration > 0 && (
            <div className="absolute top-0 left-0 h-[2.5px] transition-[width] duration-500 ease-linear"
              style={{ width: `${Math.min(1, pos / soda.duration) * 100}%`, background: 'var(--accent)' }} />
          )}
          <div className="flex shrink-0 items-center gap-2.5">
            {soda.cover
              ? <img src={soda.cover} alt="" className="size-6 shrink-0 rounded-md object-cover" />
              : <div className="flex size-6 shrink-0 items-center justify-center rounded-md text-[11px] text-white"
                  style={{ background: 'conic-gradient(from 210deg, hsl(160 85% 40%), #111 55%, hsl(160 85% 40%))' }}>♪</div>}
            <span className="whitespace-nowrap text-[12.5px]">
              <b style={{ color: 'var(--text)' }}>{soda.title}</b>
              <small className="ml-1.5" style={{ color: 'var(--muted)' }}>{soda.artist} · 汽水本机</small>
            </span>
          </div>
          <div className="min-w-0 flex-1 truncate text-center text-[13.5px] font-semibold tracking-wide">
<SmoothLyric lines={soda.lyrics} timeMs={posMs} playing={soda.playing}
              reduceMotion={settings.reduceMotion || !settings.macAnim}
              emptyText="暂无歌词（缓存里没有这首的词）" />
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button title="上一首" onClick={() => act({ type: 'sodaControl', action: 'prev' })} className="btn">⏮</button>
            <button title={soda.playing ? '暂停' : '播放'}
              onClick={() => act({ type: 'sodaControl', action: 'toggle' })} className="btn primary">
              {soda.playing ? '⏸' : '▶'}
            </button>
            <button title="下一首" onClick={() => act({ type: 'sodaControl', action: 'next' })} className="btn">⏭</button>
            <button title={playlistOpen ? '收起歌单' : '歌单'} onClick={togglePlaylist}
              className={`btn ${playlistOpen ? 'on' : ''}`}
              style={{ width: 'auto', padding: '0 10px', gap: 6, fontSize: 12.5 }}>☰ 歌单</button>
            <span className="mono text-[11.5px]" style={{ color: 'var(--muted)' }}>
              {fmt(pos)} / {fmt(soda.duration || 0)}
            </span>
          </div>
        </div>
      </div>
    )
  }

  if (!settings.musicEnabled || !song) return null
  const started = music.started
  const duration = song.demo ? 222 : (song.duration || 0)
  const progress = song.demo ? time / 30 : (duration ? time / duration : 0)
  const liked = music.liked.includes(song.id)

  // 一行歌词：按当前时间找句，句内逐字高亮
  const lines = song.lyrics || []
  const timeMs = song.demo ? progress * (lines[0]?.endMs || 30000) : time * 1000

  return (
    <div data-theme={settings.theme} className="relative h-full w-full">
      <audio
        ref={audioRef}
        preload="auto"
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onEnded={() => act({ type: 'ended' })}
        onError={() => {
          if (music.playing && !song.demo) {
            act({ type: 'notice', notice: '播放地址失效，点播放重新解析；还不行就打开分享页听。' })
          }
        }}
      />
      <div
        className="absolute right-0 bottom-0 left-0 flex h-[40px] items-center gap-4 px-3.5"
        style={{ background: 'var(--bg)', color: 'var(--text-2)' }}
        onMouseEnter={() => { if (hoverTimer.current) clearTimeout(hoverTimer.current); setHover(true) }}
        onMouseLeave={() => { hoverTimer.current = setTimeout(() => setHover(false), 180) }}
      >
        {started && (
          <div className="absolute top-0 left-0 h-[2.5px] transition-[width] duration-500 ease-linear"
            style={{ width: `${Math.min(1, progress) * 100}%`, background: 'var(--accent)' }} />
        )}
        <div className="flex shrink-0 items-center gap-2.5">
          {started && song.cover ? (
            <img src={song.cover} alt="" className="size-6 shrink-0 rounded-md object-cover"
              style={{ filter: music.playing ? 'none' : 'grayscale(.8)' }} />
          ) : (
            <div className="flex size-6 shrink-0 items-center justify-center rounded-md text-[11px] text-white"
              style={{
                background: started
                  ? `conic-gradient(from 210deg, hsl(${song.hue ?? 205} 85% 45%), #111 55%, hsl(${song.hue ?? 205} 85% 45%))`
                  : 'var(--border-strong)',
                filter: started && !music.playing ? 'grayscale(.8)' : 'none',
              }}>♪</div>
          )}
          {started ? (
            <span className="whitespace-nowrap text-[12.5px]">
              <b style={{ color: 'var(--text)' }}>{song.title}</b>
              <small className="ml-1.5" style={{ color: 'var(--muted)' }}>
                {song.artist}{song.demo ? ' · 示例' : song.neteaseId ? ' · 网易云' : ' · 汽水导入'}
              </small>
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
          ) : music.notice ? (
            <div className="flex items-center justify-center gap-3 text-[12.5px]" style={{ color: 'var(--muted)' }}>
              <span className="truncate">{music.notice}</span>
              {song.shareUrl && (
                <button className="shrink-0 font-semibold" style={{ color: 'var(--text)' }}
                  onClick={() => openUnique(song.shareUrl!, `${song.title} · 汽水音乐`)}>
                  打开分享页
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="truncate text-center text-[13.5px] font-semibold tracking-wide transition-opacity duration-200"
                style={{ opacity: hover ? 0.15 : 1 }}>
<SmoothLyric lines={lines} timeMs={timeMs} playing={music.playing}
                  reduceMotion={settings.reduceMotion || !settings.macAnim}
                  getExactMs={song.demo ? undefined : () => {
                    const a = audioRef.current
                    return a && a.dataset.songId === song.id ? a.currentTime * 1000 : null
                  }}
                  emptyText="暂无歌词" />
              </div>
              <div className="absolute inset-0 flex items-center justify-center gap-1.5 transition-opacity duration-200"
                style={{ opacity: hover ? 1 : 0, pointerEvents: hover ? 'auto' : 'none' }}>
                <span className="flex gap-[2px] rounded-md p-[2px]" style={{ background: 'var(--hover)' }}>
                  {([['qishui', '汽水'], ['netease', '网易云']] as const).map(([src, label]) => (
                    <button
                      key={src}
                      onClick={() => act({ type: 'source', source: src })}
                      className="flex h-8 items-center justify-center rounded-[6px] px-3 text-xs"
                      style={music.source === src
                        ? { background: 'var(--panel-solid)', color: 'var(--text)', fontWeight: 600, boxShadow: '0 1px 3px rgba(20,26,38,.14)' }
                        : { color: 'var(--muted)' }}
                    >{label}</button>
                  ))}
                </span>
                <button title={liked ? '取消红心收藏' : '红心收藏'}
                  onClick={() => act({ type: 'like', id: song.id })} className="btn"
                  style={{ color: liked ? '#e5484d' : undefined }}>{liked ? '♥' : '♡'}</button>
                <button title="上一首" onClick={() => act({ type: 'prev' })} className="btn">⏮</button>
                <button title={music.playing ? '暂停' : '播放'} onClick={() => act({ type: 'toggle' })} className="btn primary">
                  {music.playing ? '⏸' : '▶'}
                </button>
                <button title="下一首" onClick={() => act({ type: 'next' })} className="btn">⏭</button>
              </div>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {started && <span className={`eq ${music.playing ? 'playing' : ''}`}><i /><i /><i /></span>}
          {!started && (
            <button title="开启音乐并播放" onClick={() => act({ type: 'play' })} className="btn primary">▶</button>
          )}
          <button
            title={playlistOpen ? '收起歌单' : '歌单'}
            onClick={togglePlaylist}
            className={`btn ${playlistOpen ? 'on' : ''}`}
            style={{ width: 'auto', padding: '0 10px', gap: 6, fontSize: 12.5 }}
          >☰ 歌单</button>
          {started && (
            <span className="mono text-[11.5px]" style={{ color: 'var(--muted)' }}>
              {fmt(song.demo ? progress * duration : time)} / {fmt(duration)}
            </span>
          )}
        </div>
      </div>
    </div>
  )
}

// ---------- 歌单面板（独立固定尺寸图层，只显隐不缩放、无动画） ----------
export function PlaylistPanel(props: MusicProps) {
  const { settings, music, act, closePlaylist, openUnique } = props
  const [query, setQuery] = useState('')
  const [scrollTop, setScrollTop] = useState(0)
  const [importText, setImportText] = useState('')
  const [importing, setImporting] = useState(false)
  const [importMsg, setImportMsg] = useState<string | null>(null)
  const songs = allSongs(music)
  // 面板大小不变：列表区固定 5 行高，内部滚动看全部；搜索按歌名/歌手过滤
  const filtered = query.trim()
    ? songs.filter((x) => `${x.title} ${x.artist}`.toLowerCase().includes(query.trim().toLowerCase()))
    : songs
  const ROW_H = 38
  const startIdx = Math.max(0, Math.floor(scrollTop / ROW_H) - 2)
  const visible = filtered.slice(startIdx, startIdx + 12)

  // 注意：不要用 window blur 自动关闭。歌单是独立子图层，显隐/焦点
  // 切换会触发 blur，v0.1.6 真机点歌单瞬间就被 blur 关掉、表现为
  // 点击没响应。关闭只走歌单按钮开关、面板 × 按钮和 Esc。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closePlaylist() }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [closePlaylist])

  const doImport = async () => {
    const text = importText.trim()
    if (!text || importing) return
    setImporting(true)
    setImportMsg('正在解析分享链接…')
    try {
      const song = await resolveQishuiShare(text)
      act({ type: 'import', song })
      setImportText('')
      setImportMsg(`已导入《${song.title}》· ${song.artist}，点它就能播`)
    } catch (e) {
      setImportMsg(`导入失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setImporting(false)
    }
  }

  const row = (s: Song, i: number) => {
    const isCurrent = s.id === music.currentId && music.started
    return (
      <div
        key={s.id}
        onClick={() => act({ type: 'play', id: s.id })}
        className="flex h-[38px] w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left text-[13.5px]"
        style={isCurrent
          ? { background: 'var(--selected)', color: 'var(--text)', fontWeight: 600 }
          : { color: 'var(--text-2)' }}
        onMouseEnter={(e) => { if (!isCurrent) e.currentTarget.style.background = 'var(--hover)' }}
        onMouseLeave={(e) => { e.currentTarget.style.background = isCurrent ? 'var(--selected)' : 'transparent' }}
      >
        <span className="mono w-5 shrink-0 text-center text-[11.5px]" style={{ color: 'var(--muted)' }}>
          {String(i + 1).padStart(2, '0')}
        </span>
        {s.cover
          ? <img src={s.cover} alt="" className="size-6 shrink-0 rounded-md object-cover" />
          : <span className="flex size-6 shrink-0 items-center justify-center rounded-md text-[10px] text-white"
              style={{ background: `hsl(${s.hue ?? 205} 60% 45%)` }}>♪</span>}
        <span className="min-w-0 flex-1 truncate">
          {s.title}
          <span className="ml-2 text-[11.5px] font-normal" style={{ color: 'var(--muted)' }}>{s.artist}</span>
        </span>
        <span className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-normal"
          style={s.demo
            ? { background: 'var(--hover)', color: 'var(--muted)' }
            : { background: 'var(--selected)', color: 'var(--text-2)' }}>
          {s.demo ? '示例' : s.neteaseId ? '网易云' : s.sodaCache ? '本机缓存' : '汽水导入'}
        </span>
        {isCurrent && <span className={`eq ${music.playing ? 'playing' : ''}`}><i /><i /><i /></span>}
        <button
          title={music.liked.includes(s.id) ? '取消红心' : '红心收藏'}
          onClick={(e) => { e.stopPropagation(); act({ type: 'like', id: s.id }) }}
          className="btn"
          style={{ color: music.liked.includes(s.id) ? '#e5484d' : 'var(--border-strong)' }}
        >{music.liked.includes(s.id) ? '♥' : '♡'}</button>
        {!s.demo && !s.neteaseId && !s.sodaCache && (
          <button
            title="从歌单删除"
            onClick={(e) => { e.stopPropagation(); act({ type: 'remove', id: s.id }) }}
            className="btn"
          >×</button>
        )}
      </div>
    )
  }

  return (
    <div data-theme={settings.theme} className="h-full w-full p-2">
      <div className="panel-solid flex h-full w-full flex-col rounded-xl p-1.5">
        <div className="flex items-center gap-2.5 px-3 pt-2 pb-1.5">
          <b className="text-[14px]">歌单</b>
          <span className="flex gap-[2px] rounded-md p-[2px]" style={{ background: 'var(--hover)' }}>
            {([['qishui', '汽水'], ['netease', '网易云']] as const).map(([src, label]) => (
              <button key={src} onClick={() => act({ type: 'source', source: src })}
                className="flex h-7 items-center justify-center rounded-[6px] px-2.5 text-[11.5px]"
                style={music.source === src
                  ? { background: 'var(--panel-solid)', color: 'var(--text)', fontWeight: 600, boxShadow: '0 1px 3px rgba(20,26,38,.14)' }
                  : { color: 'var(--muted)' }}>{label}</button>
            ))}
          </span>
          <span className="ml-auto flex items-center gap-2 text-xs" style={{ color: 'var(--text-2)' }}>
            自动播放
            <button
              title="播完自动下一首（汽水式续播）"
              onClick={() => act({ type: 'autoplay', value: !music.autoplay })}
              className="relative h-[24px] w-[42px] shrink-0 rounded-full transition-colors"
              style={{ background: music.autoplay ? 'var(--accent)' : 'var(--border-strong)' }}
            >
              <span className="absolute top-[3px] size-[18px] rounded-full bg-white shadow transition-all"
                style={{ left: music.autoplay ? 21 : 3 }} />
            </button>
          </span>
          <button title="收起歌单" onClick={closePlaylist} className="btn">×</button>
        </div>

        {music.source === 'netease' ? (
          <div className="mx-1.5 mb-1.5 rounded-lg p-2.5" style={{ background: 'var(--panel)' }}>
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-[12px]" style={{ color: 'var(--text-2)' }}>
                {music.neteaseSyncing
                  ? '正在同步网易云歌单…'
                  : music.neteaseLoggedIn
                    ? `已登录 ${music.neteaseNickname} · ${music.neteasePlaylists.length} 个歌单`
                    : '网易云未登录，登录后自动同步你的歌单'}
              </span>
              <button onClick={() => act({ type: 'neteaseSync' })}
                className="flex h-8 shrink-0 items-center justify-center rounded-lg px-3 text-[12px] font-semibold"
                style={{ background: 'var(--hover)', color: 'var(--text-2)' }}>
                {music.neteaseSyncing ? '同步中…' : '重新同步'}
              </button>
              <button onClick={() => { closePlaylist(); openUnique('https://music.163.com/', '网易云音乐') }}
                className="flex h-8 shrink-0 items-center justify-center rounded-lg px-3 text-[12px] font-semibold"
                style={{ background: 'var(--text)', color: 'var(--panel-solid)' }}>
                {music.neteaseLoggedIn ? '打开网易云' : '登录网易云'}
              </button>
            </div>
            {music.neteaseError && (
              <p className="mt-1.5 text-[11px] leading-relaxed" style={{ color: '#e5484d' }}>{music.neteaseError}</p>
            )}
            {music.neteasePlaylists.length > 0 && (
              <div className="no-scrollbar mt-2 flex gap-1.5 overflow-x-auto whitespace-nowrap">
                {music.neteasePlaylists.map((pl) => (
                  <button key={pl.id} title={`${pl.name}（${pl.count} 首）`}
                    onClick={() => act({ type: 'neteaseSelect', playlistId: pl.id })}
                    className="flex h-7 shrink-0 items-center rounded-full px-3 text-[11.5px]"
                    style={music.neteasePlaylistId === pl.id
                      ? { background: 'var(--text)', color: 'var(--panel-solid)', fontWeight: 600 }
                      : { background: 'var(--hover)', color: 'var(--text-2)' }}>
                    {pl.name} <span className="mono ml-1 opacity-70">{pl.count}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
        <div className="mx-1.5 mb-1.5 rounded-lg p-2.5" style={{ background: 'var(--panel)' }}>
          <div className="mb-2 flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[12px]" style={{ color: 'var(--text-2)' }}>
              {music.sodaNow
                ? `汽水正在${music.sodaNow.playing ? '播放' : '暂停'}：${music.sodaNow.title} · ${music.sodaNow.artist}`
                : music.sodaSyncing ? '正在读取本机汽水缓存…' : (music.sodaNote || '本机汽水音乐桌面端未检测到播放')}
            </span>
            <button onClick={() => act({ type: 'sodaSync' })}
              className="flex h-8 shrink-0 items-center justify-center rounded-lg px-3 text-[12px] font-semibold"
              style={{ background: 'var(--hover)', color: 'var(--text-2)' }}>
              {music.sodaSyncing ? '读取中…' : '刷新缓存'}
            </button>
            <button onClick={() => act({ type: 'sodaLaunch' })}
              className="flex h-8 shrink-0 items-center justify-center rounded-lg px-3 text-[12px] font-semibold"
              style={{ background: 'var(--text)', color: 'var(--panel-solid)' }}>
              打开汽水音乐
            </button>
          </div>
          {music.sodaNow && (
            <div className="mb-2 flex items-center justify-center gap-1.5">
              <button title="上一首" onClick={() => act({ type: 'sodaControl', action: 'prev' })} className="btn">⏮</button>
              <button title={music.sodaNow.playing ? '暂停' : '播放'}
                onClick={() => act({ type: 'sodaControl', action: 'toggle' })} className="btn primary">
                {music.sodaNow.playing ? '⏸' : '▶'}
              </button>
              <button title="下一首" onClick={() => act({ type: 'sodaControl', action: 'next' })} className="btn">⏭</button>
            </div>
          )}
          <div className="flex gap-2">
            <input
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') doImport() }}
              placeholder="粘贴汽水分享链接或整段分享文案"
              className="h-8 min-w-0 flex-1 rounded-lg border px-2.5 text-[12.5px] outline-none"
              style={{ borderColor: 'var(--border)', background: 'var(--panel-solid)', color: 'var(--text)' }}
            />
            <button
              onClick={doImport}
              disabled={importing || !importText.trim()}
              className="flex h-8 shrink-0 items-center justify-center rounded-lg px-4 text-[12.5px] font-semibold"
              style={importing || !importText.trim()
                ? { background: 'var(--hover)', color: 'var(--muted)' }
                : { background: 'var(--text)', color: 'var(--panel-solid)' }}
            >{importing ? '解析中…' : '导入'}</button>
          </div>
          <p className="mt-1.5 text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
            {importMsg || '汽水没有公开歌单接口：本机缓存是汽水电脑版播过的歌（不是账号歌单），正在播放和歌词自动同步；也可以粘贴分享链接导入单曲，程序内直接播。'}
          </p>
        </div>
        )}

        <div className="mx-1.5 mb-1.5 flex shrink-0 items-center gap-2">
          <input
            value={query}
            onChange={(e) => { setQuery(e.target.value); setScrollTop(0) }}
            placeholder={`搜索歌曲（共 ${songs.length} 首）`}
            className="h-8 min-w-0 flex-1 rounded-lg border px-2.5 text-[12.5px] outline-none"
            style={{ borderColor: 'var(--border)', background: 'var(--panel-solid)', color: 'var(--text)' }}
          />
          {query && <span className="mono shrink-0 text-[11.5px]" style={{ color: 'var(--muted)' }}>{filtered.length} 首</span>}
        </div>
        <div className="scroll-thin shrink-0 overflow-y-auto" style={{ height: ROW_H * 5 }}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
          {filtered.length === 0 && (
            <div className="px-3 py-4 text-[13px]" style={{ color: 'var(--muted)' }}>
              {query ? '没有搜到，换个关键词试试。' : music.source === 'netease' ? '还没有同步到歌曲，登录网易云后点重新同步。' : '歌单是空的，粘贴汽水分享链接导入第一首。'}
            </div>
          )}
          <div style={{ height: filtered.length * ROW_H, position: 'relative' }}>
            <div style={{ position: 'absolute', top: startIdx * ROW_H, left: 0, right: 0 }}>
              {visible.map((s, i) => row(s, startIdx + i))}
            </div>
          </div>
        </div>
        <div className="mt-1 flex h-8 w-full shrink-0 items-center justify-center border-t text-[12px]"
          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
          共 {songs.length} 首 · 列表内滑动查看全部
        </div>
        <div className="mb-1 flex shrink-0 gap-2">
          <span className="flex h-8 flex-1 items-center px-1 text-[11px]" style={{ color: 'var(--muted)' }}>
            {music.source === 'netease'
              ? '网易云歌单来自你已登录的账号'
              : `导入 ${music.imported.length} 首 · 本机缓存 ${music.sodaSongs.length} 首 · 示例分开标注`}
          </span>
          {!music.demoRemoved && (
            <button
              onClick={() => act({ type: 'removeDemo' })}
              className="flex h-8 shrink-0 items-center justify-center rounded-lg px-3 text-xs"
              style={{ background: 'var(--hover)', color: 'var(--text-2)' }}
            >
              移除示例歌曲
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
