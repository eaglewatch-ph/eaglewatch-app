// lib/applicants/session.ts
//
// The two applicant line cookies and what the public routes share. A phone holds a random token; the database keeps
// only its hash. The room screen holds the screen key HR typed once.

import 'server-only'
import { createHash, randomBytes } from 'node:crypto'
import { NextResponse, type NextRequest } from 'next/server'
import { gate } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { APPLY_COOKIE, SCREEN_COOKIE } from './cookie-names'
import type { ApplyState, LineState } from './types'

export { APPLY_COOKIE, SCREEN_COOKIE }

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/
const DAY_SECONDS = 24 * 60 * 60
const PHONE_COOKIE_SECONDS = 400 * DAY_SECONDS
const SCREEN_COOKIE_SECONDS = 180 * DAY_SECONDS
const SCREEN_COOKIE_PATH = '/api/public/apply/screen'

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url')
  return { token, hash: hashToken(token) }
}

/** The hash for a phone cookie's value; null when it is missing or not one of ours. */
export function tokenHashFromCookie(value: string | undefined): string | null {
  return value && TOKEN_SHAPE.test(value) ? hashToken(value) : null
}

export function readTokenHash(req: NextRequest): string | null {
  return tokenHashFromCookie(req.cookies.get(APPLY_COOKIE)?.value)
}

function cookieOptions(path: string, maxAge: number) {
  return { httpOnly: true, sameSite: 'lax' as const, secure: process.env.NODE_ENV === 'production', path, maxAge }
}

/** Set by a sign-up only: no other answer may, so a late one cannot bring back the previous person on a shared phone. */
export function setPhoneCookie(res: NextResponse, token: string): void {
  res.cookies.set(APPLY_COOKIE, token, cookieOptions('/', PHONE_COOKIE_SECONDS))
}

export function setScreenCookie(res: NextResponse, key: string): void {
  res.cookies.set(SCREEN_COOKIE, key, cookieOptions(SCREEN_COOKIE_PATH, SCREEN_COOKIE_SECONDS))
}

export function clearScreenCookie(res: NextResponse): void {
  res.cookies.set(SCREEN_COOKIE, '', cookieOptions(SCREEN_COOKIE_PATH, 0))
}

/** Every public apply answer: never cached, no CORS header. */
export function applyJson(body: object, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

/** The route's answer to a refusal of applicant_register or applicant_take_number. */
export function refusalReply(result: unknown): NextResponse {
  switch (result) {
    case 'closed':
      return applyJson({ ok: false, error: 'closed' }, 409)
    case 'wrong_code':
      return applyJson({ ok: false, error: 'wrong_code' }, 403)
    case 'no_session':
      return applyJson({ ok: false, error: 'no_session' }, 401)
    case 'bad_name':
      return applyJson({ ok: false, error: 'invalid', field: 'name' }, 400)
    case 'bad_cell':
      return applyJson({ ok: false, error: 'invalid', field: 'cell' }, 400)
    case 'invalid':
      return applyJson({ ok: false, error: 'invalid' }, 400)
    default:
      return applyJson({ ok: false, error: 'try_again' }, 500)
  }
}

/**
 * What this phone shows, picked field by field from applicant_line_state. null when the database could not answer:
 * never `none` then, or the phone would drop its number.
 */
export async function readApplyState(tokenHash: string): Promise<ApplyState | null> {
  const { data, error } = await createAdminClient().rpc('applicant_line_state', { p_token_hash: tokenHash })
  if (error || data?.result !== 'ok') {
    console.error('[apply] line state failed', { code: error?.code })
    return null
  }
  if (data.kind === 'welcome_back') return { kind: 'welcome_back', firstName: data.first_name }
  if (data.kind === 'in_line') {
    return {
      kind: 'in_line',
      firstName: data.first_name,
      number: data.number,
      line: data.line_state as LineState,
      table: data.table_no ?? null,
      ahead: data.ahead ?? null,
      calledAt: data.called_at ?? null,
    }
  }
  return { kind: 'none' }
}

/**
 * readApplyState inside the phone session's allowance: the one read behind both the page and its poll. A phone with no
 * session answers `none` and uses none of it. null when the database could not answer.
 */
export async function readLimitedApplyState(tokenHash: string): Promise<ApplyState | 'rate_limited' | null> {
  const session = await createAdminClient().rpc('applicant_session_id', { p_token_hash: tokenHash })
  if (session.error) {
    console.error('[apply] session lookup failed', { code: session.error.code })
    return null
  }
  if (!session.data) return { kind: 'none' }

  const limit = await gate('apply_state', `session:${session.data}`)
  if (!limit.allowed) return 'rate_limited'

  return readApplyState(tokenHash)
}

/**
 * The state right after a number was given. The number is saved by then, so a failed read still answers with it
 * (and `ahead` unknown); the next poll fills in the rest.
 */
export async function stateAfterNumber(tokenHash: string, given: { first_name: string; number: number }): Promise<ApplyState> {
  const state = await readApplyState(tokenHash).catch(() => null)
  if (state?.kind === 'in_line') return state
  return {
    kind: 'in_line',
    firstName: given.first_name,
    number: given.number,
    line: 'waiting',
    table: null,
    ahead: null,
    calledAt: null,
  }
}
