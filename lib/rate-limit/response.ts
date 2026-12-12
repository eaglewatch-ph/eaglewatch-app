import { NextResponse, type NextRequest } from 'next/server'
import type { RateLimitName } from './limits'

export function tooManyRequests(
  request: NextRequest,
  result: { retryAfter: number; limit?: number },
  limitName: RateLimitName,
): NextResponse {
  const wantsHtml = request.headers.get('accept')?.includes('text/html')

  if (wantsHtml) {
    const url = new URL('/429', request.url)
    url.searchParams.set('retryAfter', String(result.retryAfter))
    url.searchParams.set('returnTo', request.nextUrl.pathname + request.nextUrl.search)
    url.searchParams.set('limit', limitName)
    return NextResponse.rewrite(url, {
      status: 429,
      headers: { 'Retry-After': String(result.retryAfter) },
    })
  }

  return NextResponse.json(
    { error: 'rate_limit_exceeded', retryAfter: result.retryAfter },
    {
      status: 429,
      headers: {
        'Retry-After': String(result.retryAfter),
        'X-RateLimit-Limit': String(result.limit ?? ''),
      },
    },
  )
}
