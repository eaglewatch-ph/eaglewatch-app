// notifySupervisors({ registryOnly: true }) is the strict one-person route (the Beyond 12 "still Initial" reminder to the filer): it delivers only
// when the registry resolved a recipient. A kill switch / an empty audience (both come back from resolveDispatch as 'legacy') must NOT fall
// through to the detachment-supervisor fan-out or the "[no supervisors]" admin stand-in. Default (flag off) behaviour is unchanged.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  dispatch: { mode: 'registry', recipientIds: ['filer-1'], channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null } as Record<string, unknown>,
  inserts: [] as Array<{ table: string; rows: unknown }>,
  insertError: null as unknown,
  supervisorReads: [] as string[],
}))

function builder(table: string) {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'is', 'lte', 'gte', 'order', 'limit']) b[m] = () => b
  b.insert = async (rows: unknown) => { state.inserts.push({ table, rows }); return { error: state.insertError } }
  b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res)
  return b
}

vi.mock('server-only', () => ({}))
// The legacy supervisor / coverage lookup runs on the service-role client (crons have no session, #2266): record those reads.
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (t: string) => {
      if (t === 'detachment_supervisors' || t === 'dar_supervisor_coverage') state.supervisorReads.push(t)
      return builder(t)
    },
  }),
}))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { admin_notification: { create: 'admin_notification.create' } } }))
vi.mock('@/lib/notifications/dispatch', () => ({ resolveDispatch: vi.fn(async () => state.dispatch) }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ mandatory: false, channels: ['in_app'], enabled: true }) }))
vi.mock('@/lib/notifications/email', () => ({ sendEmail: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/notifications/kind-opt-out', () => ({ readOptedOutUserIds: async () => ({ known: true, ids: new Set<string>() }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-17' }))

import { notifySupervisors, type SupervisorNotifyInput } from '@/lib/notifications/supervisor-notify'

const INPUT: SupervisorNotifyInput = {
  type: 'beyond_12_initial_overdue_filer', priority: 'medium', detachmentId: 'det-1', title: 'Your Beyond 12 report is still Initial', body: 'x',
  payload: { report_id: 'r1' }, filerUserId: 'filer-1', allFailed: 'queue',
}

beforeEach(() => {
  state.dispatch = { mode: 'registry', recipientIds: ['filer-1'], channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null }
  state.inserts = []
  state.insertError = null
  state.supervisorReads = []
})

describe('notifySupervisors registryOnly', () => {
  it('registry mode: writes the filer row and reports it written', async () => {
    const res = await notifySupervisors({ ...INPUT, registryOnly: true })
    expect(res).toEqual({ emailSent: false, inAppExpected: true, inAppWritten: true })
    expect(state.inserts).toHaveLength(1)
    expect(state.inserts[0].table).toBe('supervisor_notifications')
    expect(state.inserts[0].rows).toMatchObject([{ recipient_user_id: 'filer-1', kind: 'beyond_12_initial_overdue_filer', detachment_id: 'det-1' }])
  })

  it('registry mode, insert fails: expected but not written (the caller can retry)', async () => {
    state.insertError = { code: 'XX000' }
    const res = await notifySupervisors({ ...INPUT, registryOnly: true })
    expect(res).toEqual({ emailSent: false, inAppExpected: true, inAppWritten: false })
  })

  it('legacy routing (kill switch, or an audience that resolved to nobody): not delivered, nobody else notified', async () => {
    state.dispatch = { mode: 'legacy', channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null }
    const res = await notifySupervisors({ ...INPUT, registryOnly: true })
    expect(res).toEqual({ emailSent: false, inAppExpected: false, inAppWritten: false })
    expect(state.inserts).toEqual([])          // no detachment-supervisor rows, no "[no supervisors]" admin stand-in
    expect(state.supervisorReads).toEqual([])     // the legacy supervisor / coverage lookup never ran
  })

  it('a muted kind (skip) is not delivered either', async () => {
    state.dispatch = { mode: 'skip' }
    expect(await notifySupervisors({ ...INPUT, registryOnly: true })).toEqual({ emailSent: false, inAppExpected: false, inAppWritten: false })
    expect(state.inserts).toEqual([])
  })

  it('flag off (every other caller): legacy routing still falls back to the stand-in admin row', async () => {
    state.dispatch = { mode: 'legacy', channels: ['in_app'], emailThrottleSeconds: null, emailFanoutCap: null }
    const res = await notifySupervisors(INPUT)
    expect(res).toEqual({ emailSent: false, inAppExpected: true, inAppWritten: true })
    expect(state.inserts).toHaveLength(1)
    expect(state.inserts[0].table).toBe('admin_notifications')
    expect(state.supervisorReads.length).toBeGreaterThan(0)
  })
})
