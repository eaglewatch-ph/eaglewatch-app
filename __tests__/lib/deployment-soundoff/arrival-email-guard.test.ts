import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockSendEmail = vi.fn(async (..._: unknown[]) => ({ ok: true as const }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: (...a: unknown[]) => mockSendEmail(...a) }))
const mockGetMeta = vi.fn()
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: (...a: unknown[]) => mockGetMeta(...a) }))
const mockCapExceeded = vi.fn((..._: unknown[]) => false)
const mockLogCapped = vi.fn(async (..._: unknown[]) => {})
vi.mock('@/lib/notifications/fanout-cap', () => ({
  fanoutCapExceeded: (...a: unknown[]) => mockCapExceeded(...a),
  logCappedBlast: (...a: unknown[]) => mockLogCapped(...a),
}))

const h = vi.hoisted(() => ({ readErrorTable: null as null | string, inserts: [] as string[] }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => ({ mode: 'legacy' }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const q: any = { select: () => q, eq: () => q, is: () => q, lte: () => q, gte: () => q, in: () => q, or: () => q, overlaps: () => q, contains: () => q }
      q.insert = async () => { h.inserts.push(table); return { error: null } }
      q.then = (res: (v: unknown) => unknown) => res({ data: [{ id: 'u1' }], error: h.readErrorTable === table ? { code: '42501' } : null })
      return q
    },
  }),
}))

// Task 7 (PR4 §5): the per-obligation sendArrivalEmails was replaced by the
// per-run flushArrivalEmails — the registry gate now lives in the flush.
import { flushArrivalEmails, fireArrivalOverdueNotification } from '@/lib/deployment-soundoff/notifications'
import type { ArrivalObligationRow } from '@/lib/deployment-soundoff/read'
import type { ArrivalEmailItem } from '@/lib/deployment-soundoff/email-batch'

const adminStub = {
  from: () => ({
    select: () => ({ in: () => ({ data: [{ id: 'u1', email: 'g@x.ph' }] }) }),
  }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
} as any

const sinkItem = (kind: ArrivalEmailItem['kind'], recipients: string[]): ArrivalEmailItem => ({
  kind,
  recipientIds: recipients,
  movementId: 'm1',
  payload: {
    guard_full_name: 'Guard A', detachment_name: 'Site A', shift: 'DS',
    effective_date: '2026-07-23', deadline: '2026-07-23T00:30:00.000Z',
  },
})

beforeEach(() => {
  mockSendEmail.mockClear(); mockGetMeta.mockClear()
  mockCapExceeded.mockClear(); mockCapExceeded.mockReturnValue(false)
  mockLogCapped.mockClear()
  process.env.EMAIL_NOTIFICATIONS_ENABLED = 'true'
})

describe('flushArrivalEmails registry guard', () => {
  it('does NOT email when the registry channels exclude email', async () => {
    mockGetMeta.mockResolvedValue({ enabled: true, channels: ['in_app'] })
    await flushArrivalEmails(adminStub, [sinkItem('arrival_soundoff_overdue', ['u1'])], [])
    expect(mockSendEmail).not.toHaveBeenCalled()
  })
  it('does NOT email when the kind is disabled', async () => {
    mockGetMeta.mockResolvedValue({ enabled: false, channels: ['in_app', 'email'] })
    await flushArrivalEmails(adminStub, [sinkItem('arrival_soundoff_overdue', ['u1'])], [])
    expect(mockSendEmail).not.toHaveBeenCalled()
  })
  it('does NOT email when EMAIL_NOTIFICATIONS_ENABLED is off, regardless of registry', async () => {
    process.env.EMAIL_NOTIFICATIONS_ENABLED = 'false'
    mockGetMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
    await flushArrivalEmails(adminStub, [sinkItem('arrival_soundoff_overdue', ['u1'])], [])
    expect(mockSendEmail).not.toHaveBeenCalled()
  })
  it('DOES email when channels include email and the kind is enabled', async () => {
    mockGetMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
    await flushArrivalEmails(adminStub, [sinkItem('arrival_soundoff_overdue', ['u1'])], [])
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    const arg = mockSendEmail.mock.calls[0][0] as { throttle?: unknown }
    // Per-recipient throttle enforcement rides inside sendEmail (spec PR4 §4.1).
    expect(arg.throttle).toEqual({ source: 'personal', kind: 'arrival_soundoff_overdue' })
  })
  it('sends ONE batched email per (recipient, kind) — not one per obligation', async () => {
    mockGetMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
    await flushArrivalEmails(adminStub, [
      sinkItem('arrival_soundoff_overdue', ['u1']),
      { ...sinkItem('arrival_soundoff_overdue', ['u1']), movementId: 'm2' },
    ], [])
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
  })
  it('suppresses a single fire that exceeds the cap (logs one summary row)', async () => {
    mockGetMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'], email_fanout_cap: 1 })
    mockCapExceeded.mockReturnValue(true)
    await flushArrivalEmails(adminStub, [sinkItem('arrival_soundoff_overdue', ['u1'])], [])
    expect(mockSendEmail).not.toHaveBeenCalled()
    expect(mockLogCapped).toHaveBeenCalledTimes(1)
  })
  // F7 (review): the cap must be evaluated PER FIRE (spec §4.3 — "if a
  // single fire resolves to more than N email recipients"), not unioned
  // across every fire in the run. 15 small fires (1-2 recipients each) must
  // not union past a cap of 10 and suppress the whole rung — only a single
  // pathological fire that alone exceeds the cap should be suppressed.
  it('caps a single oversized fire but lets a sibling small fire in the same kind still send, and leaves other kinds unaffected', async () => {
    mockGetMeta.mockImplementation(async (_src: unknown, kind: unknown) => ({
      enabled: true, channels: ['in_app', 'email'],
      email_fanout_cap: kind === 'arrival_soundoff_overdue' ? 1 : null,
    }))
    // Real per-item semantics (not the always-true stub above): capped iff
    // this ONE fire's recipient count exceeds its kind's cap.
    mockCapExceeded.mockImplementation((cap: unknown, count: unknown) =>
      typeof cap === 'number' && cap > 0 && (count as number) > cap)
    const bigFire = { ...sinkItem('arrival_soundoff_overdue', ['u1', 'u2']), movementId: 'm-big' } // 2 > cap 1
    const smallFire = { ...sinkItem('arrival_soundoff_overdue', ['u1']), movementId: 'm-small' } // 1 <= cap 1
    const otherKindFire = { ...sinkItem('arrival_soundoff_officer_escalation', ['u1']), movementId: 'm-other' } // no cap
    await flushArrivalEmails(adminStub, [bigFire, smallFire, otherKindFire], [])
    // Only the big fire's kind+recipient union would have tripped a run-wide
    // cap; per-fire, the small fire and the uncapped kind both still send.
    expect(mockSendEmail).toHaveBeenCalledTimes(2)
    const kindsSent = mockSendEmail.mock.calls.map((c) => (c[0] as { log?: { kind?: string } }).log?.kind)
    expect(kindsSent).toContain('arrival_soundoff_overdue')
    expect(kindsSent).toContain('arrival_soundoff_officer_escalation')
    // One summary row for the one capped fire, sized off ITS recipient count.
    expect(mockLogCapped).toHaveBeenCalledTimes(1)
    expect(mockLogCapped).toHaveBeenCalledWith('personal', 'arrival_soundoff_overdue', 2)
  })
  it('skips a recipient with no profile email; others still get sent', async () => {
    mockGetMeta.mockResolvedValue({ enabled: true, channels: ['in_app', 'email'] })
    // adminStub's profiles lookup only knows u1 — u2 has no email.
    await flushArrivalEmails(adminStub, [sinkItem('arrival_soundoff_overdue', ['u1', 'u2'])], [])
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    const sent = mockSendEmail.mock.calls[0][0] as { to?: string }
    expect(sent.to).toBe('g@x.ph')
  })
})

// R1-B1: the overdue alert's supervisor lookup. [] reads as "no supervisor assigned" (alert goes to the admin pool) and the sweep then
// stamps arrival_overdue_notified_at; a failed read must instead reject so the sweep's per-row catch skips the stamp and the next run re-fires.
describe('fireArrivalOverdueNotification: failed supervisor lookup', () => {
  const obligation = { movementId: 'm1', guardId: 'g1', detachmentId: 'd1', guardName: 'Guard A', detachmentName: 'Site A', shift: 'DS', effectiveDate: '2026-07-23', status: { deadline: '2026-07-23T00:30:00.000Z' } } as unknown as ArrivalObligationRow
  beforeEach(() => { h.readErrorTable = null; h.inserts = []; vi.spyOn(console, 'error').mockImplementation(() => {}) })

  it('a failed dar_supervisor_coverage read rejects: no admin-pool fallback rows, nothing for the sweep to stamp', async () => {
    h.readErrorTable = 'dar_supervisor_coverage'
    const sink: ArrivalEmailItem[] = []
    await expect(fireArrivalOverdueNotification(obligation, sink)).rejects.toThrow('detachment supervisor lookup failed')
    expect(h.inserts).toEqual([])
    expect(sink).toEqual([])
  })
  it('control: both reads succeed with no supervisors → falls back to the admin pool as before', async () => {
    await fireArrivalOverdueNotification(obligation, [])
    expect(h.inserts).toEqual(['notifications'])
  })
})
