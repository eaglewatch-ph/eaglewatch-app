// lib/accessibility/nudge.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// logAuditEvent hits a real Supabase project when service-role env vars are
// present (they are, in this repo's .env.local) — mock it so the test never
// makes a live network call. Mirrors app/dashboard/admin/reports-trash/actions.test.ts.
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { accessibility: { nudge: 'accessibility.nudge_overdue' } },
}))

// notifySupervisors builds its OWN createAdminClient() (independent of the `sb`
// stub below) and would write to the PROD supervisor_notifications table with
// the real service-role creds in .env.local. Mock it so the digest fan-out is
// observable but inert.
const notifySupervisors = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors }))

// sendEmail likewise reaches Resend / logEmailSend (createAdminClient). Return a
// failure so the `failed` counter path is exercised without any real send.
const sendEmail = vi.hoisted(() => vi.fn(async () => ({ ok: false as const, error: 'stubbed' })))
vi.mock('@/lib/notifications/email', () => ({ sendEmail }))
// buildEmailContent + logEmailSend are pure/harmless but pull server-only deps;
// stub them so the email branch runs entirely in-memory.
vi.mock('@/lib/notifications/templates', () => ({
  buildEmailContent: vi.fn(() => ({ subject: 'S', html: '<p>H</p>' })),
}))
vi.mock('@/lib/notifications/email-log', () => ({
  logEmailSend: vi.fn(async () => {}),
}))

// isKindDisabled (registry off-switch gate) resolves via getNotificationMeta →
// createAdminClient, which needs live Supabase env vars. Stub it "not disabled"
// so these tests exercise the pre-existing behavior; the gate itself is
// covered by a dedicated test below.
const isKindDisabled = vi.hoisted(() => vi.fn(async () => false))
// resolveDispatch (per-candidate registry routing, PR2) — default to 'legacy' so
// these pre-existing tests exercise the exact pre-PR2 recipient (today's DB flags
// have route_via_registry:false for this kind); the registry/skip branches are
// covered by the dedicated tests below. Typed via DispatchResult so
// mockResolvedValue can switch between all three modes across tests.
// Non-skip dispatch results carry the kind's email policy (channel-gating PR);
// default to email-allowed so the pre-existing email-leg tests still exercise it.
const EMAIL_POLICY = vi.hoisted(() => ({
  channels: ['in_app', 'email'] as import('@/lib/notifications/registry-types').Channel[],
  emailThrottleSeconds: null,
  emailFanoutCap: null,
}))
const resolveDispatch = vi.hoisted(() => vi.fn(
  async (): Promise<import('@/lib/notifications/dispatch').DispatchResult> => ({ mode: 'legacy', ...EMAIL_POLICY }),
))
vi.mock('@/lib/notifications/dispatch', () => ({ isKindDisabled, resolveDispatch }))

import { runAccessibilityNudge, selectNudgeTargets } from './nudge'
import { IN_CHUNK_SIZE } from '@/lib/supabase/chunked-in'

type Profile = {
  id: string; email: string; full_name: string | null
  roles: string[] | null; last_accessibility_at: string | null
}
type EmployeeRow = {
  id: string; user_id: string | null; linked_user_ids: string[] | null
  full_name: string | null; guard_code: string | null; detachment_id: string | null
  detachments: { name: string | null } | null
  status?: string; is_placeholder?: boolean | null
}

/** Minimal chainable PostgREST stub covering exactly the call shapes the core
 *  issues: profiles select (awaitable, optional .in), notifications
 *  select-throttle (awaitable, chunked via selectInChunks), notifications
 *  insert, and employees select+or (awaitable, via fetchEmployeesByUserIds). */
function makeClient(opts: {
  profiles: Profile[]
  recentNudges?: Array<{ recipient_id: string; created_at: string }>
  employees?: EmployeeRow[]
  /** Makes every profiles read fail (PostgREST-style `{ data: null, error }`). */
  profilesError?: string
}) {
  const inserted: Array<{ recipient_id: string; kind: string }> = []
  const profileInCalls: string[][] = []
  const profileRanges: Array<[number, number]> = []

  function awaitableChain(
    data: unknown, error: { message: string } | null = null,
    spy?: { onIn: (ids: string[]) => void; onRange: (from: number, to: number) => void },
  ) {
    let window: [number, number] | null = null
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const chain: any = {
      select() { return chain },
      eq() { return chain },
      gte() { return chain },
      in(_col: string, ids: string[]) { spy?.onIn(ids); return chain },
      or() { return chain },
      order() { return chain },
      // Honour the page window like PostgREST, so fetchAllRows paging is observable.
      range(from: number, to: number) { window = [from, to]; spy?.onRange(from, to); return chain },
      then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
        const rows = window && Array.isArray(data) ? data.slice(window[0], window[1] + 1) : data
        return Promise.resolve(error ? { data: null, error } : { data: rows }).then(resolve, reject)
      },
    }
    return chain
  }

  const client = {
    from(table: string) {
      if (table === 'profiles') {
        return awaitableChain(opts.profiles, opts.profilesError ? { message: opts.profilesError } : null, {
          onIn: (ids) => profileInCalls.push(ids),
          onRange: (from, to) => profileRanges.push([from, to]),
        })
      }
      if (table === 'notifications') {
        const chain = awaitableChain(opts.recentNudges ?? [])
        chain.insert = (rows: Array<{ recipient_id: string; kind: string }>) => {
          inserted.push(...rows)
          return Promise.resolve({ error: null })
        }
        return chain
      }
      if (table === 'employees') return awaitableChain(opts.employees ?? [])
      throw new Error(`unexpected table in test stub: ${table}`)
    },
  }
  return { client, inserted, profileInCalls, profileRanges }
}

describe('runAccessibilityNudge', () => {
  beforeEach(() => {
    delete process.env.EMAIL_NOTIFICATIONS_ENABLED
    notifySupervisors.mockClear()
    sendEmail.mockClear()
    isKindDisabled.mockClear()
    isKindDisabled.mockResolvedValue(false)
    resolveDispatch.mockClear()
    resolveDispatch.mockResolvedValue({ mode: 'legacy' as const, ...EMAIL_POLICY })
  })
  afterEach(() => {
    delete process.env.EMAIL_NOTIFICATIONS_ENABLED
  })

  const OVERDUE_ISO = '2026-01-01T00:00:00.000Z' // well past the 15-day window

  it('excludes admins from the overdue target set even when they are overdue', async () => {
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'admin-1', email: 'admin@example.com', full_name: 'Admin One', roles: ['admin'], last_accessibility_at: null },
      ],
    })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })
    expect(result.applied).toBe(0)
    expect(inserted).toHaveLength(0)
    expect(inserted.some((r) => r.recipient_id === 'admin-1')).toBe(false)
    expect(notifySupervisors).not.toHaveBeenCalled()
  })

  // Admin TIER, not the injected 'admin' bit: a department_manager-only and a super_admin-only profile
  // (no 'admin' in roles) are excluded too, so the exclusion survives the bit's retirement.
  it.each([['department_manager'], ['super_admin']])(
    'excludes a %s-only profile (no admin bit) from the overdue target set',
    async (tier) => {
      const { client, inserted } = makeClient({
        profiles: [
          { id: 'tier-1', email: 'tier@example.com', full_name: 'Tier One', roles: [tier], last_accessibility_at: null },
          { id: 'guard-1', email: 'guard@example.com', full_name: 'Guard One', roles: ['guard'], last_accessibility_at: OVERDUE_ISO },
        ],
      })
      const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })
      expect(result.applied).toBe(1)
      expect(inserted.map((r) => r.recipient_id)).toEqual(['guard-1'])
    },
  )

  // Failure caught: a bulk "Nudge selected" over 100+ accounts whose profile lookup fails
  // used to come back as { applied: 0, skipped: [], failed: 0 } (reported as success).
  it('surfaces a failed profile lookup for a 120-account selection as an error, not "0 applied"', async () => {
    const { client, inserted } = makeClient({ profiles: [], profilesError: 'profiles read failed' })
    const ids = Array.from({ length: 120 }, (_, i) => `acct-${i}`)
    await expect(
      runAccessibilityNudge(client, { userIds: ids, actorUserId: 'admin-1', source: 'bulk' }),
    ).rejects.toThrow('profiles read failed')
    expect(inserted).toHaveLength(0)
  })

  // Failure caught: swapping the chunked lookup for one oversized .in() (silently truncated by the URL
  // limit) or dropping ids between chunks would still pass the all-fail test above.
  it('covers every id of a 120-account selection exactly once, in chunks no larger than IN_CHUNK_SIZE', async () => {
    const { client, profileInCalls } = makeClient({ profiles: [] })
    const ids = Array.from({ length: 120 }, (_, i) => `acct-${i}`)
    await runAccessibilityNudge(client, { userIds: ids, actorUserId: 'admin-1', source: 'bulk' })
    expect(profileInCalls.length).toBeGreaterThan(1)
    for (const call of profileInCalls) expect(call.length).toBeLessThanOrEqual(IN_CHUNK_SIZE)
    expect(profileInCalls.flat().sort()).toEqual([...ids].sort())
  })

  // Failure caught: an unpaged read of 'all' stops at PostgREST's 1,000-row cap, so an overdue guard past
  // the first page is never nudged by the cron or "Nudge all" (reported as 0 applied, no error).
  it("pages the 'all' profile read so an overdue guard past row 1,000 is still nudged", async () => {
    const fresh = new Date().toISOString()
    const profiles: Profile[] = Array.from({ length: 1000 }, (_, i) => ({
      id: `ok-${i}`, email: `ok-${i}@example.com`, full_name: null, roles: ['guard'], last_accessibility_at: fresh,
    }))
    profiles.push({ id: 'late-guard', email: 'late@example.com', full_name: 'Late Guard', roles: ['guard'], last_accessibility_at: OVERDUE_ISO })
    const { client, inserted, profileRanges } = makeClient({ profiles })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })
    expect(profileRanges).toEqual([[0, 999], [1000, 1999]])
    expect(result.applied).toBe(1)
    expect(inserted.map((r) => r.recipient_id)).toEqual(['late-guard'])
  })

  it('selectNudgeTargets drops admin, super_admin and department_manager profiles', () => {
    const mk = (id: string, roles: string[]) => ({ id, email: `${id}@x.com`, full_name: id, roles, last_accessibility_at: null })
    const out = selectNudgeTargets(
      [mk('a', ['admin']), mk('s', ['super_admin']), mk('d', ['department_manager']), mk('g', ['guard']), mk('v', ['supervisor', 'sa'])],
      Date.now(),
      false,
    )
    expect(out.map((p) => p.id)).toEqual(['g', 'v'])
  })

  it('writes a personal notification for an overdue non-admin guard', async () => {
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'guard-1', email: 'guard@example.com', full_name: 'Guard One', roles: ['guard'], last_accessibility_at: OVERDUE_ISO },
      ],
    })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })
    expect(result.applied).toBe(1)
    expect(result.skipped).toHaveLength(0)
    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({ recipient_id: 'guard-1', kind: 'accessibility_overdue_nudge' })
  })

  it('excludes the admin while still nudging a co-located overdue guard', async () => {
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'admin-1', email: 'admin@example.com', full_name: 'Admin One', roles: ['admin'], last_accessibility_at: null },
        { id: 'guard-1', email: 'guard@example.com', full_name: 'Guard One', roles: ['guard'], last_accessibility_at: OVERDUE_ISO },
      ],
    })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })
    expect(result.applied).toBe(1)
    expect(inserted.map((r) => r.recipient_id)).toEqual(['guard-1'])
  })

  it('throttles a guard nudged within the last 24h', async () => {
    const recentIso = new Date(Date.now() - 3 * 3_600_000).toISOString() // 3h ago
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'guard-1', email: 'guard@example.com', full_name: 'Guard One', roles: ['guard'], last_accessibility_at: OVERDUE_ISO },
      ],
      recentNudges: [{ recipient_id: 'guard-1', created_at: recentIso }],
    })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })
    expect(result.applied).toBe(0)
    expect(result.skipped).toHaveLength(1)
    expect(result.skipped[0].id).toBe('guard-1')
    expect(inserted).toHaveLength(0)
    expect(notifySupervisors).not.toHaveBeenCalled()
  })

  it('returns a zero result with no queries needed when nothing is overdue', async () => {
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'guard-1', email: 'guard@example.com', full_name: 'Guard One', roles: ['guard'], last_accessibility_at: new Date().toISOString() },
      ],
    })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })
    expect(result).toEqual({ applied: 0, skipped: [], failed: 0 })
    expect(inserted).toHaveLength(0)
  })

  it('collapses a multi-account guard into ONE nudge that reaches every linked account', async () => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'acct-1', email: 'primary@example.com', full_name: 'Primary Acct', roles: ['guard'], last_accessibility_at: OVERDUE_ISO },
        { id: 'acct-2', email: 'secondary@example.com', full_name: 'Secondary Acct', roles: ['guard'], last_accessibility_at: null },
      ],
      employees: [
        {
          id: 'emp-1', user_id: 'acct-1', linked_user_ids: ['acct-2'],
          full_name: 'Dela Cruz, Juan', guard_code: 'G-001', detachment_id: 'det-1',
          detachments: { name: 'Alpha Site' },
        },
      ],
    })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })

    // One guard nudged (not two accounts) …
    expect(result.applied).toBe(1)
    expect(result.skipped).toHaveLength(0)
    // … but the in-app notification lands on BOTH linked accounts …
    expect(inserted.map((r) => r.recipient_id).sort()).toEqual(['acct-1', 'acct-2'])
    // … and both inboxes get the email.
    expect(sendEmail).toHaveBeenCalledTimes(2)
    // The supervisor digest names the guard ONCE.
    expect(notifySupervisors).toHaveBeenCalledTimes(1)
    expect(notifySupervisors).toHaveBeenCalledWith(
      expect.objectContaining({
        detachmentId: 'det-1',
        payload: expect.objectContaining({ guard_names: ['Dela Cruz, Juan'], count: 1 }),
      }),
    )
  })

  // R1-B1 (#2601): the row shows active guard A, but the sender re-looked the login up and the resigned employee that also lists it
  // (lower id, first in the read) supplied the name and detachment: the wrong supervisor got the digest.
  it('a login shared with a resigned employee is nudged as the ACTIVE roster guard, and the digest goes to that guard detachment', async () => {
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'shared', email: 'shared@example.com', full_name: 'Shared Login', roles: ['guard'], last_accessibility_at: OVERDUE_ISO },
      ],
      employees: [
        {
          id: 'emp-0', user_id: null, linked_user_ids: ['shared', 'old-2'], status: 'resigned',
          full_name: 'Resigned, Rey', guard_code: 'G-000', detachment_id: 'det-old', detachments: { name: 'Old Site' },
        },
        {
          id: 'emp-1', user_id: 'shared', linked_user_ids: [], status: 'on_duty',
          full_name: 'Active, Ana', guard_code: 'G-001', detachment_id: 'det-new', detachments: { name: 'New Site' },
        },
      ],
    })
    await runAccessibilityNudge(client, { userIds: ['shared'], actorUserId: 'admin-x', source: 'row' })
    expect(inserted[0]).toMatchObject({
      recipient_id: 'shared', related_guard_id: 'emp-1', related_detachment_id: 'det-new',
      payload: expect.objectContaining({ guard_name: 'Active, Ana' }),
    })
    expect(notifySupervisors).toHaveBeenCalledWith(expect.objectContaining({ detachmentId: 'det-new' }))
  })

  it('throttles the whole guard when ANY linked account was nudged within 24h', async () => {
    const recentIso = new Date(Date.now() - 3 * 3_600_000).toISOString() // 3h ago, on the sibling
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'acct-1', email: 'primary@example.com', full_name: 'Primary Acct', roles: ['guard'], last_accessibility_at: OVERDUE_ISO },
        { id: 'acct-2', email: 'secondary@example.com', full_name: 'Secondary Acct', roles: ['guard'], last_accessibility_at: null },
      ],
      employees: [
        {
          id: 'emp-1', user_id: 'acct-1', linked_user_ids: ['acct-2'],
          full_name: 'Dela Cruz, Juan', guard_code: 'G-001', detachment_id: 'det-1',
          detachments: { name: 'Alpha Site' },
        },
      ],
      recentNudges: [{ recipient_id: 'acct-2', created_at: recentIso }],
    })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })
    expect(result.applied).toBe(0)
    expect(result.skipped).toHaveLength(1)
    expect(inserted).toHaveLength(0)
    expect(notifySupervisors).not.toHaveBeenCalled()
  })

  it('fires one supervisor digest per detachment and counts a failed email', async () => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'guard-1', email: 'guard@example.com', full_name: 'Guard One', roles: ['guard'], last_accessibility_at: OVERDUE_ISO },
      ],
      employees: [
        {
          id: 'emp-1', user_id: 'guard-1', linked_user_ids: null,
          full_name: 'Guard One', guard_code: 'G-001', detachment_id: 'det-1',
          detachments: { name: 'Alpha Site' },
        },
      ],
    })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })

    // Personal notification written for the overdue guard.
    expect(result.applied).toBe(1)
    expect(inserted).toHaveLength(1)
    // Email path ran and the stubbed send returned { ok: false } → failed counter.
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(result.failed).toBe(1)
    // Exactly one digest for the guard's detachment.
    expect(notifySupervisors).toHaveBeenCalledTimes(1)
    expect(notifySupervisors).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'accessibility.overdue_digest', detachmentId: 'det-1' }),
    )
  })

  it('goes silent and reports every overdue candidate as skipped when the kind is disabled in Settings', async () => {
    isKindDisabled.mockResolvedValue(true)
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'guard-1', email: 'guard@example.com', full_name: 'Guard One', roles: ['guard'], last_accessibility_at: OVERDUE_ISO },
      ],
    })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })
    expect(result.applied).toBe(0)
    expect(result.failed).toBe(0)
    expect(inserted).toHaveLength(0)
    expect(notifySupervisors).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
    expect(result.skipped).toEqual([
      { id: 'guard-1', reason: 'Disabled in Notification Settings', label: 'Guard One' },
    ])
  })

  it('inserts the registry-resolved recipient ids when dispatch routes via the registry', async () => {
    resolveDispatch.mockResolvedValue({ mode: 'registry' as const, recipientIds: ['registry-recipient-1'], ...EMAIL_POLICY })
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'guard-1', email: 'guard@example.com', full_name: 'Guard One', roles: ['guard'], last_accessibility_at: OVERDUE_ISO },
      ],
    })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })
    expect(result.applied).toBe(1)
    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({ recipient_id: 'registry-recipient-1', kind: 'accessibility_overdue_nudge' })
  })

  it('writes nothing when dispatch reports skip for a candidate mid-loop', async () => {
    resolveDispatch.mockResolvedValue({ mode: 'skip' as const })
    const { client, inserted } = makeClient({
      profiles: [
        { id: 'guard-1', email: 'guard@example.com', full_name: 'Guard One', roles: ['guard'], last_accessibility_at: OVERDUE_ISO },
      ],
    })
    const result = await runAccessibilityNudge(client, { userIds: 'all', actorUserId: null, source: 'cron' })
    expect(inserted).toHaveLength(0)
    expect(result.failed).toBe(0)
  })
})

describe('selectNudgeTargets', () => {
  const NOW = Date.parse('2026-08-17T00:00:00Z')
  const recent = new Date(NOW - 3 * 24 * 3600 * 1000).toISOString()   // 3 days ago
  const stale = new Date(NOW - 40 * 24 * 3600 * 1000).toISOString()   // 40 days ago

  const profiles = [
    { id: 'u1', email: 'a@x.ph', full_name: 'A', roles: ['guard'], last_accessibility_at: recent },
    { id: 'u2', email: 'b@x.ph', full_name: 'B', roles: ['guard'], last_accessibility_at: stale },
    { id: 'u3', email: 'c@x.ph', full_name: 'C', roles: ['admin'], last_accessibility_at: stale },
  ]

  it('excludes admins always', () => {
    const ids = selectNudgeTargets(profiles, NOW, true).map((p) => p.id)
    expect(ids).not.toContain('u3')
  })

  it('keeps only overdue guards by default', () => {
    expect(selectNudgeTargets(profiles, NOW, true).map((p) => p.id)).toEqual(['u2'])
  })

  it('keeps recently-confirmed guards when requireOverdue is false', () => {
    expect(selectNudgeTargets(profiles, NOW, false).map((p) => p.id)).toEqual(['u1', 'u2'])
  })
})
