import { describe, it, expect, vi, beforeEach } from 'vitest'

// withCronHealth only adds auth / heartbeat / outcome recording around the handler; run the handler directly.
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: unknown) => (req: Request) => (handler as (sb: unknown, r: Request) => unknown)(sb, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ dataCompletenessDigest: {} }))
const loadDetachmentRemediation = vi.fn()
vi.mock('@/lib/detachments/remediation-loader', () => ({ loadDetachmentRemediation: (...a: unknown[]) => loadDetachmentRemediation(...a) }))
vi.mock('@/lib/detachments/remediation', () => ({
  hasDataGap: (r: { gap?: boolean }) => !!r.gap,
  missingFieldsFor: () => ['x'],
}))
const loadCompanies = vi.fn()
vi.mock('@/lib/clients/companies-without-client-id', () => ({ loadCompaniesWithoutClientId: (...a: unknown[]) => loadCompanies(...a) }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))
// The REAL release rule (releaseCadenceWhenNoEmail) runs over a spied throttle release; only the gate is stubbed.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/registry', () => ({ getNotificationMeta: vi.fn() }))
const releaseThrottle = vi.fn()
vi.mock('@/lib/notifications/email-throttle', () => ({ claimEmailThrottle: vi.fn(), releaseEmailThrottle: (...a: unknown[]) => releaseThrottle(...a) }))
const gate = vi.fn()
vi.mock('@/lib/notifications/digest-cadence', async (orig) => ({ ...(await orig<typeof import('@/lib/notifications/digest-cadence')>()), digestCadenceGate: (...a: unknown[]) => gate(...a) }))

let lastFp = ''
const upsert = vi.fn()
let channels: string[] = ['email']
const sb = {
  from: (t: string) => {
    if (t === 'notification_registry') {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true, channels } }) }
      return q
    }
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { value: lastFp } }), upsert }
    return q
  },
}

import { GET } from '../route'

// Only the emailed-occurrence marker may be written on a failed run (#2235); the cursor+marker reset travels in ONE array upsert.
const cursorWrites = () => upsert.mock.calls.filter((c) => Array.isArray(c[0]))
const run = () => (GET as unknown as (r: Request) => Promise<Record<string, unknown>>)(new Request('http://x'))

beforeEach(() => {
  vi.clearAllMocks()
  channels = ['email']
  gate.mockResolvedValue({ send: true })
  notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
  upsert.mockResolvedValue({ error: null })
  lastFp = ''
  loadDetachmentRemediation.mockResolvedValue({
    activeRows: [
      { id: 'd1', name: 'Alpha', client_id: 'c1', gap: false },
      { id: 'd2', name: 'Bravo', client_id: 'c1', gap: false },
      { id: 'd3', name: 'Charlie', client_id: null, gap: false },
      { id: 'd4', name: 'Delta', client_id: 'c2', gap: false },
    ],
  })
})

describe('data-completeness-digest cron: companies without a Client ID', () => {
  it('passes the company ids of the ACTIVE detachments to the loader (null client_id ignored) and fires on companies alone', async () => {
    loadCompanies.mockResolvedValue({ count: 2, sample: ['Acme', 'Beta'] })
    const out = await run()
    expect([...(loadCompanies.mock.calls[0][1] as Set<string>)].sort()).toEqual(['c1', 'c2'])
    expect(out).toEqual({ fired: true, count: 0, missingClientIds: 2 })
    expect(notifyAdmins.mock.calls[0][0].body).toContain('Companies without a Client ID: 2 (e.g. Acme, Beta)')
    expect(cursorWrites()[0][0][0].value).toBe('|noclientid:2')
  })

  it('stays silent when the count is 0 and nothing else changed', async () => {
    loadCompanies.mockResolvedValue({ count: 0, sample: [] })
    const out = await run()
    expect(out).toEqual({ fired: false, count: 0 })
    expect(notifyAdmins).not.toHaveBeenCalled()
  })

  it('an unreadable count (null) never fails the digest and keeps the cursor', async () => {
    lastFp = '|noclientid:2'
    loadCompanies.mockResolvedValue(null)
    const out = await run()
    expect(out).toEqual({ fired: false, count: 0 })
    expect(cursorWrites()[0][0][0].value).toBe('|noclientid:2')
  })
})

describe('data-completeness-digest cron: the email cadence slot (#1996) and provider key (#1995)', () => {
  beforeEach(() => { loadCompanies.mockResolvedValue({ count: 2, sample: ['Acme', 'Beta'] }) })

  it('an email went out: the granted slot is kept', async () => {
    await run()
    expect(releaseThrottle).not.toHaveBeenCalled()
  })
  it('notifyAdmins emailed nobody: the granted slot is given back and the cursor still advances', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await run()
    expect(releaseThrottle).toHaveBeenCalledWith('cadence:admin:detachment.data_completeness_digest')
    expect(cursorWrites().length).toBeGreaterThan(0)
  })
  it('notifyAdmins throws: the slot is KEPT and the cursor does not advance', async () => {
    notifyAdmins.mockRejectedValue(new Error('boom'))
    await expect(run()).rejects.toThrow('boom')
    expect(releaseThrottle).not.toHaveBeenCalled()
    expect(cursorWrites()).toHaveLength(0)
  })
  it('a held gate took no claim: nothing is released', async () => {
    gate.mockResolvedValue({ send: false, reason: 'held' })
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await run()
    expect(releaseThrottle).not.toHaveBeenCalled()
  })
  it('passes a provider key base stable per PHT day', async () => {
    await run()
    expect(notifyAdmins.mock.calls[0][0].idempotencyBase).toMatch(/^detachment\.data_completeness_digest:\d{4}-\d{2}-\d{2}$/)
  })
})

describe('data-completeness-digest cron: delivery before the cursor (#2208)', () => {
  beforeEach(() => { loadCompanies.mockResolvedValue({ count: 2, sample: ['Acme', 'Beta'] }) })
  it('in-app row not written: throws and the cursor is NOT advanced', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toThrow('data_completeness_digest: in-app notification was not written')
    expect(cursorWrites()).toHaveLength(0)
  })
  it('in-app not expected (kind or channel off): the cursor still advances', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
    await run()
    expect(cursorWrites()).toHaveLength(1)
  })
  it('cursor upsert error: throws with the code only', async () => {
    upsert.mockResolvedValue({ error: { code: '23505', message: 'secret detail' } })
    const err = await run().catch((e) => e as Error)
    expect((err as Error).message).toBe('app_settings cursor upsert failed (code 23505)')
  })
  it('happy path writes the cursor with the new fingerprint', async () => {
    await run()
    expect(cursorWrites()[0][0][0].value).toBe('|noclientid:2')
  })
})

// #3196: a cadence-HELD run of an email-only kind sends nothing; the holder's send may still fail, so the cursor must not advance.
describe('data-completeness-digest cron: held cadence slot, email-only kind', () => {
  beforeEach(() => {
    loadCompanies.mockResolvedValue({ count: 2, sample: ['Acme', 'Beta'] })
    notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
  })
  it('held: skips without advancing the cursor', async () => {
    gate.mockResolvedValue({ send: false, reason: 'held' })
    expect(await run()).toEqual({ skipped: true, reason: 'cadence_held' })
    expect(cursorWrites()).toHaveLength(0)
  })
  it("'off' (the owner turned email off): the cursor still advances", async () => {
    gate.mockResolvedValue({ send: false, reason: 'off' })
    expect(await run()).toMatchObject({ fired: true })
    expect(cursorWrites()).toHaveLength(1)
  })
  it('held but an in-app copy was written (in-app + email kind): the cursor advances', async () => {
    gate.mockResolvedValue({ send: false, reason: 'held' })
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    await run()
    expect(cursorWrites()).toHaveLength(1)
  })
})

describe('data-completeness-digest cron: the registry channels (#733)', () => {
  beforeEach(() => { loadCompanies.mockResolvedValue({ count: 2, sample: ['Acme', 'Beta'] }) })
  // Catches: the Email toggle alone skipping the run, so the inbox copy (still switched on) never arrives.
  it('email off, inbox on: the inbox notice still goes out with no email, then the cursor moves', async () => {
    channels = ['in_app']
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    expect(await run()).toMatchObject({ fired: true })
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    // the legacy all-admin audience ignores the registry channels, so the restriction is what keeps email out
    expect(notifyAdmins.mock.calls[0][0].restrictChannels).toEqual(['in_app'])
    // no email cadence slot is claimed (or given back) for a run that may not email
    expect(gate).not.toHaveBeenCalled()
    expect(releaseThrottle).not.toHaveBeenCalled()
    expect(cursorWrites()).toHaveLength(1)
  })
  // Catches: a notifier still working from an older registry copy sends nothing, and the cursor moves past the notice anyway.
  it('email off and the notifier has no inbox channel: skips without moving the cursor', async () => {
    channels = ['in_app']
    notifyAdmins.mockResolvedValue({ inAppExpected: false, inAppRowId: null, emailSent: false })
    expect(await run()).toEqual({ skipped: true, reason: 'no_channel' })
    expect(cursorWrites()).toHaveLength(0)
  })
  // Catches: the cursor moving past a notice that had no channel to go out on.
  it('no channel at all: skips without notifying or moving the cursor', async () => {
    channels = []
    expect(await run()).toMatchObject({ skipped: true, reason: 'no_channel' })
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
  })
})
