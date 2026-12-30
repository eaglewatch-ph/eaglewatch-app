// Which way a page draws its lists: "phone" (cards) or "laptop" (tables). A device preference kept in a cookie so the server can draw the right
// one first; no account setting. Pure: no imports.

export type PageLayout = 'phone' | 'laptop'

export const LAYOUT_COOKIE = 'ew_layout'
const LAYOUT_MAX_AGE_SECONDS = 365 * 24 * 60 * 60

const asLayout = (value: string | null | undefined): PageLayout | null => (value === 'phone' || value === 'laptop' ? value : null)

/** First match wins: a saved choice, the client hint, then the User-Agent. */
export function resolveLayout({ cookie, chMobile, userAgent }: { cookie?: string | null; chMobile?: string | null; userAgent?: string | null }): PageLayout {
  const saved = asLayout(cookie)
  if (saved) return saved
  if (chMobile === '?1') return 'phone'
  if (chMobile === '?0') return 'laptop'
  const agent = userAgent ?? ''
  // An iPad's User-Agent can also hold "Mobile"; an Android tablet's holds no "Mobile" at all.
  if (agent.includes('iPad')) return 'laptop'
  return /Mobi|iPhone|iPod/.test(agent) ? 'phone' : 'laptop'
}

/** The saved choice in a `document.cookie` string, or null. */
export function readLayoutCookie(cookies: string): PageLayout | null {
  for (const part of cookies.split(';')) {
    const eq = part.indexOf('=')
    if (eq !== -1 && part.slice(0, eq).trim() === LAYOUT_COOKIE) return asLayout(part.slice(eq + 1).trim())
  }
  return null
}

/** `document.cookie` assignment that saves the choice. */
export function layoutCookieWrite(layout: PageLayout, secure: boolean): string {
  return `${LAYOUT_COOKIE}=${layout}; Path=/; Max-Age=${LAYOUT_MAX_AGE_SECONDS}; SameSite=Lax${secure ? '; Secure' : ''}`
}
