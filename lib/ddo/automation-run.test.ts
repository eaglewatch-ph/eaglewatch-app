import { describe, it, expect, vi, beforeEach } from 'vitest'

// The REAL run cadence (createDigestRunCadence + its release rule) runs over a stubbed registry/claim; only the I/O edges are mocked.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/ddo/dashboard-data', () => ({
  loadDdoDashboard: async () => ({ rows: [{ detachmentId: 'd1', name: 'Alpha', status: 'missing', hasCurrentDdo: false }] }),
}))
vi.mock('@/lib/ddo/settings', () => ({
  getDdoDueDay: async () => 5, getDdoReminderDay: async () => 15, getDdoAutogenMax: async () => 10,
  getDdoAutogenSettings: async () => ({ enabled: false, day: 1 }),
  isDdoEmailPaused: async () => false, getDdoAutoEmailMaster: async () => false, getDdoEmailMax: async () => 10,
}))
const fire = { digest: true, reminder: false }
vi.mock('@/lib/ddo/automation', () => ({
  shouldRunAutogen: () => false, shouldStampAutogenDone: () => false,
  shouldFireDigest: () => fire.digest, shouldFireReminder: () => fire.reminder,
}))
vi.mock('@/lib/ddo/cadence', () => ({ selectCadenceTargets: () => [] }))
vi.mock('@/lib/ddo/email-send', () => ({ loadDdosToEmail: vi.fn(), emailDdos: vi.fn() }))
vi.mock('@/lib/ddo/email', () => ({ summarizeDdoEmailResults: vi.fn() }))
vi.mock('@/lib/ddo/bulk-run', () => ({ runDdoBulkGeneration: vi.fn() }))
vi.mock('@/lib/ddo/overdue-digest', () => ({ buildOverdueDigestMessage: () => ({ title: 't', body: 'b' }) }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: async () => ({ email_digest_cadence: 'daily' }) }))
const claim = vi.fn()
const release = vi.fn()
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: (...a: unknown[]) => claim(...a), releaseEmailThrottle: (...a: unknown[]) => release(...a) }))

import { runDdoAutomation } from './automation-run'

const SLOT = 'cadence:admin:ddo.overdue_digest'
const upsert = vi.fn()
let upsertError: { code?: string; message?: string } | null = null
const sb = {
  from: () => {
    const q: Record<string, unknown> = {
      maybeSingle: async () => ({ data: { enabled: true } }),
      then: (res: (v: unknown) => unknown) => res({ data: [], error: null }),
      upsert: async (...a: unknown[]) => { upsert(...a); return { error: upsertError } },
    }
    for (const m of ['select', 'in', 'eq']) q[m] = () => q
    return q
  },
}
const run = (dryRun = false) => runDdoAutomation(sb as never, { today: '2026-10-05', dryRun })

beforeEach(() => {
  vi.clearAllMocks()
  upsertError = null
  fire.digest = true
  fire.reminder = false
  claim.mockResolvedValue(true)
  release.mockResolvedValue(undefined)
  notifyAdmins.mockResolvedValue({ emailSent: true })
})

describe('runDdoAutomation: the email cadence slot (#1996) and provider keys (#1995)', () => {
  it('the digest emailed: the one granted slot is kept', async () => {
    expect(await run()).toMatchObject({ digest: { fired: true } })
    expect(claim).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()
  })
  it('the digest emailed nobody: the slot is given back after the sends and the run still succeeds', async () => {
    notifyAdmins.mockResolvedValue({ emailSent: false })
    expect(await run()).toMatchObject({ digest: { fired: true } })
    expect(release).toHaveBeenCalledWith(SLOT)
  })
  it('digest and reminder in one run share ONE claim, kept when either emailed', async () => {
    fire.reminder = true
    notifyAdmins.mockResolvedValueOnce({ emailSent: false }).mockResolvedValueOnce({ emailSent: true })
    await run()
    expect(claim).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()
  })
  it('digest and reminder both emailed nobody: the shared slot is released once', async () => {
    fire.reminder = true
    notifyAdmins.mockResolvedValue({ emailSent: false })
    await run()
    expect(release).toHaveBeenCalledTimes(1)
    expect(release).toHaveBeenCalledWith(SLOT)
  })
  it('a send that threw keeps the slot (an email may already have left)', async () => {
    notifyAdmins.mockRejectedValue(new Error('boom'))
    await expect(run()).rejects.toThrow('boom')
    expect(release).not.toHaveBeenCalled()
  })
  it('a dry run claims and sends nothing', async () => {
    await run(true)
    expect(claim).not.toHaveBeenCalled()
    expect(notifyAdmins).not.toHaveBeenCalled()
  })
  it('passes provider key bases that differ between the initial digest and the reminder', async () => {
    fire.reminder = true
    await run()
    const bases = notifyAdmins.mock.calls.map((c) => (c[0] as { idempotencyBase: string }).idempotencyBase)
    expect(bases).toHaveLength(2)
    expect(new Set(bases).size).toBe(2)
    expect(bases.every((b) => b.startsWith('ddo.overdue_digest:2026-10-05:'))).toBe(true)
  })
})

describe('runDdoAutomation: delivery before the dedupe date (#2208)', () => {
  const keys = () => upsert.mock.calls.map((c) => (c[0] as { key: string }).key)

  it('digest in-app row not written: throws, the fired date is NOT written, and the unemailed slot is still given back', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: false })
    await expect(run()).rejects.toThrow('ddo_overdue_digest: in-app notification was not written')
    expect(keys()).not.toContain('ddo.overdue_digest.last_fired_date')
    expect(release).toHaveBeenCalledWith(SLOT)
  })
  it('reminder in-app row not written: throws and the reminder date is NOT written', async () => {
    fire.digest = false
    fire.reminder = true
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: false })
    await expect(run()).rejects.toThrow('ddo_overdue_digest: in-app notification was not written')
    expect(keys()).not.toContain('ddo.overdue_digest.last_reminder_date')
  })
  it('in-app not expected (channel restricted away): the dates still advance', async () => {
    fire.reminder = true
    notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
    await run()
    expect(keys()).toEqual(expect.arrayContaining(['ddo.overdue_digest.last_fired_date', 'ddo.overdue_digest.last_reminder_date']))
  })
  it('a dedupe-date upsert error throws with the code only', async () => {
    upsertError = { code: '23505', message: 'secret detail' }
    const err = await run().catch((e) => e as Error)
    expect((err as Error).message).toBe('app_settings cursor upsert failed (code 23505)')
  })
  it('happy path writes the fired date', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
    await run()
    expect(upsert).toHaveBeenCalledWith({ key: 'ddo.overdue_digest.last_fired_date', value: '2026-10-05' }, { onConflict: 'key' })
  })
})
