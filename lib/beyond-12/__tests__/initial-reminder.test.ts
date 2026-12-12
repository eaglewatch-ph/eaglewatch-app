import { beforeEach, describe, expect, it, vi } from 'vitest'

// The hourly "still Initial after 24 hours" reminder: what it does with the claim, the two notice legs, a failed delivery and the gates that
// stop it from claiming at all (plan 2026-11-17-beyond-12-audit-reminder, sections 2.4 and 5).
const m = vi.hoisted(() => ({
  killSwitch: vi.fn(),
  enabled: vi.fn(),
  notifyBeyond12: vi.fn(),
  notifySupervisors: vi.fn(),
  existing: { current: [] as unknown[] },
  profiles: { current: { data: [] as unknown[], error: null as unknown } },
}))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/dispatch', () => ({ killSwitchActive: m.killSwitch }))
vi.mock('@/lib/notifications/registry', () => ({ isNotificationEnabledStrict: m.enabled }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: m.notifySupervisors }))
vi.mock('../notify', () => ({ notifyBeyond12: m.notifyBeyond12 }))

import { FILER_BODY, FILER_TITLE, runBeyond12InitialReminder } from '../initial-reminder'

const R1 = '44444444-4444-4444-8444-444444444441'
const R2 = '44444444-4444-4444-8444-444444444442'
const DET = '11111111-1111-4111-8111-111111111111'
const F1 = '77777777-7777-4777-8777-777777777771'
const F2 = '77777777-7777-4777-8777-777777777772'
const row = (over: Record<string, unknown> = {}) => ({ report_id: R1, filer_id: F1, det_id: DET, kind: 'beyond_12_hours', filed_at: '2026-11-16T00:00:00Z', ...over })

function thenable(result: () => unknown) {
  const q: Record<string, unknown> = {}
  for (const k of ['select', 'in', 'eq', 'limit']) q[k] = () => q
  q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej)
  return q
}
function makeSb(claim: { data: unknown; error: unknown }, release: { data?: unknown; error?: unknown } = { data: 1, error: null }) {
  const rpc = vi.fn(async (name: string) => (name === 'beyond12_claim_overdue_initials' ? claim : release))
  const from = vi.fn((table: string) => thenable(() => (table === 'profiles' ? m.profiles.current : { data: m.existing.current, error: null })))
  return { rpc, from }
}
const sent = { inAppExpected: true, inAppRowId: 'n1', emailSent: false }
const filerWritten = { emailSent: false, inAppExpected: true, inAppWritten: true }
const profileOf = (id: string, roles: string[], status = 'active') => ({ id, roles, status })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  m.killSwitch.mockReturnValue(false)
  m.enabled.mockResolvedValue(true)
  m.notifyBeyond12.mockResolvedValue(sent)
  m.notifySupervisors.mockResolvedValue(filerWritten)
  m.existing.current = []
  m.profiles.current = { data: [profileOf(F1, ['supervisor']), profileOf(F2, ['sa'])], error: null }
})

describe('gates: never claim while delivery is off', () => {
  it('the supervisor kill switch skips the run without calling the claim', async () => {
    m.killSwitch.mockReturnValue(true)
    const sb = makeSb({ data: [row()], error: null })
    const out = await runBeyond12InitialReminder(sb)
    expect(out).toMatchObject({ skipped: true })
    expect(sb.rpc).not.toHaveBeenCalled()
  })
  it('both kinds switched off skips the run without calling the claim', async () => {
    m.enabled.mockResolvedValue(false)
    const sb = makeSb({ data: [row()], error: null })
    expect(await runBeyond12InitialReminder(sb)).toMatchObject({ skipped: true })
    expect(sb.rpc).not.toHaveBeenCalled()
  })
  it('one kind muted on purpose still claims and sends only the enabled leg', async () => {
    m.enabled.mockImplementation(async (source: string) => source === 'admin') // the filer kind is muted
    const sb = makeSb({ data: [row()], error: null })
    const out = await runBeyond12InitialReminder(sb)
    expect(sb.rpc).toHaveBeenCalledWith('beyond12_claim_overdue_initials', { p_limit: 25 })
    expect(m.notifyBeyond12).toHaveBeenCalledTimes(1)
    expect(m.notifySupervisors).not.toHaveBeenCalled()
    expect(out).toMatchObject({ claimed: 1, department_notified: 1, filer_notified: 0, released: 0 })
    m.enabled.mockImplementation(async (source: string) => source === 'supervisor') // the department kind is muted
    await runBeyond12InitialReminder(makeSb({ data: [row()], error: null }))
    expect(m.notifyBeyond12).toHaveBeenCalledTimes(1) // not called again
    expect(m.notifySupervisors).toHaveBeenCalledTimes(1)
  })
})

describe('the claim', () => {
  it('an empty claim is a successful run with counts 0', async () => {
    const out = await runBeyond12InitialReminder(makeSb({ data: [], error: null }))
    expect(out).toEqual({ claimed: 0, department_notified: 0, filer_notified: 0, filer_skipped: 0, released: 0 })
    expect(m.notifyBeyond12).not.toHaveBeenCalled()
  })
  it('an RPC error THROWS a fixed message (a failed run), never the database text', async () => {
    const sb = makeSb({ data: null, error: { code: '42501', message: 'permission denied for secret thing' } })
    await expect(runBeyond12InitialReminder(sb)).rejects.toThrow('Beyond 12 reminder claim failed')
  })
  it('sends both notices with the right detachment id and filer id', async () => {
    const sb = makeSb({ data: [row(), row({ report_id: R2, filer_id: F2, kind: 'unmanned_post' })], error: null })
    const out = await runBeyond12InitialReminder(sb)
    expect(m.notifyBeyond12).toHaveBeenCalledWith({ type: 'beyond_12_initial_overdue', reportId: R1, detachmentId: DET, reportType: 'beyond_12_hours', stage: 'initial', onlyIfNone: true })
    expect(m.notifyBeyond12).toHaveBeenCalledWith(expect.objectContaining({ reportId: R2, reportType: 'unmanned_post' }))
    expect(m.notifySupervisors).toHaveBeenCalledWith(expect.objectContaining({
      type: 'beyond_12_initial_overdue_filer', detachmentId: DET, filerUserId: F1, registryOnly: true, title: FILER_TITLE, body: FILER_BODY,
      payload: { report_id: R1, report_type: 'beyond_12_hours', stage: 'initial' },
    }))
    expect(m.notifySupervisors).toHaveBeenCalledWith(expect.objectContaining({ filerUserId: F2 }))
    // R1-B5: the hourly replay and a queued copy must share one provider key per report, or the filer is emailed twice.
    expect(m.notifySupervisors).toHaveBeenCalledWith(expect.objectContaining({ filerUserId: F1, idempotencyBase: `beyond_12_initial_overdue_filer:${R1}` }))
    expect(out).toMatchObject({ claimed: 2, department_notified: 2, filer_notified: 2, released: 0 })
    expect(out.degraded).toBeUndefined()
    expect(sb.rpc).not.toHaveBeenCalledWith('beyond12_release_initial_reminder', expect.anything())
  })
})

describe('a failed delivery is released and retried, never thrown', () => {
  it('a department notice that threw (null) releases the report and degrades the run', async () => {
    m.notifyBeyond12.mockResolvedValue(null)
    const sb = makeSb({ data: [row()], error: null })
    const out = await runBeyond12InitialReminder(sb)
    expect(sb.rpc).toHaveBeenCalledWith('beyond12_release_initial_reminder', { p_ids: [R1] })
    expect(out).toMatchObject({ claimed: 1, released: 1, degraded: true })
    expect(String(out.degraded_detail)).toContain('1 Beyond 12 reminder(s)')
  })
  it('a department row that was expected but not written releases; a muted kind does not', async () => {
    m.notifyBeyond12.mockResolvedValueOnce({ inAppExpected: true, inAppRowId: null, emailSent: false })
    const sb = makeSb({ data: [row()], error: null })
    expect(await runBeyond12InitialReminder(sb)).toMatchObject({ released: 1, degraded: true })
    m.notifyBeyond12.mockResolvedValueOnce({ inAppExpected: false, inAppRowId: null, skipped: 'disabled', emailSent: false })
    const sb2 = makeSb({ data: [row()], error: null })
    const out2 = await runBeyond12InitialReminder(sb2)
    expect(out2.degraded).toBeUndefined()
    expect(sb2.rpc).not.toHaveBeenCalledWith('beyond12_release_initial_reminder', expect.anything())
  })
  it('a filer insert that failed, or a filer leg that threw, releases the report', async () => {
    m.notifySupervisors.mockResolvedValueOnce({ emailSent: false, inAppExpected: true, inAppWritten: false })
    const sb = makeSb({ data: [row()], error: null })
    expect(await runBeyond12InitialReminder(sb)).toMatchObject({ released: 1, degraded: true })
    m.notifySupervisors.mockRejectedValueOnce(new Error('fan-out down'))
    const out = await runBeyond12InitialReminder(makeSb({ data: [row()], error: null }))
    expect(out).toMatchObject({ released: 1, degraded: true })
  })
  it('a failed filer lookup retries the filer leg next hour (release) without notifying anyone', async () => {
    m.profiles.current = { data: null as never, error: { code: 'XX000' } }
    const sb = makeSb({ data: [row()], error: null })
    expect(await runBeyond12InitialReminder(sb)).toMatchObject({ released: 1, degraded: true, filer_notified: 0 })
    expect(m.notifySupervisors).not.toHaveBeenCalled()
  })
})

describe('the filer leg is strict', () => {
  it('registryOnly is always set, and a not-delivered answer (no recipient / kill switch mid-run) is a logged skip, not a retry', async () => {
    m.notifySupervisors.mockResolvedValue({ emailSent: false, inAppExpected: false, inAppWritten: false })
    const sb = makeSb({ data: [row()], error: null })
    const out = await runBeyond12InitialReminder(sb)
    expect(m.notifySupervisors).toHaveBeenCalledWith(expect.objectContaining({ registryOnly: true }))
    expect(out).toMatchObject({ filer_notified: 0, filer_skipped: 1, released: 0 })
    expect(out.degraded).toBeUndefined()
  })
  it('an inactive filer is skipped and nobody else is notified', async () => {
    m.profiles.current = { data: [profileOf(F1, ['supervisor'], 'inactive')], error: null }
    const out = await runBeyond12InitialReminder(makeSb({ data: [row()], error: null }))
    expect(m.notifySupervisors).not.toHaveBeenCalled()
    expect(out).toMatchObject({ department_notified: 1, filer_skipped: 1, released: 0 })
  })
  it('an admin who filed the report (no supervisor or SA role) gets no filer notice', async () => {
    m.profiles.current = { data: [profileOf(F1, ['admin'])], error: null }
    const out = await runBeyond12InitialReminder(makeSb({ data: [row()], error: null }))
    expect(m.notifySupervisors).not.toHaveBeenCalled()
    expect(out).toMatchObject({ department_notified: 1, filer_skipped: 1 })
  })
  it('a report with no detachment skips the filer leg but still tells the departments', async () => {
    const out = await runBeyond12InitialReminder(makeSb({ data: [row({ det_id: null })], error: null }))
    expect(m.notifySupervisors).not.toHaveBeenCalled()
    expect(m.notifyBeyond12).toHaveBeenCalledWith(expect.objectContaining({ detachmentId: null }))
    expect(out).toMatchObject({ department_notified: 1, filer_skipped: 1, released: 0 })
  })
  it('a filer who already has the notice (a retry after the department leg failed) is not sent a second copy', async () => {
    m.existing.current = [{ id: 'sn1' }]
    const out = await runBeyond12InitialReminder(makeSb({ data: [row()], error: null }))
    expect(m.notifySupervisors).not.toHaveBeenCalled()
    expect(out).toMatchObject({ filer_notified: 1, released: 0 })
  })
})
