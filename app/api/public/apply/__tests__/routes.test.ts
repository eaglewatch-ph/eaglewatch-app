import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest, type NextResponse } from 'next/server'

// A small limiter that really counts, under the real gate() and the real limits.
const buckets = new Map<string, number>()
let limiterDown = false
vi.mock('@/lib/rate-limit/check', () => ({
  checkRateLimit: async ({ key, limit, failClosed }: { key: string; limit: number; failClosed?: boolean }) => {
    // as the real one: a store that cannot confirm allows, unless the caller said to fail closed
    if (limiterDown) return failClosed ? { allowed: false, retryAfter: 60, limit } : { allowed: true, remaining: limit }
    const count = (buckets.get(key) ?? 0) + 1
    buckets.set(key, count)
    return count > limit ? { allowed: false, retryAfter: 60, limit } : { allowed: true, remaining: limit - count }
  },
}))
const mockAudit = vi.fn(async (_event: { metadata?: { bucket_scope?: string } }) => {})
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (event: never) => mockAudit(event) }))
vi.mock('@/lib/auth', () => ({ requireUser: vi.fn() }))
vi.mock('@/lib/turnstile', () => ({ verifyTurnstile: async () => ({ ok: true, skipped: true }) }))
let pageCookie = ''
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => ({ value: pageCookie }) }) }))
vi.mock('@/app/apply/ApplyPhone', () => ({ default: () => null }))

// A stand-in for the database functions. Its replies carry more than a phone may see, on purpose.
const ROOM_CODE = '4821'
const sessions = new Map<string, { id: string; name: string; number: number }>()
let screenKey = 'abcd2345'
let databaseDown = false

const asked: string[] = []

async function rpc(fn: string, args: Record<string, string>) {
  asked.push(fn)
  if (databaseDown) return { data: null, error: { code: '57014' } }
  const session = sessions.get(args.p_token_hash)
  const ok = (data: unknown) => ({ data, error: null })
  switch (fn) {
    case 'applicant_register': {
      if (args.p_code !== ROOM_CODE) return ok({ result: 'wrong_code' })
      const number = sessions.size + 1
      sessions.set(args.p_token_hash, { id: `session-${number}`, name: args.p_first, number })
      return ok({ result: 'ok', first_name: args.p_first, number })
    }
    case 'applicant_session_id':
      return ok(session?.id ?? null)
    case 'applicant_take_number':
      if (args.p_code !== ROOM_CODE) return ok({ result: 'wrong_code' })
      return ok(session ? { result: 'ok', first_name: session.name, number: session.number } : { result: 'no_session' })
    case 'applicant_line_state':
      if (!session) return ok({ result: 'ok', kind: 'none' })
      return ok({
        result: 'ok', kind: 'in_line', first_name: session.name, number: session.number, line_state: 'waiting',
        table_no: null, called_at: null, ahead: session.number - 1,
        stage: 'failed', applicant_id: 'applicant-secret', session_id: session.id,
      })
    case 'applicant_screen_state':
      if (args.p_key !== screenKey) return ok({ result: 'bad_key' })
      return ok({
        result: 'ok', day: '2027-01-04', code: ROOM_CODE,
        calling: [{ number: 1, table_no: 3, called_at: '2027-01-04T01:00:00Z' }], next: [2],
      })
    default:
      throw new Error(`unexpected rpc ${fn}`)
  }
}
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc }) }))

import { POST as register } from '../register/route'
import { POST as takeNumber } from '../number/route'
import { GET as state } from '../state/route'
import { GET as screen, POST as openScreen } from '../screen/route'
import { hashToken } from '@/lib/applicants/session'
import ApplyPage from '@/app/apply/page'

const IP = '203.0.113.7'

function request(path: string, opts: { body?: unknown; cookie?: string } = {}): NextRequest {
  return new NextRequest(`http://localhost/api/public/apply/${path}`, {
    method: opts.body === undefined ? 'GET' : 'POST',
    headers: { 'x-forwarded-for': IP, ...(opts.cookie ? { cookie: opts.cookie } : {}) },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  })
}

const signUp = (i: number, code = ROOM_CODE) =>
  register(
    request('register', {
      body: {
        firstName: `Test${i}`, lastName: 'Sample', cell: `0900${String(i).padStart(7, '0')}`,
        position: 'security_guard', adult: true, consent: true, code, turnstileToken: null,
      },
    }),
  )

/** The cookie header a phone sends after `res`. */
function phoneCookie(res: NextResponse): string {
  const token = res.cookies.get('ewi_apply')?.value
  expect(token).toBeTruthy()
  return `ewi_apply=${token}`
}

beforeEach(() => {
  buckets.clear()
  sessions.clear()
  mockAudit.mockClear()
  screenKey = 'abcd2345'
  databaseDown = false
  limiterDown = false
  asked.length = 0
})

describe('limits on one WIFI', () => {
  // Catches: a per-address limit that blocks the applicants sharing the office WIFI.
  it('30 phones on one IP sign up and each polls 6 times in a minute', async () => {
    const phones: string[] = []
    for (let i = 1; i <= 30; i++) {
      const res = await signUp(i)
      expect(res.status).toBe(200)
      phones.push(phoneCookie(res))
    }
    for (const cookie of phones) {
      for (let poll = 0; poll < 6; poll++) {
        const res = await state(request('state', { cookie }))
        expect(res.status).toBe(200)
        expect((await res.json()).state.kind).toBe('in_line')
      }
    }
  })

  // Catches: unlimited code guessing, or a full sign-up bucket freezing the phones already in line.
  it('refuses the 201st sign-up in an hour from one IP while a phone in line still polls', async () => {
    const cookie = phoneCookie(await signUp(1))
    for (let i = 2; i <= 200; i++) expect((await signUp(i)).status).toBe(200)
    const refused = await signUp(201)
    expect(refused.status).toBe(429)
    expect(await refused.json()).toEqual({ ok: false, error: 'rate_limited' })
    expect(refused.cookies.get('ewi_apply')).toBeUndefined()
    expect((await state(request('state', { cookie }))).status).toBe(200)
  })

  // Catches: a phone's token (or its hash, which opens the session) written to the audit log on a refusal.
  it('never puts a token or its hash in a refusal scope', async () => {
    const cookie = phoneCookie(await signUp(1))
    const token = cookie.slice('ewi_apply='.length)
    for (let i = 0; i < 11; i++) await takeNumber(request('number', { cookie, body: { code: ROOM_CODE } }))
    for (let i = 0; i < 61; i++) await state(request('state', { cookie }))
    const scopes = mockAudit.mock.calls.map(([event]) => event.metadata?.bucket_scope)
    expect(scopes).toHaveLength(2)
    for (const scope of scopes) {
      expect(scope).not.toContain(token)
      expect(scope).not.toContain(hashToken(token))
    }
  })
})

describe('the page and the poll', () => {
  // Catches: reloading /apply reading the phone's state past the limit that the poll keeps.
  it('share one allowance per phone, and a page over it shows no sign-up form', async () => {
    const cookie = phoneCookie(await signUp(1))
    pageCookie = cookie.slice('ewi_apply='.length)
    expect((await ApplyPage()).props.initialState).toMatchObject({ kind: 'in_line', number: 1 })
    for (let i = 1; i < 60; i++) expect((await state(request('state', { cookie }))).status).toBe(200)
    expect((await state(request('state', { cookie }))).status).toBe(429)
    // null, not `none`: the phone keeps polling instead of offering to sign up again
    expect((await ApplyPage()).props.initialState).toBeNull()
  })
})

describe('phone replies', () => {
  // Catches: a mistyped code replacing the phone's cookie, so the phone loses its place.
  it('sets no cookie for a wrong code', async () => {
    const res = await signUp(1, '0000')
    expect(await res.json()).toEqual({ ok: false, error: 'wrong_code' })
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  // Catches: a late poll bringing back the previous person on a shared phone, or a status / record id reaching the phone.
  it('sets no cookie on a state reply and sends no stage, session or applicant id', async () => {
    const cookie = phoneCookie(await signUp(1))
    const res = await state(request('state', { cookie }))
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(await res.json()).toEqual({
      ok: true,
      state: { kind: 'in_line', firstName: 'Test1', number: 1, line: 'waiting', table: null, ahead: 0, calledAt: null },
    })
  })

  // Catches: a late answer to "Get today's number" overwriting the cookie of the person who signed up since.
  it('sets no cookie on a number reply', async () => {
    const cookie = phoneCookie(await signUp(1))
    const res = await takeNumber(request('number', { cookie, body: { code: ROOM_CODE } }))
    expect((await res.json()).ok).toBe(true)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  // Catches (#745): a phone that blocks cookies answered like one whose record is gone, so its page drops the number;
  // or a deleted record answered like a blocked cookie, so its page keeps a number that no longer exists. And the queue
  // day read as UTC, so a kept number is dropped at 8 am Manila instead of at midnight.
  it('says noCookie, with the Manila queue day, only when no cookie came with the poll', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2030-01-02T16:30:00Z') })
    const bare = await state(request('state'))
    vi.useRealTimers()
    expect(await bare.json()).toEqual({ ok: true, state: { kind: 'none', noCookie: true, day: '2030-01-03' } })
    expect(bare.headers.get('set-cookie')).toBeNull()
    expect(asked).toEqual([])
    const unknown = await state(request('state', { cookie: `ewi_apply=${'a'.repeat(43)}` }))
    expect(await unknown.json()).toEqual({ ok: true, state: { kind: 'none' } })
  })

  // Catches: a database hiccup answering `none`, so the phone drops the number it is showing.
  it('answers a database error with 500 try_again, not none', async () => {
    const cookie = phoneCookie(await signUp(1))
    databaseDown = true
    const res = await state(request('state', { cookie }))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ ok: false, error: 'try_again' })
  })
})

describe('room screen', () => {
  // Catches: a fault in the limiter opening unlimited guessing of the screen key.
  it('does not check a key while the limiter cannot confirm, and keeps the cookie', async () => {
    limiterDown = true
    const typed = await openScreen(request('screen', { body: { key: screenKey } }))
    const polled = await screen(request('screen', { cookie: `ewi_apply_screen=${screenKey}` }))
    for (const res of [typed, polled]) {
      expect(res.status).toBe(429)
      expect(res.headers.get('set-cookie')).toBeNull()
    }
    expect(asked).not.toContain('applicant_screen_state')
  })

  // Catches: screen keys guessed by sending cookies, or a limit so tight that the TVs in the office are refused.
  it('limits the cookie read per IP, well above what the screens ask', async () => {
    const ask = (key: string) => screen(request('screen', { cookie: `ewi_apply_screen=${key}` }))
    // five screens behind one address, each asking every 5 seconds, and reloading
    for (let i = 0; i < 5 * 12 + 30; i++) expect((await ask(screenKey)).status).toBe(200)
    for (let i = 0; i < 30; i++) await ask('wxyz6789')
    const refused = await ask(screenKey)
    expect(refused.status).toBe(429)
    expect(await refused.json()).toEqual({ ok: false, error: 'rate_limited' })
    expect(refused.headers.get('set-cookie')).toBeNull()
  })

  // Catches: a TV keeping an ended key and asking with it for ever.
  it('clears the cookie once the screen key has ended', async () => {
    const opened = await openScreen(request('screen', { body: { key: screenKey } }))
    const cookie = `ewi_apply_screen=${opened.cookies.get('ewi_apply_screen')?.value}`
    const live = await screen(request('screen', { cookie }))
    expect((await live.json()).calling).toEqual([{ number: 1, table: 3, calledAt: '2027-01-04T01:00:00Z' }])
    screenKey = 'wxyz6789'
    const ended = await screen(request('screen', { cookie }))
    expect(ended.status).toBe(404)
    expect(await ended.json()).toEqual({ ok: false, error: 'bad_key' })
    expect(ended.headers.get('set-cookie')).toContain('ewi_apply_screen=;')
    expect(ended.headers.get('set-cookie')).toContain('Max-Age=0')
  })
})
