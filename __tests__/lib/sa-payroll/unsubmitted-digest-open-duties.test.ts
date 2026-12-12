// runSaPayrollUnsubmittedDigest annotates every owed period with its open-duty count from the SHARED strict scan, called once with
// ALL the owed pairs (252 here: the old capped loader dropped the oldest 52). Real roster / period / scan readers against the
// in-memory double; only the notification registry and the sender are stubbed.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { memorySupabase } from './helpers/memory-supabase'
import { twinRows, TODAY } from './helpers/sa-windows'

const h = vi.hoisted(() => ({ send: vi.fn(), countsSpy: vi.fn() }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true, channels: ['in_app'] }) }))
vi.mock('@/lib/sa-payroll/unsubmitted-nudge', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/unsubmitted-nudge')>()),
  loadTodaysNudgeKeys: async () => new Set<string>(),
  sendUnsubmittedNudge: (...a: unknown[]) => h.send(...a),
}))
vi.mock('@/lib/sa-payroll/open-duty-counts', async (orig) => {
  const actual = await orig<typeof import('@/lib/sa-payroll/open-duty-counts')>()
  return { openDutyCountsForPairs: (...a: Parameters<typeof actual.openDutyCountsForPairs>) => h.countsSpy(actual, ...a) }
})

import { runSaPayrollUnsubmittedDigest } from '@/lib/sa-payroll/unsubmitted-digest'

const saIds = Array.from({ length: 21 }, (_, i) => `sa-${String(i).padStart(2, '0')}`)
const so = (id: string, sa: string, at: string, type: 'start' | 'end') => ({ id, sa_id: sa, submitted_at: at, type, status: 'on_duty', shift: 'DS', deleted_at: null })
const oldest = twinRows(30)[12 * 2]          // k=12: the 12th (oldest in reach) finished period
const tables = () => ({
  detachment_supervisors: saIds.map((id) => ({ position: 'Security Assistant', employees: { id, full_name: id, user_id: null, employee_type: 'sa', status: 'on_duty' } })),
  payroll_periods: twinRows(30),
  v_sa_payroll_dmc_rows: [],
  employees: saIds.map((id) => ({ id, email: null, user_id: `u-${id}`, linked_user_ids: [] })),
  sa_soundoffs: [
    // every SA filed before all 12 windows, so no cell is pre-data
    ...saIds.flatMap((id) => [so(`a-${id}`, id, '2025-06-01T00:00:00Z', 'start'), so(`b-${id}`, id, '2025-06-01T08:00:00Z', 'end')]),
    // sa-00: an orphan End in the OLDEST period
    so('e-oldest', 'sa-00', `${oldest.start_date}T02:00:00Z`, 'end'),
  ],
})

beforeEach(() => {
  h.send.mockReset(); h.send.mockResolvedValue({ skipped: null, notified: 1, emailed: 0 })
  h.countsSpy.mockReset()
  h.countsSpy.mockImplementation((actual: { openDutyCountsForPairs: (...a: unknown[]) => unknown }, ...a: unknown[]) => actual.openDutyCountsForPairs(...a))
})

const periodsSentTo = (saId: string) => h.send.mock.calls.find((c) => c[1].saId === saId)![1].periods as Array<{ startDate: string; openDuties?: number }>

describe('runSaPayrollUnsubmittedDigest — open-duty counts come from the shared scan', () => {
  it('calls the scan ONCE with all 252 owed pairs (uncapped) and annotates the OLDEST period the capped loader dropped', async () => {
    const out = await runSaPayrollUnsubmittedDigest(memorySupabase(tables()).client, { today: TODAY })
    expect(out.owedCells).toBe(252)
    expect(h.countsSpy).toHaveBeenCalledTimes(1)
    const pairs = h.countsSpy.mock.calls[0][2] as unknown[]
    expect(pairs).toHaveLength(252)
    const sent = periodsSentTo('sa-00')
    expect(sent.find((p) => p.startDate === oldest.start_date)!.openDuties).toBe(1)
    expect(sent.filter((p) => (p.openDuties ?? 0) > 0)).toHaveLength(1)
    expect(periodsSentTo('sa-01').every((p) => (p.openDuties ?? 0) === 0)).toBe(true)
  })

  it('scan unavailable (null) -> the plain copy for every period, and the digest still goes out', async () => {
    h.countsSpy.mockResolvedValue(null)
    const out = await runSaPayrollUnsubmittedDigest(memorySupabase(tables()).client, { today: TODAY })
    expect(out.notifiedSaCount).toBe(21)
    for (const id of saIds) expect(periodsSentTo(id).some((p) => 'openDuties' in p)).toBe(false)
  })

  it('the scan throwing also degrades to the plain copy (advisory), not a failed digest', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.countsSpy.mockRejectedValue(new Error('scan bug'))
    const out = await runSaPayrollUnsubmittedDigest(memorySupabase(tables()).client, { today: TODAY })
    expect(out.errors).toBe(0)
    expect(out.notifiedSaCount).toBe(21)
    expect(periodsSentTo('sa-00').some((p) => 'openDuties' in p)).toBe(false)
  })
})
