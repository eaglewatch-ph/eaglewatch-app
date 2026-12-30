// The layout to draw first for this request. Server only: it reads the request's cookie and device headers.
import 'server-only'
import { cookies, headers } from 'next/headers'
import { LAYOUT_COOKIE, resolveLayout, type PageLayout } from '@/lib/ui/page-layout'

export async function getRequestLayout(): Promise<PageLayout> {
  const [jar, head] = await Promise.all([cookies(), headers()])
  return resolveLayout({ cookie: jar.get(LAYOUT_COOKIE)?.value, chMobile: head.get('sec-ch-ua-mobile'), userAgent: head.get('user-agent') })
}
