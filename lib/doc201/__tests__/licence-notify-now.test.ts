import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ sweep: vi.fn(), outcome: [] as any[], outcomeError: null as any }))
vi.mock('server-only', () => ({}))
vi.mock('../licence-notice-sweep', () => ({ runLicenceNoticeSweep: h.sweep }))

import { runLicenceNotifyNow, MAX_NOTIFY_NOW } from '../licence-notify-now'

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ACTOR = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const rpc = vi.fn(async (_fn: string, _a: unknown) => ({ data: h.outcome, error: h.outcomeError }))
const sb = { rpc }
const sweepResult = (results: Array<{ employeeId: string; status: string }>) => ({ results })

beforeEach(() => { vi.clearAllMocks(); h.outcome = []; h.outcomeError = null })

describe('runLicenceNotifyNow', () => {
  it('runs the sweep in manual mode with a fresh manual:<uuid> key, then reads that batch outcome', async () => {
    h.sweep.mockResolvedValue(sweepResult([]))
    const { batchKey } = await runLicenceNotifyNow(sb, { actorUserId: ACTOR, employeeIds: [A], today: '2026-11-14' })
    expect(batchKey).toMatch(/^manual:[0-9a-f-]{36}$/)
    expect(h.sweep).toHaveBeenCalledWith(sb, { today: '2026-11-14', actorUserId: ACTOR, employeeIds: [A], batchKey })
    expect(rpc).toHaveBeenCalledWith('doc201_licence_notice_batch_outcome', { p_batch_key: batchKey })
    expect(MAX_NOTIFY_NOW).toBe(50)
  })

  it('the database outcome wins; the enqueue verdict fills the guards with no member row; nobody is left out', async () => {
    h.sweep.mockResolvedValue(sweepResult([{ employeeId: A, status: 'queued' }, { employeeId: B, status: 'recently_sent' }, { employeeId: C, status: 'queued' }]))
    h.outcome = [{ employee_id: A, status: 'sent', guard_delivered: true, oversight_delivered: true }]
    const { results } = await runLicenceNotifyNow(sb, { actorUserId: ACTOR, employeeIds: [A, B, C], today: '2026-11-14' })
    expect(results).toEqual([
      { employeeId: A, status: 'sent', guardDelivered: true, oversightDelivered: true },
      { employeeId: B, status: 'recently_sent' },
      { employeeId: C, status: 'not_sent' },
    ])
  })

  it('an email-only registry: sent only when the email went out (oversight reached), never "sent" with zero delivered', async () => {
    h.sweep.mockResolvedValue(sweepResult([{ employeeId: A, status: 'queued' }, { employeeId: B, status: 'queued' }]))
    h.outcome = [
      { employee_id: A, status: 'sent', guard_delivered: false, oversight_delivered: true },
      { employee_id: B, status: 'sent', guard_delivered: false, oversight_delivered: false },
    ]
    const { results } = await runLicenceNotifyNow(sb, { actorUserId: ACTOR, employeeIds: [A, B], today: '2026-11-14' })
    expect(results).toEqual([
      { employeeId: A, status: 'sent', guardDelivered: false, oversightDelivered: true },
      { employeeId: B, status: 'not_sent' },
    ])
  })

  it('queued / failed / not_eligible / not_sent come straight from the outcome', async () => {
    h.sweep.mockResolvedValue(sweepResult([{ employeeId: A, status: 'queued' }, { employeeId: B, status: 'queued' }, { employeeId: C, status: 'queued' }]))
    h.outcome = [
      { employee_id: A, status: 'queued', guard_delivered: false, oversight_delivered: false },
      { employee_id: B, status: 'failed', guard_delivered: false, oversight_delivered: false },
      { employee_id: C, status: 'not_eligible', guard_delivered: false, oversight_delivered: false },
    ]
    const { results } = await runLicenceNotifyNow(sb, { actorUserId: ACTOR, employeeIds: [A, B, C], today: '2026-11-14' })
    expect(results.map((r) => r.status)).toEqual(['queued', 'failed', 'not_eligible'])
  })

  it('an RPC error on the outcome throws; a sweep error (busy, etc.) propagates', async () => {
    h.sweep.mockResolvedValue(sweepResult([]))
    h.outcomeError = { code: 'x' }
    await expect(runLicenceNotifyNow(sb, { actorUserId: ACTOR, employeeIds: [A], today: '2026-11-14' })).rejects.toThrow()
    h.sweep.mockRejectedValue(new Error('boom'))
    await expect(runLicenceNotifyNow(sb, { actorUserId: ACTOR, employeeIds: [A], today: '2026-11-14' })).rejects.toThrow('boom')
  })
})
