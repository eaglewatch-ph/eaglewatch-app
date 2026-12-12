// app/dashboard/admin/master-lists/stores/__tests__/dq-notify-sa-action.test.ts
//
// notifySaAboutDq: the "Notify SA" button's server action. The REAL sender
// (lib/store-shifts/dq-notify-sa.ts) runs against an in-memory service-role client;
// only the registry / dispatch / email edges are mocked.
import { beforeEach, describe, expect, it, vi } from 'vitest'

// A hand-driven clock: the bulk action reads getRequestNow() for its time budget.
const clock = vi.hoisted(() => ({ now: 0 }))
const {
  requireAdmin, requireSectionEdit, createClient, createAdminClient, hasAdminClient, logAuditEvent,
  getNotificationMeta, resolveDispatch, sendEmail, loadEmployeePii, withRateLimitSpy, loadShiftRollup, loadDqFixContext,
} = vi.hoisted(() => ({
  requireAdmin: vi.fn(), requireSectionEdit: vi.fn(), createClient: vi.fn(), createAdminClient: vi.fn(),
  hasAdminClient: vi.fn(), logAuditEvent: vi.fn(), getNotificationMeta: vi.fn(), resolveDispatch: vi.fn(),
  sendEmail: vi.fn(), loadEmployeePii: vi.fn(), withRateLimitSpy: vi.fn(),
  loadShiftRollup: vi.fn(), loadDqFixContext: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient, hasAdminClient }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (name: unknown, h: (u: { id: string }, ...a: unknown[]) => unknown) => {
    withRateLimitSpy(name)
    return (...a: unknown[]) => h({ id: 'admin-1' }, ...a)
  },
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-06', getRequestNow: () => clock.now }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii }))
vi.mock('@/lib/store-shifts/load-shift-rollup', () => ({ loadShiftRollup }))
vi.mock('@/lib/store-shifts/load-dq-fix-context', () => ({ loadDqFixContext }))

import { notifySaAboutDq, notifySaAboutDqBulk } from '../dq-fix-actions'
import { buildSaNote } from '@/lib/store-shifts/dq-fix-suggest'

// withRateLimit runs at import; capture before beforeEach's clearAllMocks wipes the calls.
const rateLimitKeys = withRateLimitSpy.mock.calls.map((c) => c[0])

type Row = Record<string, unknown>
/** Tiny PostgREST stand-in covering the chains the action + sender use. `rpc` stands in for
 *  send_dq_confirm_post: it claims (store, shift) against the `notifications` fixture rows in the
 *  window (the real claim table is covered by pgTAP) and records one `inserts` row per card. A
 *  direct `.from('notifications').insert` is recorded separately in `directInserts` — the sender
 *  must never use it. */
function makeDb(tables: Record<string, Row[]>, opts: { failInsert?: boolean } = {}) {
  const inserts: Row[] = []
  const directInserts: Row[] = []
  const rpcCalls: { fn: string; args: Row }[] = []
  const reads: { table: string; filters: [string, unknown][] }[] = []
  function from(table: string) {
    const filters: [string, unknown][] = []
    const match = (r: Row) => filters.every(([k, v]) =>
      k === 'created_at' ? String(r[k]) >= String(v) : Array.isArray(v) ? v.includes(r[k]) : r[k] === v)
    const q: Record<string, unknown> = {
      select: () => q,
      eq: (k: string, v: unknown) => { filters.push([k, v]); return q },
      in: (k: string, v: unknown[]) => { filters.push([k, v]); return q },
      gte: (k: string, v: unknown) => { filters.push([k, v]); return q },
      maybeSingle: () => {
        reads.push({ table, filters })
        const found = (tables[table] ?? []).find(match)
        return Promise.resolve({ data: found ? { ...found } : null, error: null })
      },
      insert: (row: Row) => { directInserts.push({ table, ...row }); return Promise.resolve({ error: { message: 'direct insert refused' } }) },
      then: (res: (v: unknown) => unknown) => {
        reads.push({ table, filters })
        return Promise.resolve(res({ data: (tables[table] ?? []).filter(match), error: null }))
      },
    }
    return q
  }
  const rpc = (fn: string, args: Row) => {
    rpcCalls.push({ fn, args })
    if (opts.failInsert) return Promise.resolve({ data: null, error: { message: 'boom' } })
    if (fn === 'send_dq_confirm_post_digest') {
      // Stand-in for the digest RPC: a pair is already_sent when a notification for it exists in the window (the real
      // claim table is covered by the SQL arm + pgTAP); one card per row, listing the pairs claimed for that row.
      const pairs = args.p_pairs as { detachment_id: string; shift: string; store: string }[]
      const status = pairs.map((p) => ((tables.notifications ?? []).some((r) =>
        (r.payload as Row | null)?.detachment_id === p.detachment_id && (r.payload as Row | null)?.shift === p.shift
        && String(r.created_at) >= String(args.p_since)) ? 'already_sent' : 'sent'))
      const recipients: { recipient_id: unknown; stores: { detachment_id: string; shift: string }[] }[] = []
      for (const r of args.p_rows as { recipient_id: unknown; related_guard_id: unknown; payload: Row; pairs: number[] }[]) {
        const mine = r.pairs.filter((i) => status[i] === 'sent')
        if (mine.length === 0) continue
        const stores = mine.map((i) => pairs[i])
        inserts.push({ recipient_id: r.recipient_id, kind: 'store_shifts.dq_confirm_post', related_guard_id: r.related_guard_id, payload: { ...r.payload, digest: true, stores } })
        recipients.push({ recipient_id: r.recipient_id, stores: stores.map((p) => ({ detachment_id: p.detachment_id, shift: p.shift })) })
      }
      return Promise.resolve({
        data: { pairs: pairs.map((p, i) => ({ detachment_id: p.detachment_id, shift: p.shift, status: status[i], sent_at: '2026-10-03T02:00:00Z' })), recipients },
        error: null,
      })
    }
    const earlier = (tables.notifications ?? []).find((r) =>
      (r.payload as Row | null)?.detachment_id === args.p_det && (r.payload as Row | null)?.shift === args.p_shift
      && String(r.created_at) >= String(args.p_since))
    if (earlier) return Promise.resolve({ data: { status: 'already_sent', sent_at: earlier.created_at }, error: null })
    const rows = args.p_rows as Row[]
    for (const r of rows) {
      inserts.push({ recipient_id: r.recipient_id, kind: 'store_shifts.dq_confirm_post', related_guard_id: r.related_guard_id,
        payload: { detachment_id: args.p_det, shift: args.p_shift, ...(r.payload as Row) } })
    }
    return Promise.resolve({ data: { status: 'sent', inserted: rows.length, recipient_ids: rows.map((r) => r.recipient_id) }, error: null })
  }
  return { client: { from, rpc }, inserts, directInserts, rpcCalls, reads }
}

const DET = { id: 'd1', name: 'McDo Blas Oples' }
const tables = (extra: Record<string, Row[]> = {}): Record<string, Row[]> => ({
  detachments: [DET],
  detachment_supervisors: [
    { detachment_id: 'd1', employee_id: 'e1', position: 'Security Assistant' },
    { detachment_id: 'd1', employee_id: 'e2', position: 'Security Assistant' },
    { detachment_id: 'dX', employee_id: 'e9', position: 'Security Assistant' },
  ],
  employees: [
    { id: 'e1', full_name: 'Cruz, Juan', user_id: 'u1', linked_user_ids: ['u2', 'u1'], status: 'active' },
    { id: 'e2', full_name: 'Reyes, Ana', user_id: 'u3', linked_user_ids: null, status: 'active' },
    { id: 'e9', full_name: 'Other Store SA', user_id: 'u9', linked_user_ids: [], status: 'active' },
  ],
  notifications: [],
  user_notification_preferences: [],
  ...extra,
})
function setup(t: Record<string, Row[]>, opts: { failInsert?: boolean } = {}) {
  const user = makeDb(t)           // the admin's session client: detachments / supervisors / employees
  const admin = makeDb(t, opts)    // the service-role client: notifications + prefs
  createClient.mockResolvedValue(user.client)
  createAdminClient.mockReturnValue(admin.client)
  return { user, admin }
}

beforeEach(() => {
  vi.clearAllMocks()
  clock.now = 0
  requireAdmin.mockResolvedValue({ userId: 'admin-1' })
  requireSectionEdit.mockResolvedValue({ ok: true })
  hasAdminClient.mockReturnValue(true)
  delete process.env.EMAIL_NOTIFICATIONS_ENABLED
  getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app'] })
  resolveDispatch.mockImplementation(async (_s: string, _k: string, ctx: { subjectGuardUserIds: string[] }) =>
    ({ mode: 'registry', recipientIds: ctx.subjectGuardUserIds, channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null }))
  sendEmail.mockResolvedValue({ ok: true })
})

describe('notifySaAboutDq', () => {
  it('is rate-limited under its own dedicated key', () => {
    expect(rateLimitKeys).toContain('dq_notify_sa')
  })

  it('denies without master-lists edit and touches nothing', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'No edit access.' })
    const { admin } = setup(tables())
    expect(await notifySaAboutDq({ detId: 'd1', shift: 'day' })).toEqual({ ok: false, error: 'No edit access.' })
    expect(requireSectionEdit).toHaveBeenCalledWith('master-lists')
    expect(admin.inserts).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('rejects invalid input', async () => {
    setup(tables())
    for (const bad of [null, {}, { detId: '', shift: 'day' }, { detId: 'd1', shift: 'noon' }, { detId: 5, shift: 'day' }]) {
      expect(await notifySaAboutDq(bad as never)).toEqual({ ok: false, error: 'Invalid request.' })
    }
  })

  it('reports an unknown store', async () => {
    setup(tables())
    expect(await notifySaAboutDq({ detId: 'nope', shift: 'day' })).toEqual({ ok: false, error: 'Store not found.' })
  })

  it('refuses when the store has no SA, pointing at Copy note for SA', async () => {
    setup(tables({ detachment_supervisors: [] }))
    const res = await notifySaAboutDq({ detId: 'd1', shift: 'day' })
    expect(res).toMatchObject({ ok: false })
    expect((res as { error: string }).error).toContain('no Security Assistant')
    expect((res as { error: string }).error).toContain('Copy note for SA')
  })

  it('only Security Assistant assignments are recipients: a supervisor on the same store is never messaged', async () => {
    const { admin } = setup(tables({
      detachment_supervisors: [
        { detachment_id: 'd1', employee_id: 'e1', position: 'Security Assistant' },
        { detachment_id: 'd1', employee_id: 'eS', position: 'Supervisor' },
      ],
      employees: [
        { id: 'e1', full_name: 'Cruz, Juan', user_id: 'u1', linked_user_ids: [], status: 'active' },
        { id: 'eS', full_name: 'Boss, Sup', user_id: 'uS', linked_user_ids: [], status: 'active' },
      ],
    }))
    const res = await notifySaAboutDq({ detId: 'd1', shift: 'day' })
    expect(res).toMatchObject({ ok: true, message: 'Sent to Cruz, Juan' })
    expect(admin.inserts.map((r) => r.recipient_id)).toEqual(['u1'])
  })

  it('a supervisor-only store has no SA: no_sa, nothing sent, the 7-day claim is not burned', async () => {
    const { admin } = setup(tables({
      detachment_supervisors: [{ detachment_id: 'd1', employee_id: 'eS', position: 'Supervisor' }],
      employees: [{ id: 'eS', full_name: 'Boss, Sup', user_id: 'uS', linked_user_ids: [], status: 'active' }],
    }))
    const res = await notifySaAboutDq({ detId: 'd1', shift: 'day' }) as { ok: false; error: string }
    expect(res.ok).toBe(false)
    expect(res.error).toContain('no Security Assistant')
    expect(admin.rpcCalls).toHaveLength(0)
  })

  it('refuses when no SA has a login, naming them and pointing at Copy note for SA', async () => {
    setup(tables({ employees: [
      { id: 'e1', full_name: 'Cruz, Juan', user_id: null, linked_user_ids: [], status: 'active' },
      { id: 'e2', full_name: 'Reyes, Ana', user_id: null, linked_user_ids: null, status: 'active' },
    ] }))
    const res = await notifySaAboutDq({ detId: 'd1', shift: 'day' }) as { ok: false; error: string }
    expect(res.ok).toBe(false)
    expect(res.error).toContain('Cruz, Juan; Reyes, Ana have no app login')
    expect(res.error).toContain('Copy note for SA')
  })

  it('a resigned SA does not count as the store SA', async () => {
    setup(tables({ employees: [{ id: 'e1', full_name: 'Gone', user_id: 'u1', linked_user_ids: [], status: 'resigned' }, { id: 'e2', full_name: 'Reyes, Ana', user_id: 'u3', linked_user_ids: null, status: 'active' }] }))
    const res = await notifySaAboutDq({ detId: 'd1', shift: 'day' })
    expect(res).toMatchObject({ ok: true, message: 'Sent to Reyes, Ana' })
  })

  it('refuses a repeat for the same store + shift within 7 days, naming the PHT date', async () => {
    const { admin } = setup(tables({ notifications: [
      { kind: 'store_shifts.dq_confirm_post', created_at: '2026-10-03T02:00:00Z', payload: { detachment_id: 'd1', shift: 'day' } },
    ] }))
    const res = await notifySaAboutDq({ detId: 'd1', shift: 'day' }) as { ok: false; error: string }
    expect(res.ok).toBe(false)
    expect(res.error).toContain('Oct 3, 2026')
    expect(res.error).toContain('McDo Blas Oples')
    expect(admin.inserts).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('does not treat a different shift, or a send older than 7 days, as a repeat', async () => {
    setup(tables({ notifications: [
      { kind: 'store_shifts.dq_confirm_post', created_at: '2026-10-03T02:00:00Z', payload: { detachment_id: 'd1', shift: 'night' } },
      { kind: 'store_shifts.dq_confirm_post', created_at: '2026-09-20T02:00:00Z', payload: { detachment_id: 'd1', shift: 'day' } },
    ] }))
    expect(await notifySaAboutDq({ detId: 'd1', shift: 'day' })).toMatchObject({ ok: true })
  })

  it('happy path: one row per DISTINCT login (user_id + linked ids deduped), right payload, audited', async () => {
    const { admin } = setup(tables())
    const res = await notifySaAboutDq({ detId: 'd1', shift: 'day' })
    expect(res).toEqual({ ok: true, message: 'Sent to Cruz, Juan; Reyes, Ana' })
    expect(admin.inserts.map((r) => r.recipient_id)).toEqual(['u1', 'u2', 'u3'])
    expect(admin.inserts[0]).toEqual({
      recipient_id: 'u1', kind: 'store_shifts.dq_confirm_post', related_guard_id: 'e1',
      payload: {
        detachment_id: 'd1', store: 'McDo Blas Oples', shift: 'day',
        note: buildSaNote('McDo Blas Oples', 'day'), title: 'Please confirm a store post · McDo Blas Oples',
        source: 'admin', sent_by: 'admin-1',
      },
    })
    expect(admin.inserts[2].related_guard_id).toBe('e2')
    expect(admin.inserts.some((r) => r.recipient_id === 'u9')).toBe(false) // another store's SA
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      action: 'detachment.dq_notify_sa', resourceType: 'detachment', resourceId: 'd1',
      metadata: expect.objectContaining({ shift: 'day', notified: 3, via: 'dq_fix' }),
    }))
  })

  it('the message is derived server-side: extra client fields (note / store / recipients) are ignored', async () => {
    const { admin } = setup(tables())
    await notifySaAboutDq({ detId: 'd1', shift: 'night', note: 'PWNED', store: 'Evil Store', message: 'x', recipients: ['attacker'] } as never)
    for (const row of admin.inserts) {
      const p = row.payload as Record<string, unknown>
      expect(p.note).toBe(buildSaNote('McDo Blas Oples', 'night'))
      expect(p.store).toBe('McDo Blas Oples')
      expect(JSON.stringify(row)).not.toMatch(/PWNED|Evil Store|attacker/)
    }
    expect(admin.inserts.map((r) => r.recipient_id)).toEqual(['u1', 'u2', 'u3'])
  })

  it('reads SA logins with the admin session and notification state with the service-role client', async () => {
    const { user, admin } = setup(tables())
    await notifySaAboutDq({ detId: 'd1', shift: 'day' })
    expect(user.reads.map((r) => r.table)).toEqual(expect.arrayContaining(['detachments', 'detachment_supervisors', 'employees']))
    expect(user.reads.some((r) => r.table === 'notifications')).toBe(false)
    expect(admin.reads.some((r) => r.table === 'notifications')).toBe(false) // the claim lives in the RPC
    expect(admin.rpcCalls.map((c) => c.fn)).toEqual(['send_dq_confirm_post'])
  })

  it('sends only through send_dq_confirm_post: p_by is the signed-in admin and no direct notifications insert happens', async () => {
    const { admin } = setup(tables())
    await notifySaAboutDq({ detId: 'd1', shift: 'day', sentBy: 'attacker' } as never)
    expect(admin.directInserts).toEqual([])
    expect(admin.rpcCalls).toHaveLength(1)
    expect(admin.rpcCalls[0].args).toMatchObject({ p_det: 'd1', p_shift: 'day', p_by: 'admin-1' })
    expect(JSON.stringify(admin.rpcCalls[0].args)).not.toContain('attacker')
  })

  it('every SA login opted out → refused, nothing sent, not audited', async () => {
    const off = { 'store_shifts.dq_confirm_post': false }
    const { admin } = setup(tables({ user_notification_preferences: [
      { user_id: 'u1', prefs: off }, { user_id: 'u2', prefs: off }, { user_id: 'u3', prefs: off },
    ] }))
    const res = await notifySaAboutDq({ detId: 'd1', shift: 'day' }) as { ok: false; error: string }
    expect(res.ok).toBe(false)
    expect(res.error).toContain('turned this notification off')
    expect(res.error).toContain('Copy note for SA')
    expect(admin.inserts).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('one SA opted out, the other notified: ok, names only who got it', async () => {
    const off = { 'store_shifts.dq_confirm_post': false }
    setup(tables({ user_notification_preferences: [{ user_id: 'u1', prefs: off }, { user_id: 'u2', prefs: off }] }))
    expect(await notifySaAboutDq({ detId: 'd1', shift: 'day' })).toEqual({ ok: true, message: 'Sent to Reyes, Ana' })
  })

  it('an SA without a login alongside one with a login: sent, flagged partial with their name', async () => {
    setup(tables({ employees: [
      { id: 'e1', full_name: 'Cruz, Juan', user_id: null, linked_user_ids: [], status: 'active' },
      { id: 'e2', full_name: 'Reyes, Ana', user_id: 'u3', linked_user_ids: null, status: 'active' },
    ] }))
    const res = await notifySaAboutDq({ detId: 'd1', shift: 'day' }) as { ok: true; message: string; partial?: true }
    expect(res).toMatchObject({ ok: true, partial: true })
    expect(res.message).toContain('Sent to Reyes, Ana')
    expect(res.message).toContain('Cruz, Juan has no app login')
  })

  it('all inserts failing is an error, not a success', async () => {
    setup(tables(), { failInsert: true })
    expect(await notifySaAboutDq({ detId: 'd1', shift: 'day' })).toEqual({ ok: false, error: 'Could not send the notification. Try again.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('registry switched off → clear error', async () => {
    getNotificationMeta.mockResolvedValue({ enabled: false, channels: ['in_app'] })
    setup(tables())
    expect(await notifySaAboutDq({ detId: 'd1', shift: 'day' })).toEqual({ ok: false, error: 'This notification is switched off in Notification Settings.' })
  })

  it('no service-role key configured → refuses instead of sending blind', async () => {
    hasAdminClient.mockReturnValue(false)
    const { admin } = setup(tables())
    expect(await notifySaAboutDq({ detId: 'd1', shift: 'day' })).toMatchObject({ ok: false })
    expect(admin.inserts).toHaveLength(0)
  })

  it('email: loads addresses through the PII helper only when the channel is open, and emails once per SA', async () => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
    getNotificationMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
    loadEmployeePii.mockResolvedValue(new Map([['e1', { email: 'juan@x.ph' }], ['e2', { email: null }]]))
    setup(tables())
    const res = await notifySaAboutDq({ detId: 'd1', shift: 'day' })
    expect(res).toMatchObject({ ok: true })
    expect(loadEmployeePii).toHaveBeenCalledWith(['e1', 'e2'], ['email'], expect.stringContaining('master-lists'))
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'juan@x.ph' }))
  })

  it('in-app-only registry row never reads employee emails', async () => {
    setup(tables())
    await notifySaAboutDq({ detId: 'd1', shift: 'day' })
    expect(loadEmployeePii).not.toHaveBeenCalled()
    expect(sendEmail).not.toHaveBeenCalled()
  })

  // The REAL sender behind the bulk action (the mocked-sender cases live in dq-notify-sa-bulk-action.test.ts).
  describe('bulk Ask SAs through the real sender', () => {
    const evidence = (starts: number) => ({ starts, startShare: null, ends: 0, endShare: null, lastDate: null, endBasis: 'fallback', tier: 'none' })
    function setupBulk(t: Record<string, Row[]>) {
      const r = setup(t)
      loadShiftRollup.mockResolvedValue({
        dq: [{ detId: 'd1', store: 'McDo Blas Oples', region: 'R1', shift: 'day', kind: 'idof_no_window', detail: '', saRefs: [] }],
        perStore: [{ id: 'd1', name: 'McDo Blas Oples' }],
      })
      loadDqFixContext.mockResolvedValue({ backfill: { d1: { detId: 'd1', missing: { day: true, night: false }, day: null, night: null, evidence: { day: evidence(0) }, strength: 'none' } } })
      return r
    }

    it('sends ONE digest RPC call, one card per login, and never inserts into notifications', async () => {
      const bulk = setupBulk(tables())
      const res = await notifySaAboutDqBulk({ client: 'ps', targets: [{ detId: 'd1', shift: 'day' }] })
      expect(res).toMatchObject({ ok: true, sent: [{ detId: 'd1', store: 'McDo Blas Oples', shifts: ['day'] }], skipped: [] })
      expect(bulk.admin.directInserts).toEqual([])
      expect(bulk.admin.rpcCalls.map((c) => c.fn)).toEqual(['send_dq_confirm_post_digest'])
      expect(bulk.admin.rpcCalls[0].args).toMatchObject({
        p_pairs: [{ detachment_id: 'd1', shift: 'day', store: 'McDo Blas Oples' }], p_by: 'admin-1',
        p_rows: [
          { recipient_id: 'u1', related_guard_id: 'e1', payload: { source: 'admin', sent_by: 'admin-1' }, pairs: [0] },
          { recipient_id: 'u2', related_guard_id: 'e1', payload: { source: 'admin', sent_by: 'admin-1' }, pairs: [0] },
          { recipient_id: 'u3', related_guard_id: 'e2', payload: { source: 'admin', sent_by: 'admin-1' }, pairs: [0] },
        ],
      })
      expect(bulk.admin.inserts.map((r) => r.recipient_id)).toEqual(['u1', 'u2', 'u3'])
      expect(logAuditEvent).toHaveBeenLastCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ via: 'dq_bulk', notified: 3 }) }))
    })

    it('an SA with several stores gets ONE card listing them all (the point of the digest); both shifts of a store are two entries', async () => {
      const t = tables({
        detachments: [DET, { id: 'd2', name: 'McDo Aurora' }, { id: 'd3', name: 'McDo Zeta' }],
        detachment_supervisors: [
          { detachment_id: 'd1', employee_id: 'e1', position: 'Security Assistant' },
          { detachment_id: 'd2', employee_id: 'e1', position: 'Security Assistant' },
          { detachment_id: 'd3', employee_id: 'e2', position: 'Security Assistant' },
        ],
      })
      const bulk = setup(t)
      const item = (detId: string, store: string, shift: 'day' | 'night') => ({ detId, store, region: 'R1', shift, kind: 'idof_no_window', detail: '', saRefs: [] })
      loadShiftRollup.mockResolvedValue({
        dq: [item('d1', 'McDo Blas Oples', 'day'), item('d1', 'McDo Blas Oples', 'night'), item('d2', 'McDo Aurora', 'day'), item('d3', 'McDo Zeta', 'day')],
        perStore: [{ id: 'd1', name: 'McDo Blas Oples' }, { id: 'd2', name: 'McDo Aurora' }, { id: 'd3', name: 'McDo Zeta' }],
      })
      const ev = (starts: number) => ({ starts, startShare: null, ends: 0, endShare: null, lastDate: null, endBasis: 'fallback', tier: 'none' })
      const bf = (detId: string, shifts: ('day' | 'night')[]) => ({ detId, missing: { day: shifts.includes('day'), night: shifts.includes('night') }, day: null, night: null,
        evidence: Object.fromEntries(shifts.map((sh) => [sh, ev(0)])), strength: 'none' })
      loadDqFixContext.mockResolvedValue({ backfill: { d1: bf('d1', ['day', 'night']), d2: bf('d2', ['day']), d3: bf('d3', ['day']) } })
      const res = await notifySaAboutDqBulk({ client: 'ps', targets: [
        { detId: 'd1', shift: 'day' }, { detId: 'd1', shift: 'night' }, { detId: 'd2', shift: 'day' }, { detId: 'd3', shift: 'day' }] })
      expect(res).toMatchObject({ ok: true, skipped: [] })
      expect(bulk.admin.rpcCalls).toHaveLength(1)
      // e1 owns d1 + d2 with logins u1, u2 (user_id + linked); e2 owns d3 with login u3: 3 cards, not one per store
      expect(bulk.admin.inserts.map((r) => r.recipient_id)).toEqual(['u1', 'u2', 'u3'])
      const cardStores = (i: number) => ((bulk.admin.inserts[i].payload as Row).stores as { store: string; shift: string }[]).map((x) => `${x.store} ${x.shift}`)
      expect(cardStores(0)).toEqual(['McDo Aurora day', 'McDo Blas Oples day', 'McDo Blas Oples night'])
      expect(cardStores(1)).toEqual(cardStores(0))
      expect(cardStores(2)).toEqual(['McDo Zeta day'])
      // the summary still counts stores: three distinct, d1 with both shifts
      expect((res as { sent: { detId: string; shifts: string[] }[] }).sent).toEqual([
        { detId: 'd1', store: 'McDo Blas Oples', shifts: ['day', 'night'] }, { detId: 'd2', store: 'McDo Aurora', shifts: ['day'] }, { detId: 'd3', store: 'McDo Zeta', shifts: ['day'] }])
      expect(logAuditEvent).toHaveBeenCalledTimes(4) // one dq_notify_sa event per sent pair
    })

    it('a store already asked this week comes back as an already_sent skip (ok call)', async () => {
      setupBulk(tables({ notifications: [
        { kind: 'store_shifts.dq_confirm_post', created_at: '2026-10-03T02:00:00Z', payload: { detachment_id: 'd1', shift: 'day' } },
      ] }))
      const res = await notifySaAboutDqBulk({ client: 'ps', targets: [{ detId: 'd1', shift: 'day' }] })
      expect(res).toMatchObject({ ok: true, sent: [], buckets: { already_sent: ['McDo Blas Oples'], no_login: [], other: [], not_started: [] } })
    })
  })
})
