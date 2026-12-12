// runSaPayrollUnsubmittedDigest reads the roster, the period list and the first-sound-off dates through the STRICT twins and
// THROWS on a failed read (like its existing `payroll_periods fetch failed` throw), so withCronHealth records the run `failed`.
// A degraded read used to look like a quiet skip (empty roster / no elapsed period) or, for the first-sound-off anchor, like
// "no pre-data exemption" — SAs were reminded about periods that predate their data. Real readers against the in-memory double.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { memorySupabase, FIRST_SOUNDOFF_FAILS, type InjectedFailure } from './helpers/memory-supabase'
import { twinRows, TODAY } from './helpers/sa-windows'

const h = vi.hoisted(() => ({ send: vi.fn() }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true, channels: ['in_app'] }) }))
vi.mock('@/lib/sa-payroll/unsubmitted-nudge', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/unsubmitted-nudge')>()),
  loadTodaysNudgeKeys: async () => new Set<string>(),
  sendUnsubmittedNudge: (...a: unknown[]) => h.send(...a),
}))
vi.mock('@/lib/sa-payroll/open-duty-counts', () => ({ openDutyCountsForPairs: async () => new Map() }))

import { runSaPayrollUnsubmittedDigest } from '@/lib/sa-payroll/unsubmitted-digest'

const sa = { id: 'sa-1', full_name: 'Ana Cruz' }
const tables = () => ({
  detachment_supervisors: [{ position: 'Security Assistant', employees: { ...sa, user_id: null, employee_type: 'sa', status: 'on_duty' } }],
  payroll_periods: twinRows(6),
  v_sa_payroll_dmc_rows: [],
  employees: [{ id: sa.id, email: null, user_id: 'u-1', linked_user_ids: [] }],
  // filed before every window, so no cell is pre-data
  sa_soundoffs: [{ id: 'a', sa_id: sa.id, submitted_at: '2025-06-01T00:00:00Z', type: 'start', status: 'on_duty', shift: 'DS', deleted_at: null }],
})
const run = (fail: InjectedFailure[] = []) =>
  runSaPayrollUnsubmittedDigest(memorySupabase(tables(), { fail }).client, { today: TODAY })

beforeEach(() => {
  h.send.mockReset(); h.send.mockResolvedValue({ skipped: null, notified: 1, emailed: 0 })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('runSaPayrollUnsubmittedDigest — a failed input read throws and sends nothing', () => {
  it('success path unchanged: the SA is reminded about every elapsed period', async () => {
    const out = await run()
    expect(out).toMatchObject({ fired: true, saCount: 1, notifiedSaCount: 1, errors: 0, skippedReason: null })
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it('roster read fails -> throws (not the empty_roster skip)', async () => {
    await expect(run([{ table: 'detachment_supervisors' }])).rejects.toThrow('SA roster read failed')
    expect(h.send).not.toHaveBeenCalled()
  })

  it('period-list read fails -> throws (not the no_elapsed_period skip)', async () => {
    // the id-filtered deadline read (an `in` filter) is a different read with its own throw; target the list read only
    await expect(run([{ table: 'payroll_periods', when: (f) => !f.filters.some(([op]) => op === 'in') }])).rejects.toThrow('SA periods read failed')
    expect(h.send).not.toHaveBeenCalled()
  })

  it('first-sound-off read fails -> throws (not "no pre-data exemption"), no reminder sent', async () => {
    await expect(run([FIRST_SOUNDOFF_FAILS])).rejects.toThrow('SA first sound-off read failed')
    expect(h.send).not.toHaveBeenCalled()
  })

  it('a successful read of an empty roster is still the quiet empty_roster skip', async () => {
    const out = await runSaPayrollUnsubmittedDigest(memorySupabase({ ...tables(), detachment_supervisors: [] }).client, { today: TODAY })
    expect(out).toMatchObject({ fired: false, skippedReason: 'empty_roster' })
  })
})
