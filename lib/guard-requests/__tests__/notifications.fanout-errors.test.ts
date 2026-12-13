import { beforeEach, describe, expect, it, vi } from 'vitest'

// fanOutNotifications must never let a FAILED step look like "nothing to send" (Codex 6 / Fable 3): a notifications INSERT error and a read
// error on the subject / admin / co-guard / prefs / profiles lookups THROW (so the cron route can count them and retry), a failing
// resolveDispatch propagates, and only the genuine nothing-to-send cases resolve, with `inserted: 0` and a reason.

type Res = { data: unknown; error: { code?: string; message?: string } | null }

const m = vi.hoisted(() => ({
  res: {} as Record<string, Res>,
  inserts: [] as Array<Array<Record<string, unknown>>>,
  claimed: new Set<string>(),            // guard_request_notice_claims keys already taken (the table, as far as these tests see it)
  releasedClaims: [] as string[],        // keys deleted from the claims table
  lastUpsert: [] as Array<Record<string, unknown>>,
  sendEmail: vi.fn(),
  dispatch: vi.fn(),
  kindDisabled: vi.fn(async () => false),
  consoleError: vi.fn(),
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const calls: string[] = []
      const resolve = (): Res => {
        const label =
          table === 'employees' ? (calls.includes('not') ? 'coguards' : 'subject')
          : table === 'profiles' ? (calls.includes('overlaps') ? 'admins' : 'profiles')
          : table
        if (label === 'guard_request_notice_claims') {
          if (m.res[label]) return m.res[label]
          if (calls.includes('delete')) return { data: null, error: null }
          // upsert ... ignoreDuplicates, returning only the keys this call newly took
          const won = m.lastUpsert.map((r) => r.claim_key as string).filter((k) => !m.claimed.has(k))
          for (const k of won) m.claimed.add(k)
          return { data: won.map((claim_key) => ({ claim_key })), error: null }
        }
        if (m.res[label]) return m.res[label]
        if (label === 'notifications') {
          const last = m.inserts[m.inserts.length - 1] ?? []
          return { data: last.map((r, i) => ({ id: `n${i}`, recipient_id: r.recipient_id, kind: r.kind })), error: null }
        }
        const defaults: Record<string, unknown> = {
          subject: { user_id: 'u-guard' },
          coguards: [{ user_id: 'u-c1' }],
          admins: [{ id: 'u-admin' }],
          user_notification_preferences: [],
          profiles: [],
        }
        return { data: defaults[label] ?? null, error: null }
      }
      const chain: unknown = new Proxy({}, {
        get: (_, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(resolve()).then(res, rej)
          return (...args: unknown[]) => {
            calls.push(String(prop))
            if (prop === 'insert') m.inserts.push(args[0] as Array<Record<string, unknown>>)
            if (prop === 'upsert') m.lastUpsert = args[0] as Array<Record<string, unknown>>
            if (prop === 'in' && calls.includes('delete')) m.releasedClaims.push(...(args[1] as string[]))
            return chain
          }
        },
      })
      return chain
    },
  }),
}))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: (...a: unknown[]) => m.sendEmail(...a) }))
vi.mock('@/lib/notifications/email-log', () => ({ logEmailSend: vi.fn() }))
vi.mock('@/lib/notifications/dispatch', () => ({
  resolveDispatch: (...a: unknown[]) => m.dispatch(...a),
  isKindDisabled: (...a: unknown[]) => m.kindDisabled(...(a as [])),
}))

import { COGUARD_EXCLUDED_STATUS_IN_LIST, COGUARD_EXCLUDED_STATUSES, fanOutNotifications } from '../notifications'

const swap = {
  id: 'r-1', request_type: 'swap_day_off', subject_guard_id: 'g-1', filing_supervisor_id: 'u-sup',
  detachment_id: 'd-1', start_date: '2030-01-01', end_date: '2030-01-01', status: 'pending',
} as never

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(m.consoleError)
  m.res = {}
  m.inserts = []
  m.claimed = new Set(); m.releasedClaims = []; m.lastUpsert = []
  m.sendEmail.mockReset().mockResolvedValue({ ok: true })
  m.dispatch.mockImplementation(async () => ({ mode: 'legacy', channels: [], emailThrottleSeconds: null, emailFanoutCap: null }))
  m.kindDisabled.mockResolvedValue(false)
})

describe('fanOutNotifications: failures throw', () => {
  it('a notifications INSERT error throws a constant message, logs a constant + the code only', async () => {
    m.res.notifications = { data: null, error: { code: '42501', message: 'SECRET-INSERT' } }
    await expect(fanOutNotifications(swap, 'filed')).rejects.toThrow('guard request notification insert failed')
    expect(m.consoleError).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(m.consoleError.mock.calls)).toContain('42501')
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET')
  })

  it.each([
    ['the co-guard read', 'coguards', 'filed'],
    ['the subject-guard read', 'subject', 'filed'],
    ['the admin-pool read', 'admins', 'filed'],
    ['the preferences read', 'user_notification_preferences', 'filed'],
    ['the recipient profiles read', 'profiles', 'filed'],
  ] as const)('%s resolving { error } throws (a failed lookup is not "nothing to send"), nothing is inserted', async (_l, label, event) => {
    m.res[label] = { data: null, error: { code: 'XX000', message: 'SECRET-READ' } }
    const err = await fanOutNotifications(swap, event).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toBe('guard request notification lookup failed')
    expect(JSON.stringify(m.consoleError.mock.calls)).toContain('XX000')
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET')
    expect(m.inserts).toEqual([])
  })

  it('a subject guard with no employee row (PGRST116) is "no subject user", not a failure: the other audiences still go out', async () => {
    m.res.subject = { data: null, error: { code: 'PGRST116', message: 'no rows' } }
    expect(await fanOutNotifications(swap, 'filed')).toEqual({ inserted: 2, reason: 'sent' })
  })

  it('a failing resolveDispatch propagates (it is awaited, never swallowed into "nothing to send")', async () => {
    m.dispatch.mockRejectedValue(new Error('dispatch down'))
    await expect(fanOutNotifications(swap, 'filed')).rejects.toThrow('dispatch down')
    expect(m.inserts).toEqual([])
  })

  // #2322: a caller that stamps delivery (the stuck-transfer cron leg) must get a THROW on a failed audience read, never a smaller / legacy audience
  it('strictAudience asks resolveDispatch for STRICT resolution (it throws on a failed registry / recipient read); the default stays non-strict', async () => {
    await fanOutNotifications(swap, 'filed', { strictAudience: true })
    expect(m.dispatch.mock.calls.every((c) => c[4] === true)).toBe(true)
    m.dispatch.mockClear()
    await fanOutNotifications(swap, 'filed')
    expect(m.dispatch.mock.calls.every((c) => c[4] === false)).toBe(true)
  })
})

describe('fanOutNotifications: genuine nothing-to-send cases resolve with inserted 0 and a reason', () => {
  it('no recipients (a supervisor event with no filing supervisor)', async () => {
    const noSup = { ...(swap as object), filing_supervisor_id: null } as never
    expect(await fanOutNotifications(noSup, 'voted')).toEqual({ inserted: 0, reason: 'no_recipients' })
    expect(m.inserts).toEqual([])
  })

  it('the kind is disabled in the registry (dispatch skip)', async () => {
    m.dispatch.mockResolvedValue({ mode: 'skip' })
    expect(await fanOutNotifications(swap, 'voted')).toEqual({ inserted: 0, reason: 'disabled' })
  })

  it('the kind is disabled in the registry (isKindDisabled)', async () => {
    m.kindDisabled.mockResolvedValue(true)
    expect(await fanOutNotifications(swap, 'voted')).toEqual({ inserted: 0, reason: 'disabled' })
    expect(m.inserts).toEqual([])
  })

  it('every recipient opted out of an optional kind', async () => {
    m.res.admins = { data: [], error: null }
    m.res.user_notification_preferences = { data: [{ user_id: 'u-sup', prefs: { vote_cast_disagree: false } }], error: null }
    expect(await fanOutNotifications(swap, 'voted_disagree')).toEqual({ inserted: 0, reason: 'opted_out' })
    expect(m.inserts).toEqual([])
  })
})

describe('fanOutNotifications: success', () => {
  it('resolves { inserted, reason: "sent" } with the number of notification rows written', async () => {
    const r = await fanOutNotifications(swap, 'filed')   // admin pool + co-guards (vote_needed)
    expect(r).toEqual({ inserted: 2, reason: 'sent' })
    expect(m.inserts).toHaveLength(1)
    expect(m.inserts[0].map((x) => x.recipient_id).sort()).toEqual(['u-admin', 'u-c1'])
  })
})

describe('fanOutNotifications: once-only per event (eventKey, #2375)', () => {
  const KEY = 'r-1|filed|2030-01-01T00:00:00Z'
  // Failure caught: the nightly cron re-processed the same event (e.g. a licence-hold notice until it is marked) and every recipient got another inbox row and another email.
  it('the same keyed event fanned out twice writes one inbox row and one email per recipient; the repeat resolves already_sent', async () => {
    vi.stubEnv('EMAIL_NOTIFICATIONS_ENABLED', 'true')
    m.dispatch.mockImplementation(async () => ({ mode: 'legacy', channels: ['email'], emailThrottleSeconds: null, emailFanoutCap: null }))
    m.res.profiles = { data: [{ id: 'u-admin', email: 'a@x.ph' }, { id: 'u-c1', email: 'c@x.ph' }], error: null }
    const first = await fanOutNotifications(swap, 'filed', { eventKey: KEY })
    const second = await fanOutNotifications(swap, 'filed', { eventKey: KEY })
    expect(first).toEqual({ inserted: 2, reason: 'sent' })
    expect(second).toEqual({ inserted: 0, reason: 'already_sent' })
    expect(m.inserts).toHaveLength(1)
    expect(m.sendEmail).toHaveBeenCalledTimes(2)
    expect(m.sendEmail.mock.calls[0][0].idempotencyKey).toMatch(/^guard_request:r-1\|filed\|2030-01-01T00:00:00Z:/)
    vi.unstubAllEnvs()
  })
  it('a different event key (a new approval episode) is a new notice and goes out again', async () => {
    await fanOutNotifications(swap, 'filed', { eventKey: KEY })
    expect(await fanOutNotifications(swap, 'filed', { eventKey: 'r-1|filed|2030-02-02T00:00:00Z' })).toEqual({ inserted: 2, reason: 'sent' })
  })
  it('no eventKey: no claim is taken and a repeat sends again (today\'s behaviour for callers without a stable event)', async () => {
    await fanOutNotifications(swap, 'filed'); await fanOutNotifications(swap, 'filed')
    expect(m.inserts).toHaveLength(2)
    expect(m.claimed.size).toBe(0)
  })
  // Failure caught: claims were taken and then the notifications insert errored; with the claims kept, the retry saw "already sent" and the notice was lost for good.
  it('a notifications insert that errors releases the claims just taken, so the retry sends', async () => {
    m.res.notifications = { data: null, error: { code: '42501' } }
    await expect(fanOutNotifications(swap, 'filed', { eventKey: KEY })).rejects.toThrow('guard request notification insert failed')
    expect(m.lastUpsert).toHaveLength(2)
    expect(m.releasedClaims.sort()).toEqual(m.lastUpsert.map((r) => r.claim_key as string).sort())
    m.claimed.clear(); delete m.res.notifications
    expect(await fanOutNotifications(swap, 'filed', { eventKey: KEY })).toEqual({ inserted: 2, reason: 'sent' })
  })
  // Failure caught: the code deployed before the migration; a missing claims table must not stop guard-request notices.
  it('a missing claims table (42P01) keeps today\'s behaviour: the notice is sent without the once-only guard', async () => {
    m.res.guard_request_notice_claims = { data: null, error: { code: '42P01' } }
    expect(await fanOutNotifications(swap, 'filed', { eventKey: KEY })).toEqual({ inserted: 2, reason: 'sent' })
    expect(m.consoleError).toHaveBeenCalledWith('[guard-requests] notice claims table is missing; sending without the once-only guard')
  })
  it('any other claim error throws (the caller counts and retries) and writes nothing', async () => {
    m.res.guard_request_notice_claims = { data: null, error: { code: 'XX000', message: 'SECRET-CLAIM' } }
    await expect(fanOutNotifications(swap, 'filed', { eventKey: KEY })).rejects.toThrow('guard request notification lookup failed')
    expect(m.inserts).toEqual([])
    expect(JSON.stringify(m.consoleError.mock.calls)).not.toContain('SECRET')
  })
})

describe('COGUARD_EXCLUDED_STATUSES', () => {
  it('is the exported array and the PostgREST IN-list is built from it (the database seed trigger has a parity test)', () => {
    expect([...COGUARD_EXCLUDED_STATUSES].sort()).toEqual([
      'awol_confirmed', 'awol_notice_sent', 'awol_permanent', 'awol_unverified', 'backout', 'deceased', 'dismissed', 'resigned',
    ])
    expect(COGUARD_EXCLUDED_STATUS_IN_LIST).toBe(`(${COGUARD_EXCLUDED_STATUSES.join(',')})`)
  })
})
