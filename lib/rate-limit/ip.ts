import type { NextRequest } from 'next/server'

export function getClientIp(req: NextRequest): string | null {
  const xff = req.headers.get('x-forwarded-for')
  if (xff) {
    const ips = xff.split(',').map((s) => s.trim()).filter(Boolean)
    return ips[ips.length - 1] ?? null
  }
  return req.headers.get('x-real-ip') ?? null
}
