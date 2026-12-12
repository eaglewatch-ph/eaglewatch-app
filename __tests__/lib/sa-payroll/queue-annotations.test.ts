import { describe, it, expect, vi, beforeEach } from 'vitest'

const verifyBeforeApprove = vi.fn(async (_a: unknown, ids: string[]) => new Map(ids.map((id) => [id, id === 'p2' ? { kind: 'changed', storedHours: 86.5, currentHours: 91 } : { kind: 'match', fingerprint: 'f' }])))
vi.mock('@/lib/sa-payroll/approval-check', () => ({ verifyBeforeApprove: (...a: unknown[]) => verifyBeforeApprove(...(a as [unknown, string[]])) }))
const loadSubmitAttempts = vi.fn<(...a: unknown[]) => Promise<unknown>>()
vi.mock('@/lib/sa-payroll/submit-attempts', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/submit-attempts')>()),
  loadSubmitAttempts: (...a: unknown[]) => loadSubmitAttempts(...a),
}))
const loadSaPeriods = vi.fn(async (..._a: unknown[]) => [{ id: 'p-canon', start_date: '2026-05-01', end_date: '2026-05-15' }])
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/periods')>()),
  loadSaPeriods: (...a: unknown[]) => loadSaPeriods(...a),
}))

const loadPendingRequests = vi.fn<(...a: unknown[]) => Promise<unknown>>()
vi.mock('@/lib/sa-payroll/corrections/pending', () => ({ loadPendingRequests: (...a: unknown[]) => loadPendingRequests(...a) }))

const loadAppliedFixCounts = vi.fn<(...a: unknown[]) => Promise<unknown>>()
vi.mock('@/lib/sa-payroll/corrections/applied-counts', () => ({
  loadAppliedFixCounts: (...a: unknown[]) => loadAppliedFixCounts(...a),
  appliedFixKey: (s: string, p: string) => `${s}:${p}`,
}))

import { annotateQueueRows } from '@/lib/sa-payroll/queue-annotations'
import { UNAVAILABLE_VERDICT } from '@/lib/sa-payroll/queue-signals'

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, sa_id: 'sa-1', queue_status: 'pending', submitted_at: '2026-05-16T00:00:00Z', reviewed_at: null,
  period_start: '2026-05-01', period_end: '2026-05-15', payroll_period_id: 'p-twin', ...over,
})

beforeEach(() => {
  verifyBeforeApprove.mockClear()
  loadSubmitAttempts.mockReset()
  loadPendingRequests.mockReset()
  loadPendingRequests.mockResolvedValue({ ok: true, items: [] })
  loadAppliedFixCounts.mockReset()
  loadAppliedFixCounts.mockResolvedValue(new Map([['sa-1:p-twin', 2]]))
  loadSubmitAttempts.mockResolvedValue({ ok: true, byDmc: new Map([['d1', { at: '2026-05-16T02:00:00Z', openDutyCount: 2 }]]) })
})

describe('annotateQueueRows', () => {
  it('pending: match → null, changed → old/new; draft refusal → canonical-period link', async () => {
    const m = await annotateQueueRows({}, {}, [row('p1'), row('p2'), row('d1', { queue_status: 'draft', submitted_at: null })])
    expect(m.get('p1')?.verification).toBeNull()
    expect(m.get('p2')?.verification).toEqual({ kind: 'changed', storedHours: 86.5, currentHours: 91 })
    expect(m.get('d1')?.refusedSubmit?.href).toBe('/dashboard/reports/admin/sa-payroll/open-duties?sa=sa-1&period=p-canon')
    expect(m.get('d1')?.refusalsUnavailable).toBe(false)
  })

  it('a successful audit read with no refusal is a known "never refused" (not unknown)', async () => {
    loadSubmitAttempts.mockResolvedValue({ ok: true, byDmc: new Map() })
    const m = await annotateQueueRows({}, {}, [row('d1', { queue_status: 'draft', submitted_at: null })])
    expect(m.get('d1')?.refusedSubmit).toBeNull()
    expect(m.get('d1')?.refusalsUnavailable).toBe(false)
  })

  it('a failed canonical-period lookup (the degrading loader returns []) falls back to the DMC period id', async () => {
    // loadSaPeriods never rejects (readSaPeriods catches and logs its own failure), so the failure shape is [] - best-effort by design.
    loadSaPeriods.mockResolvedValueOnce([])
    const m = await annotateQueueRows({}, {}, [row('d1', { queue_status: 'draft', submitted_at: null })])
    expect(m.get('d1')?.refusedSubmit?.href).toBe('/dashboard/reports/admin/sa-payroll/open-duties?sa=sa-1&period=p-twin')
  })

  it('only pending ids are re-verified; drafts and decided rows are not', async () => {
    await annotateQueueRows({}, {}, [row('p1'), row('a1', { queue_status: 'approved' }), row('d1', { queue_status: 'draft', submitted_at: null })])
    expect(verifyBeforeApprove).toHaveBeenCalledWith({}, ['p1'])
  })

  it('a refusal that no longer applies (sent back since) is not surfaced', async () => {
    const m = await annotateQueueRows({}, {}, [row('d1', { queue_status: 'draft', submitted_at: null, reviewed_at: '2026-05-17T00:00:00Z' })])
    expect(m.get('d1')?.refusedSubmit).toBeNull()
  })

  it('falls back to the DMC\'s own period id when no canonical period matches the window', async () => {
    const m = await annotateQueueRows({}, {}, [row('d1', { queue_status: 'draft', submitted_at: null, period_start: '2026-06-01', period_end: '2026-06-15' })])
    expect(m.get('d1')?.refusedSubmit?.href).toBe('/dashboard/reports/admin/sa-payroll/open-duties?sa=sa-1&period=p-twin')
  })

  it('a verdict map that lacks a pending id fails closed: unavailable, never null (unchanged)', async () => {
    verifyBeforeApprove.mockResolvedValueOnce(new Map())
    const m = await annotateQueueRows({}, {}, [row('p1')])
    expect(m.get('p1')?.verification).toEqual({ kind: 'unavailable' })
    expect(m.get('p1')?.verification).toBe(UNAVAILABLE_VERDICT)   // pins the fail-closed value; the shared-object identity itself is guaranteed by toQueueVerification (see queue-signals.test.ts)
  })

  it('no service role → pending rows are unavailable, no refusals, never throws', async () => {
    const m = await annotateQueueRows(null, {}, [row('p1'), row('d1', { queue_status: 'draft', submitted_at: null })])
    expect(m.get('p1')?.verification).toEqual({ kind: 'unavailable' })
    expect(m.get('p1')?.verification).toBe(UNAVAILABLE_VERDICT)   // pins the fail-closed value; the shared-object identity itself is guaranteed by toQueueVerification (see queue-signals.test.ts)
    expect(m.get('d1')?.refusedSubmit).toBeNull()
    expect(m.get('d1')?.refusalsUnavailable).toBe(true)
    expect(m.get('p1')?.refusalsUnavailable).toBe(false)
    expect(verifyBeforeApprove).not.toHaveBeenCalled()
    expect(loadSubmitAttempts).not.toHaveBeenCalled()
  })

  it('audit read failed → no refusal pills, pending verification still computed, never throws', async () => {
    loadSubmitAttempts.mockResolvedValue({ ok: false })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const m = await annotateQueueRows({}, {}, [row('p2'), row('d1', { queue_status: 'draft', submitted_at: null })])
    expect(m.get('d1')?.refusedSubmit).toBeNull()
    expect(m.get('d1')?.refusalsUnavailable).toBe(true)
    expect(m.get('p2')?.refusalsUnavailable).toBe(false)
    expect(m.get('p2')?.verification).toEqual({ kind: 'changed', storedHours: 86.5, currentHours: 91 })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  describe('applied fixes', () => {
    it('fixesApplied comes from ONE batched loader call over every row pair', async () => {
      const m = await annotateQueueRows({}, {}, [row('p1'), row('p2', { sa_id: 'sa-2', payroll_period_id: 'p-x' })])
      expect(loadAppliedFixCounts).toHaveBeenCalledTimes(1)
      expect(loadAppliedFixCounts).toHaveBeenCalledWith({}, [{ saId: 'sa-1', periodId: 'p-twin' }, { saId: 'sa-2', periodId: 'p-x' }])
      expect(m.get('p1')).toMatchObject({ fixesApplied: 2, fixesUnavailable: false })
      expect(m.get('p2')).toMatchObject({ fixesApplied: 0, fixesUnavailable: true })   // the map had no entry for this pair: unknown, not 0
    })
    it('a REJECTED loader marks every row unavailable (never 0 fixes) and does not break the other signals', async () => {
      loadAppliedFixCounts.mockRejectedValue(new Error('boom'))
      const err = vi.spyOn(console, 'error').mockImplementation(() => {})
      const m = await annotateQueueRows({}, {}, [row('p1')])
      expect(m.get('p1')).toMatchObject({ fixesApplied: 0, fixesUnavailable: true })
      expect(m.get('p1')?.verification).toBeNull()
      err.mockRestore()
    })
    it('a row with no payroll_period_id cannot be attributed: unavailable', async () => {
      const m = await annotateQueueRows({}, {}, [row('p1', { payroll_period_id: null })])
      expect(m.get('p1')?.fixesUnavailable).toBe(true)
    })
    it('without a service role every row is unavailable and the loader is not called', async () => {
      const m = await annotateQueueRows(null, {}, [row('p1')])
      expect(loadAppliedFixCounts).not.toHaveBeenCalled()
      expect(m.get('p1')?.fixesUnavailable).toBe(true)
    })
  })

  describe('waiting correction requests', () => {
    const req = (id: string, targetAt: string | null, over: Record<string, unknown> = {}) => ({ id, saId: 'sa-1', soundoffId: 's-' + id, kind: 'add_end', requestedAt: '2026-05-20T00:00:00Z', targetAt, ...over })
    const first = row('r1', { period_start: '2026-05-01', period_end: '2026-05-15' })
    const second = row('r2', { period_start: '2026-05-16', period_end: '2026-05-31' })

    it('reads the waiting requests ONCE per call, not per row', async () => {
      await annotateQueueRows({}, {}, [first, second, row('r3')])
      expect(loadPendingRequests).toHaveBeenCalledTimes(1)
    })

    it('counts the requests whose target PHT day is in the row period and SA; links to the Corrections tab filtered by SA', async () => {
      loadPendingRequests.mockResolvedValue({ ok: true, items: [
        req('a', '2026-05-10T04:00:00Z'), req('b', '2026-05-12T04:00:00Z'), req('c', '2026-05-20T04:00:00Z'),
        req('d', '2026-05-10T04:00:00Z', { saId: 'sa-2' }),
      ] })
      const m = await annotateQueueRows({}, {}, [first, second])
      expect(m.get('r1')?.pendingCorrections).toEqual({ count: 2, href: '/dashboard/reports/admin/sa-payroll/corrections?sa=sa-1&status=requested' })
      expect(m.get('r2')?.pendingCorrections?.count).toBe(1)
      expect(m.get('r1')?.pendingUnavailable).toBe(false)
    })

    it('16 May 00:30 PHT (15 May 16:30 UTC) belongs to the 16-31 row only', async () => {
      loadPendingRequests.mockResolvedValue({ ok: true, items: [req('edge', '2026-05-15T16:30:00Z')] })
      const m = await annotateQueueRows({}, {}, [first, second])
      expect(m.get('r1')?.pendingCorrections).toBeNull()
      expect(m.get('r2')?.pendingCorrections?.count).toBe(1)
    })

    it('a request with no target time is counted on no period row', async () => {
      loadPendingRequests.mockResolvedValue({ ok: true, items: [req('n', null)] })
      const m = await annotateQueueRows({}, {}, [first, second])
      expect(m.get('r1')?.pendingCorrections).toBeNull()
      expect(m.get('r2')?.pendingCorrections).toBeNull()
    })

    it('no admin client → unavailable on every row, no pill, no read', async () => {
      const m = await annotateQueueRows(null, {}, [first, second])
      for (const id of ['r1', 'r2']) { expect(m.get(id)?.pendingUnavailable).toBe(true); expect(m.get(id)?.pendingCorrections).toBeNull() }
      expect(loadPendingRequests).not.toHaveBeenCalled()
    })

    it('a failed read is unknown, never zero', async () => {
      loadPendingRequests.mockResolvedValue({ ok: false })
      const m = await annotateQueueRows({}, {}, [first, second])
      for (const id of ['r1', 'r2']) { expect(m.get(id)?.pendingUnavailable).toBe(true); expect(m.get(id)?.pendingCorrections).toBeNull() }
    })

    it('uses a pre-loaded read when the caller already has one (the page also needs the total for the tab bar)', async () => {
      const m = await annotateQueueRows({}, {}, [first], { ok: true, items: [req('a', '2026-05-10T04:00:00Z')] } as never)
      expect(loadPendingRequests).not.toHaveBeenCalled()
      expect(m.get('r1')?.pendingCorrections?.count).toBe(1)
    })
  })
})
