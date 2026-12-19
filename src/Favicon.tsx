import { useEffect, useState } from 'react'
import { inTauri, invoke } from './shared'

export const hostOf = (url: string) => { try { return new URL(url).hostname } catch { return url } }

// 真实网站图标（v1.0.0 多源）：
// 1) Rust fetch_favicon：页面声明图标 → /favicon.ico → apple-touch-icon
//    → Google s2 → DuckDuckGo，走系统代理、验图片魔数、文件缓存；
// 2) 网页预览环境退回 <img> 直连同序来源；
// 3) 全部失败才字母占位，并落启动日志记录失败原因（Rust 侧已记）。
const inflight = new Map<string, Promise<string>>()
const memCache = new Map<string, string>()

function fetchViaRust(url: string, host: string): Promise<string> {
  const hit = memCache.get(host)
  if (hit) return Promise.resolve(hit)
  let p = inflight.get(host)
  if (!p) {
    p = invoke<string>('fetch_favicon', { url }).then((dataUrl) => {
      memCache.set(host, dataUrl)
      try { localStorage.setItem(`hunflow-favicon-data-${host}`, dataUrl) } catch { /* 太大不存 */ }
      return dataUrl
    })
    inflight.set(host, p)
    p.catch(() => inflight.delete(host))
  }
  return p
}

export function Favicon({ url, size = 16 }: { url?: string; size?: number }) {
  const host = url ? hostOf(url) : ''
  const [src, setSrc] = useState<string | null>(() => {
    if (!host) return null
    return memCache.get(host) || localStorage.getItem(`hunflow-favicon-data-${host}`)
  })
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!url || !host || src) return
    let alive = true
    if (inTauri) {
      fetchViaRust(url, host)
        .then((d) => { if (alive) setSrc(d) })
        .catch(() => { if (alive) setFailed(true) })
    } else {
      // 预览环境：img 直连多源
      const origin = new URL(url).origin
      const sources = [
        `${origin}/favicon.ico`,
        `${origin}/apple-touch-icon.png`,
        `https://www.google.com/s2/favicons?domain=${host}&sz=64`,
        `https://icons.duckduckgo.com/ip3/${host}.ico`,
      ]
      let i = 0
      const tryNext = () => {
        if (!alive) return
        if (i >= sources.length) { setFailed(true); return }
        const img = new Image()
        img.onload = () => { if (alive && img.naturalWidth > 1) setSrc(sources[i]) }
        img.onerror = () => { i += 1; tryNext() }
        img.src = sources[i]
      }
      tryNext()
    }
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, host])

  if (!src || failed) {
    return (
      <span className="flex shrink-0 items-center justify-center rounded-[4px] bg-neutral-100 font-bold text-neutral-500"
        title={failed && host ? `${host} 图标全部来源失败，字母占位（原因见启动日志）` : undefined}
        style={{ width: size, height: size, fontSize: size * 0.62 }}>
        {(host.replace(/^www\./, '')[0] || '·').toUpperCase()}
      </span>
    )
  }
  return (
    <img loading="lazy" decoding="async"
      src={src} width={size} height={size} alt="" draggable={false}
      className="shrink-0 rounded-[4px]"
      style={{ width: size, height: size, objectFit: 'contain' }}
      onError={() => setFailed(true)}
    />
  )
}
