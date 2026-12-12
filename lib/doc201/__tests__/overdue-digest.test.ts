import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildOverdueDigest, runOverdueDigest, DOC201_OVERDUE_DIGEST_KIND, type OverdueDigestTotals } from '../overdue-digest'

const MONDAY = '2026-11-09'
const TUESDAY = '2026-11-10'
const TOTALS: OverdueDigestTotals = { overdue: 5, with_supervisor_overdue: 1, current_lane: 4, pending_lane: 1, guards: 5, detachments: 2, worst_overdue_days: 20 }
const TOP = [
  { detachment_id: 'd1', name: 'Alpha Site', overdue: 3, with_supervisor_overdue: 1, worst_overdue_days: 20 },
  { detachment_id: 'd2', name: 'Bravo Site', overdue: 2, with_supervisor_overdue: 0, worst_overdue_days: 1 },
]

import { fakeClaimsDb } from './digest-claims-fake'
import { DOC201_DIGEST_CLAIM_STALE_SECONDS } from '../digest-claims'

const figures = { status: 'figures', week: '2026-W46', totals: TOTALS, top: TOP }
/** A Supabase stand-in: the figures RPC answers `fig`; the claim lifecycle RPCs run on the in-memory fake. */
function sbWith(fig: unknown, db = fakeClaimsDb()) {
  const rpc = vi.fn(async (fn: string, args: Record<string, unknown>) => (fn === 'doc201_overdue_digest_figures' ? { data: fig, error: null } : db.rpc(fn, args)))
  return { rpc, db }
}
const deps = (over: Partial<Parameters<typeof runOverdueDigest>[1]> = {}) => ({
  today: MONDAY, isEnabled: async () => true,
  notify: vi.fn(async () => ({ inAppExpected: true, inAppRowId: 'row1' as string | null } as { inAppExpected: boolean; inAppRowId: string | null; skipped?: 'disabled' })), ...over,
})
const rpcNames = (sb: { rpc: { mock: { calls: unknown[][] } } }) => sb.rpc.mock.calls.map((c) => c[0])

describe('buildOverdueDigest', () => {
  it('states totals, with-supervisor, worst wait and the top detachments, with constant wording and no personal data', () => {
    const d = buildOverdueDigest(TOTALS, TOP, '2026-W46')
    expect(d.title).toBe('5 hard copies overdue this week')
    expect(d.body).toContain('5 hard copies are past the due date across 2 detachments.')
    expect(d.body).toContain('1 of them is with a supervisor. The longest wait is 20 days.')
    expect(d.body).toContain('- Alpha Site: 3 overdue (1 with a supervisor), longest 20 days')
    expect(d.body.indexOf('Alpha Site')).toBeLessThan(d.body.indexOf('Bravo Site'))
    expect(d.payload).toMatchObject({ week: '2026-W46', count: 5 })
  })
  it('singulars', () => {
    const d = buildOverdueDigest({ ...TOTALS, overdue: 1, detachments: 1, with_supervisor_overdue: 0, worst_overdue_days: 1 }, [], 'w')
    expect(d.body).toContain('1 hard copy is past the due date across 1 detachment.')
    expect(d.body).toContain('longest wait is 1 day.')
  })
})

describe('runOverdueDigest', () => {
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks() })

  it('sends on a Monday through notifyAdmins with the registry kind, then marks the claim delivered', async () => {
    const d = deps(); const sb = sbWith(figures)
    expect(await runOverdueDigest(sb, d)).toEqual({ digest: 'sent', digestOverdue: 5 })
    expect(d.notify).toHaveBeenCalledOnce()
    expect(d.notify).toHaveBeenCalledWith(expect.objectContaining({ type: DOC201_OVERDUE_DIGEST_KIND, priority: 'medium', strictRegistry: true }))
    expect(sb.rpc).toHaveBeenCalledWith('doc201_overdue_digest_figures', { p_today: MONDAY })
    expect(sb.rpc).toHaveBeenCalledWith('doc201_digest_claim_take', { p_kind: 'overdue_digest', p_window_key: '2026-W46', p_stale_after_seconds: DOC201_DIGEST_CLAIM_STALE_SECONDS })
    expect(sb.db.rows.get('overdue_digest|2026-W46')?.delivered).toBe(true)
  })
  it('sends with a week-keyed idempotency base, so a re-send of the same week is one provider email (#2293)', async () => {
    const d1 = deps(); const d2 = deps()
    await runOverdueDigest(sbWith(figures), d1)
    await runOverdueDigest(sbWith(figures), d2)
    const base = (d: ReturnType<typeof deps>) => ((d.notify as unknown as { mock: { calls: unknown[][] } }).mock.calls[0][0] as { idempotencyBase?: string }).idempotencyBase
    expect(base(d1)).toBe('doc201.overdue_digest:2026-W46')
    expect(base(d2)).toBe(base(d1))
    const d3 = deps(); await runOverdueDigest(sbWith({ ...figures, week: '2026-W47' }), d3)
    expect(base(d3)).toBe('doc201.overdue_digest:2026-W47')
  })
  it('marks delivered only AFTER the send, never when the send fails', async () => {
    const order: string[] = []
    const sb = sbWith(figures)
    const rpc = sb.rpc
    const d = deps({ notify: vi.fn(async () => { order.push('notify'); return { inAppExpected: true, inAppRowId: 'r' } }) })
    rpc.mockImplementation(async (fn: string, args: Record<string, unknown>) => {
      if (fn === 'doc201_digest_claim_delivered') order.push('delivered')
      return fn === 'doc201_overdue_digest_figures' ? { data: figures, error: null } : sb.db.rpc(fn, args)
    })
    await runOverdueDigest(sb, d)
    expect(order).toEqual(['notify', 'delivered'])

    const sb2 = sbWith(figures)
    await runOverdueDigest(sb2, deps({ notify: vi.fn(async () => { throw new Error('boom') }) }))
    expect(rpcNames(sb2)).not.toContain('doc201_digest_claim_delivered')
  })
  it('does nothing on any other day (no claim, no send)', async () => {
    const d = deps({ today: TUESDAY }); const sb = sbWith(figures)
    expect(await runOverdueDigest(sb, d)).toEqual({ digest: 'skipped_not_monday' })
    expect(sb.rpc).not.toHaveBeenCalled(); expect(d.notify).not.toHaveBeenCalled()
  })
  it('a disabled registry kind sends nothing and takes no claim', async () => {
    const d = deps({ isEnabled: async () => false }); const sb = sbWith(figures)
    expect(await runOverdueDigest(sb, d)).toEqual({ digest: 'disabled' })
    expect(sb.rpc).not.toHaveBeenCalled(); expect(d.notify).not.toHaveBeenCalled()
  })
  it('a registry gate that throws fails closed: failed, no claim, nothing sent', async () => {
    const d = deps({ isEnabled: async () => { throw new Error('registry down') } }); const sb = sbWith(figures)
    expect(await runOverdueDigest(sb, d)).toEqual({ digest: 'failed' })
    expect(sb.rpc).not.toHaveBeenCalled(); expect(d.notify).not.toHaveBeenCalled()
  })
  it('this ISO week already delivered => no send', async () => {
    const d = deps(); const sb = sbWith(figures)
    await runOverdueDigest(sb, deps())
    expect(await runOverdueDigest(sb, d)).toEqual({ digest: 'already_sent' })
    expect(d.notify).not.toHaveBeenCalled()
  })
  it('another run holds a fresh undelivered claim => in_progress, nothing sent', async () => {
    const sb = sbWith(figures)
    sb.db.rows.set('overdue_digest|2026-W46', { token: 'other', claimedAt: 1_000_000, delivered: false })
    const d = deps()
    expect(await runOverdueDigest(sb, d)).toEqual({ digest: 'in_progress' })
    expect(d.notify).not.toHaveBeenCalled()
  })
  it('nothing overdue => no claim, no send', async () => {
    const d = deps(); const sb = sbWith({ status: 'nothing', week: '2026-W46' })
    expect((await runOverdueDigest(sb, d)).digest).toBe('nothing')
    expect(rpcNames(sb)).not.toContain('doc201_digest_claim_take')
    expect(d.notify).not.toHaveBeenCalled()
  })
  it('a failed send gives the claim back with its token and reports failed', async () => {
    const d = deps({ notify: vi.fn(async () => { throw new Error('boom') }) }); const sb = sbWith(figures)
    expect((await runOverdueDigest(sb, d)).digest).toBe('failed')
    expect(sb.rpc).toHaveBeenCalledWith('doc201_digest_claim_release', { p_kind: 'overdue_digest', p_window_key: '2026-W46', p_token: 'tok-1' })
    expect(sb.db.rows.size).toBe(0)
  })
  it('an in-app row that was expected but not written also releases', async () => {
    const d = deps({ notify: vi.fn(async () => ({ inAppExpected: true, inAppRowId: null })) }); const sb = sbWith(figures)
    expect((await runOverdueDigest(sb, d)).digest).toBe('failed')
    expect(sb.db.rows.size).toBe(0)
  })
  it('delivery found the kind disabled: the claim is released and the week reported disabled, so a re-run after re-enabling sends', async () => {
    const sb = sbWith(figures)
    const off = deps({ notify: vi.fn(async () => ({ inAppExpected: false, inAppRowId: null, skipped: 'disabled' as const })) })
    expect(await runOverdueDigest(sb, off)).toEqual({ digest: 'disabled' })
    expect(sb.db.rows.size).toBe(0)
    const on = deps()
    expect(await runOverdueDigest(sb, on)).toEqual({ digest: 'sent', digestOverdue: 5 })
    expect(on.notify).toHaveBeenCalledOnce()
  })
  it('delivery found the kind disabled AND the release fails: reported failed (the claim stays reclaimable)', async () => {
    const sb = sbWith(figures); sb.db.down.release = true
    const off = deps({ notify: vi.fn(async () => ({ inAppExpected: false, inAppRowId: null, skipped: 'disabled' as const })) })
    expect(await runOverdueDigest(sb, off)).toEqual({ digest: 'failed', digestOverdue: 5 })
  })
  it('throws when the figures RPC errors', async () => {
    const sb = { rpc: vi.fn(async () => ({ data: null, error: { code: 'x' } })) }
    await expect(runOverdueDigest(sb, deps())).rejects.toThrow('doc201_overdue_digest_figures failed')
  })
  it('throws when the claim RPC errors (the route fails the run; nothing is sent)', async () => {
    const sb = sbWith(figures); sb.db.down.take = true
    const d = deps()
    await expect(runOverdueDigest(sb, d)).rejects.toThrow('doc201_digest_claim_take failed')
    expect(d.notify).not.toHaveBeenCalled()
  })

  describe('retry after recovery (#1904)', () => {
    it('send fails AND release fails: inside the stale window a re-run is in_progress and sends nothing; after it, the claim is reclaimed and delivered', async () => {
      const sb = sbWith(figures)
      sb.db.down.release = true
      const failing = deps({ notify: vi.fn(async () => { throw new Error('db down') }) })
      expect((await runOverdueDigest(sb, failing)).digest).toBe('failed')
      expect(sb.db.rows.get('overdue_digest|2026-W46')?.delivered).toBe(false) // stuck claim

      sb.db.down.release = false
      const early = deps()
      sb.db.advance(DOC201_DIGEST_CLAIM_STALE_SECONDS - 1)
      expect(await runOverdueDigest(sb, early)).toEqual({ digest: 'in_progress' })
      expect(early.notify).not.toHaveBeenCalled()

      const later = deps()
      sb.db.advance(2)
      expect(await runOverdueDigest(sb, later)).toEqual({ digest: 'sent', digestOverdue: 5 })
      expect(later.notify).toHaveBeenCalledOnce()
      expect(sb.db.rows.get('overdue_digest|2026-W46')?.delivered).toBe(true)
      expect(await runOverdueDigest(sb, deps())).toEqual({ digest: 'already_sent' })
    })
    it('the abandoned run (reclaimed meanwhile) cannot mark the week delivered: the flag is raised', async () => {
      const sb = sbWith(figures)
      const slow = deps({ notify: vi.fn(async () => { sb.db.advance(DOC201_DIGEST_CLAIM_STALE_SECONDS + 1); await sb.db.rpc('doc201_digest_claim_take', { p_kind: 'overdue_digest', p_window_key: '2026-W46', p_stale_after_seconds: DOC201_DIGEST_CLAIM_STALE_SECONDS }); return { inAppExpected: true, inAppRowId: 'r' } }) })
      expect(await runOverdueDigest(sb, slow)).toEqual({ digest: 'sent', digestOverdue: 5, deliveredMarkFailed: true })
    })
  })

  describe('a failed delivered-mark after a real send', () => {
    it('still reports sent (it went out) but raises deliveredMarkFailed and logs a constant message', async () => {
      const sb = sbWith(figures); sb.db.down.delivered = true
      const d = deps()
      expect(await runOverdueDigest(sb, d)).toEqual({ digest: 'sent', digestOverdue: 5, deliveredMarkFailed: true })
      expect(d.notify).toHaveBeenCalledOnce()
      expect(sb.db.rows.get('overdue_digest|2026-W46')?.delivered).toBe(false) // reclaimable: a possible duplicate beats a lost notice
      expect(console.error).toHaveBeenCalledWith('[doc201-overdue-digest] marking the claim delivered failed', expect.anything())
    })
  })

  it('a failed release is logged with a constant message and still reports failed', async () => {
    const sb = sbWith(figures); sb.db.down.release = true
    await runOverdueDigest(sb, deps({ notify: vi.fn(async () => { throw new Error('boom') }) }))
    expect(console.error).toHaveBeenCalledWith('[doc201-overdue-digest] claim release failed; the week is reclaimable after the stale window', expect.anything())
  })
})
