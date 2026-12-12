// lib/cron/auth.ts — shared Vercel-Cron bearer auth. Returns a NextResponse to
// short-circuit (503 unconfigured / 401 bad token) or null when authorized.
import 'server-only'
import { NextResponse } from 'next/server'
import crypto from 'node:crypto'

export function assertCronAuth(request: Request): NextResponse | null {
  const secret = process.env.CRON_SECRET
  if (!secret) return NextResponse.json({ error: 'CRON_SECRET not configured on server' }, { status: 503 })
  const provided = Buffer.from(request.headers.get('authorization') ?? '')
  const expected = Buffer.from(`Bearer ${secret}`)
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return new NextResponse('Unauthorized', { status: 401 })
  }
  return null
}
