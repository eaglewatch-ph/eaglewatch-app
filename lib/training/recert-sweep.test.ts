import { describe, it, expect, vi, beforeEach } from 'vitest'
import { classifyDueRefreshers, runTrainingRecertSweep, type RecertRow } from '@/lib/training/recert-sweep'
import { RECERT_DUE_SOON_TIER, RECERT_OVERDUE_TIER } from '@/lib/training/recert'


// Runner seams (fetch, settings, notifiers); the not-delivered tests below drive the real run*Sweep loop through these.
const h = vi.hoisted(() => ({
  supRes: { emailSent: false, inAppExpected: true, inAppWritten: true } as { emailSent: boolean; inAppExpected: boolean; inAppWritten: boolean },
  supCalls: [] as { restrictChannels?: string[] }[],
  fetched: [] as unknown[][],
  stamps: [] as { table: string; payload: unknown }[],
  guardRows: [] as unknown[],
  empError: null as null | { code: string },
  /** Array literal the stored row currently holds; null = it still equals whatever snapshot the run read. */
  storedLiteral: null as string | null,
  filters: [] as string[],
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = {}
      b.select = () => b
      b.eq = () => b
      b.maybeSingle = async () => (table === 'employees' && h.empError
        ? { data: null, error: h.empError }
        : { data: { full_name: 'Guard A', user_id: 'u-guard', linked_user_ids: [], email: null }, error: null })
      b.insert = async (row: unknown) => { h.guardRows.push(row); return { error: null } }
      b.update = (payload: unknown) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const q: any = {}
        q.eq = () => q
        q.filter = (_col: string, _op: string, v: string) => { q.lit = v; h.filters.push(v); return q }
        // A conditional write only lands while the stored array still equals the filter literal.
        q.select = async () => {
          const applied = q.lit === undefined || h.storedLiteral === null || q.lit === h.storedLiteral
          if (applied) h.stamps.push({ table, payload })
          return { data: applied ? [{ id: 'row' }] : [], error: null }
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        q.then = (res: any) => { h.stamps.push({ table, payload }); res({ error: null }) }
        return q
      }
      return b
    },
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => h.fetched.shift() ?? [] }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: async (input: { restrictChannels?: string[] }) => { h.supCalls.push(input); return h.supRes } }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: async () => ({ emailSent: false, inAppExpected: false }) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: async () => ({ ok: true }) }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ enabled: true, channels: ['in_app'] }) }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: async () => ({ mode: 'legacy' }) }))
vi.mock('@/lib/training/settings', () => ({
  getTrainingDashboardSettings: async () => ({ recertSweepMaxPerRun: 500, refresherDueSoonDays: 14 }),
}))
vi.mock('@/lib/training/cadence-context', () => ({
  hasCadenceOverrides: async () => false,
  loadCadenceContext: async () => ({ cadenceFor: () => ({ value: 6, unit: 'months' }) }),
}))

const base: RecertRow = {
  completionId: 'c1', employeeId: 'e1', moduleId: 'm1', moduleTitle: 'Fire Safety',
  detachmentId: 'd1', completedAt: '2026-01-01T00:00:00.000Z',
  intervalValue: 6, intervalUnit: 'months', notifiedTiers: [], retroEnforced: false,
}
const NOW = Date.parse('2026-07-10T00:00:00.000Z') // due was 2026-07-01 → overdue

describe('classifyDueRefreshers', () => {
  it('fires an overdue hit with the derived due date', () => {
    const hits = classifyDueRefreshers([base], NOW)
    expect(hits).toHaveLength(1)
    expect(hits[0].tier).toBe(RECERT_OVERDUE_TIER)
    expect(hits[0].dueAt).toBe('2026-07-01T00:00:00.000Z')
  })
  it('propagates retroEnforced onto the hit', () => {
    expect(classifyDueRefreshers([base], NOW)[0].retroEnforced).toBe(false)
    expect(classifyDueRefreshers([{ ...base, retroEnforced: true }], NOW)[0].retroEnforced).toBe(true)
  })
  it('skips rows with no detachment (cannot route a supervisor)', () => {
    expect(classifyDueRefreshers([{ ...base, detachmentId: null }], NOW)).toHaveLength(0)
  })
  it('does not re-fire an already-notified tier', () => {
    expect(classifyDueRefreshers([{ ...base, notifiedTiers: [RECERT_OVERDUE_TIER] }], NOW)).toHaveLength(0)
  })
  it('fires a due_soon hit inside the 14-day window', () => {
    const soon = Date.parse('2026-06-25T00:00:00.000Z') // 6 days before due
    const hits = classifyDueRefreshers([base], soon)
    expect(hits[0].tier).toBe(RECERT_DUE_SOON_TIER)
  })
  it('is silent when up to date', () => {
    const early = Date.parse('2026-03-01T00:00:00.000Z')
    expect(classifyDueRefreshers([base], early)).toHaveLength(0)
  })
  it('a wider dueSoonDays window fires due_soon earlier', () => {
    const twentyBefore = Date.parse('2026-06-11T00:00:00.000Z') // 20 days before the 07-01 due
    expect(classifyDueRefreshers([base], twentyBefore)).toHaveLength(0)         // default 14 → not yet
    const hits = classifyDueRefreshers([base], twentyBefore, 30)               // widened to 30 → due_soon
    expect(hits).toHaveLength(1)
    expect(hits[0].tier).toBe(RECERT_DUE_SOON_TIER)
  })
})

// R1-F1: notifySupervisors RESOLVES (does not throw) with inAppExpected && !inAppWritten when the supervisor lookup fails; stamping then would lose the notice.
const recertRow = {
  id: 'c1', employee_id: 'e1', module_id: 'm1', curriculum_id: 'cur1', completed_at: '2026-01-01T00:00:00.000Z', refresher_notified_tiers: [] as number[],
  training_modules: { title: 'Fire Safety', refresher_interval_value: 6, refresher_interval_unit: 'months', training_curricula: { retro_enforced: false } },
  employees: { detachment_id: 'd1' },
}
describe('runTrainingRecertSweep: supervisor notice not delivered', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.stamps = []
    h.supCalls = []
    h.guardRows = []
    h.empError = null
    h.storedLiteral = null
    h.filters = []
    h.fetched = [[recertRow]]
  })
  it('delivered: the tier is stamped (control)', async () => {
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    expect(await runTrainingRecertSweep(new Date(NOW))).toMatchObject({ fired: 1, errors: 0 })
    expect(h.stamps).toEqual([{ table: 'training_module_completions', payload: { refresher_notified_tiers: [RECERT_OVERDUE_TIER] } }])
  })
  // #2520: a supervisor read that keeps failing used to throw before the guard's refresher nudge, so the guard never heard.
  it('not delivered: the tier is NOT stamped (the next run retries) but the guard notice still went out, recorded by the others marker', async () => {
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingRecertSweep(new Date(NOW))).toMatchObject({ fired: 0, errors: 1, guardNotified: 1 })
    expect(h.guardRows).toHaveLength(1)
    expect(h.stamps).toEqual([{ table: 'training_module_completions', payload: { refresher_notified_tiers: [-10002] } }])
  })
  it('next run with the others marker: the supervisor leg retries alone, the guard is NOT nudged again, and nothing new is written', async () => {
    h.fetched[0] = [{ ...recertRow, refresher_notified_tiers: [-10002] }]
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingRecertSweep(new Date(NOW))).toMatchObject({ fired: 0, errors: 1, guardNotified: 0 })
    expect(h.supCalls).toHaveLength(1)
    expect(h.guardRows).toEqual([])
    expect(h.stamps).toEqual([])
  })
  it('delivered on the retry: the tier is stamped and both pending markers are gone, still without nudging the guard again', async () => {
    h.fetched[0] = [{ ...recertRow, refresher_notified_tiers: [-RECERT_OVERDUE_TIER, -10002] }]
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    expect(await runTrainingRecertSweep(new Date(NOW))).toMatchObject({ fired: 1, errors: 0, guardNotified: 0 })
    expect(h.stamps).toEqual([{ table: 'training_module_completions', payload: { refresher_notified_tiers: [RECERT_OVERDUE_TIER] } }])
  })
  // A failed employee read looks like "a guard with no login or email"; with the supervisor leg also failing, the others marker would be written and the
  // guard (whose contact is readable next run) would never be nudged.
  it('employee read error + supervisor not delivered: the hit fails with nothing sent, no marker and no stamp', async () => {
    h.empError = { code: 'XX000' }
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingRecertSweep(new Date(NOW))).toMatchObject({ fired: 0, errors: 1 })
    expect(h.supCalls).toEqual([])
    expect(h.guardRows).toEqual([])
    expect(h.stamps).toEqual([])
  })
  // An overlapping run stamped the tier after this run read its snapshot; the failed run's late marker write (built from the OLD snapshot) must not erase it.
  it('the marker write is conditional on the snapshot: a row another run already stamped is left untouched', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    h.storedLiteral = '{2}'
    h.supRes = { emailSent: true, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingRecertSweep(new Date(NOW))).toMatchObject({ fired: 0, errors: 1 })
    expect(h.filters).toEqual(['{}'])
    expect(h.stamps).toEqual([])
  })
  it('asks notifySupervisors for a strict lookup so a registry mixed audience cannot shrink and be stamped (#2521)', async () => {
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    await runTrainingRecertSweep(new Date(NOW))
    expect(h.supCalls[0]).toMatchObject({ strictLookup: true })
  })
  // #2522: notifySupervisors still emails after a failed inbox insert. Stamping the tier would drop the inbox copy for a supervisor with email off;
  // not stamping at all would re-email every run. So the row records "emailed, inbox missing" as -tier and stays due.
  it('inbox insert failed but the email was accepted: the tier is NOT stamped, -tier marks the email as sent, and the hit is an error', async () => {
    h.supRes = { emailSent: true, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingRecertSweep(new Date(NOW))).toMatchObject({ fired: 0, errors: 1 })
    expect(h.stamps).toEqual([{ table: 'training_module_completions', payload: { refresher_notified_tiers: [-RECERT_OVERDUE_TIER, -10002] } }])
  })
  it('a row already marked -tier retries the inbox copy only, then stamps the tier and drops the marker', async () => {
    h.fetched[0] = [{ ...recertRow, refresher_notified_tiers: [-RECERT_OVERDUE_TIER] }]
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    expect(await runTrainingRecertSweep(new Date(NOW))).toMatchObject({ fired: 1, errors: 0 })
    expect(h.supCalls.map((c) => c.restrictChannels)).toEqual([['in_app']])
    expect(h.stamps).toEqual([{ table: 'training_module_completions', payload: { refresher_notified_tiers: [RECERT_OVERDUE_TIER] } }])
  })
  it('a row already marked -tier and others-notified whose inbox insert fails again writes nothing (no stale marker overwrite) and does not re-email', async () => {
    h.fetched[0] = [{ ...recertRow, refresher_notified_tiers: [-RECERT_OVERDUE_TIER, -10002] }]
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: false }
    expect(await runTrainingRecertSweep(new Date(NOW))).toMatchObject({ fired: 0, errors: 1 })
    expect(h.supCalls.map((c) => c.restrictChannels)).toEqual([['in_app']])
    expect(h.stamps).toEqual([])
  })
  it('first attempt sends both channels (no restriction)', async () => {
    h.supRes = { emailSent: false, inAppExpected: true, inAppWritten: true }
    await runTrainingRecertSweep(new Date(NOW))
    expect(h.supCalls.map((c) => c.restrictChannels)).toEqual([undefined])
  })
})
