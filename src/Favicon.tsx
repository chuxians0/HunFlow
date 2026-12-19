import { useEffect, useState } from 'react'

export const hostOf = (url: string) => { try { return new URL(url).hostname } catch { return url } }

// 真实网站图标：优先站点自己的 /favicon.ico，失败再用 Google / DuckDuckGo
// favicon 服务按域名取真实图标，最后才退回字母占位。成功来源记入缓存。
export function Favicon({ url, size = 16 }: { url?: string; size?: number }) {
  const host = url ? hostOf(url) : ''
  const sources = url && /^https?:\/\//i.test(url)
    ? [`${new URL(url).origin}/favicon.ico`,
       `https://www.google.com/s2/favicons?domain=${host}&sz=64`,
       `https://icons.duckduckgo.com/ip3/${host}.ico`]
    : []
  const [i, setI] = useState(() => {
    const cached = host && localStorage.getItem(`hunflow-favicon-${host}`)
    const at = cached ? sources.indexOf(cached) : 0
    return at < 0 ? 0 : at
  })
  // 图标源不通时 2.5 秒退回字母占位，不无限等
  useEffect(() => {
    if (i >= sources.length) return
    const t = setTimeout(() => setI((v) => v + 1), 2500)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [i, host])
  if (!sources.length || i >= sources.length) {
    return (
      <span className="flex shrink-0 items-center justify-center rounded-[4px] bg-neutral-100 font-bold text-neutral-500"
        style={{ width: size, height: size, fontSize: size * 0.62 }}>
        {(host.replace(/^www\./, '')[0] || '·').toUpperCase()}
      </span>
    )
  }
  return (
    <img loading="lazy" decoding="async"
      src={sources[i]} width={size} height={size} alt="" draggable={false}
      className="shrink-0 rounded-[4px]"
      style={{ width: size, height: size }}
      onLoad={() => { if (host) localStorage.setItem(`hunflow-favicon-${host}`, sources[i]) }}
      onError={() => setI(i + 1)}
    />
  )
}
