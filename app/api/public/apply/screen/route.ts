// app/api/public/apply/screen/route.ts
//
// PUBLIC (no auth): the room screen. POST takes the screen key HR typed and keeps it in a cookie; GET answers with
// today's room code, who is called and who is next. The key is never in an address. Numbers only, no names.

import { NextResponse, type NextRequest } from 'next/server'
import { getClientIp } from '@/lib/rate-limit/ip'
import { gate } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { applyJson, clearScreenCookie, SCREEN_COOKIE, setScreenCookie } from '@/lib/applicants/session'
import type { ScreenReply } from '@/lib/applicants/types'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** 8 characters of the alphabet the database makes keys from. */
const KEY_SHAPE = /^[abcdefghjkmnpqrstuvwxyz23456789]{8}$/

type ScreenRow = { number: number; table_no: number; called_at: string }

function badKey(): NextResponse {
  const res = applyJson({ ok: false, error: 'bad_key' }, 404)
  clearScreenCookie(res)
  return res
}

const tryAgain = () => applyJson({ ok: false, error: 'try_again' }, 500)

/** applicant_screen_state's answer for a well-shaped key: the screen's data, or the refusal to send back. */
async function readScreen(key: string): Promise<Extract<ScreenReply, { ok: true }> | NextResponse> {
  const { data, error } = await createAdminClient().rpc('applicant_screen_state', { p_key: key })
  if (error) {
    console.error('[public/apply/screen] failed', { code: error.code })
    return tryAgain()
  }
  if (data?.result === 'bad_key') return badKey()
  if (data?.result !== 'ok') return tryAgain()
  return {
    ok: true,
    day: data.day,
    code: data.code,
    calling: (data.calling as ScreenRow[]).map((c) => ({ number: c.number, table: c.table_no, calledAt: c.called_at })),
    next: data.next,
  }
}

// authz-ok: public-by-design — the screen key is the credential (checked by the database) and it opens only what the TV
// shows; per-IP rate limit (gate) on typing one, refusing when the limiter cannot count (it guards the key).
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => null)) as { key?: unknown } | null
    // a TV keyboard may capitalise the first letter
    const key = typeof body?.key === 'string' ? body.key.trim().toLowerCase() : ''
    if (!KEY_SHAPE.test(key)) return badKey()

    const limit = await gate('apply_screen_key', `ip:${getClientIp(req) ?? 'unknown'}`, { failClosed: true })
    if (!limit.allowed) return applyJson({ ok: false, error: 'rate_limited' }, 429)

    const screen = await readScreen(key)
    if (screen instanceof NextResponse) return screen
    const res = applyJson({ ok: true })
    setScreenCookie(res, key)
    return res
  } catch (error) {
    console.error('[public/apply/screen] failed', { error })
    return tryAgain()
  }
}

// authz-ok: public-by-design — answers only a screen key held in the httpOnly cookie, checked by the database; per-IP
// rate limit (gate, failing closed), since a caller can send any cookie. A refusal leaves the cookie alone.
export async function GET(req: NextRequest) {
  try {
    const key = req.cookies.get(SCREEN_COOKIE)?.value
    // nothing to clear without a cookie: a late answer must not remove the key typed since
    if (!key) return applyJson({ ok: false, error: 'bad_key' }, 404)
    if (!KEY_SHAPE.test(key)) return badKey()

    const limit = await gate('apply_screen_read', `ip:${getClientIp(req) ?? 'unknown'}`, { failClosed: true })
    if (!limit.allowed) return applyJson({ ok: false, error: 'rate_limited' }, 429)

    const screen = await readScreen(key)
    return screen instanceof NextResponse ? screen : applyJson(screen)
  } catch (error) {
    console.error('[public/apply/screen] failed', { error })
    return tryAgain()
  }
}
