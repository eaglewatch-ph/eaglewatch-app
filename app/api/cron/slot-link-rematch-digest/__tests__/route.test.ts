import { describe, it, expect, vi, beforeEach } from 'vitest'

// withCronHealth only adds auth / heartbeat / outcome recording around the handler; run the handler directly.
vi.mock('@/lib/cron-health/with-cron-health', () => ({
  withCronHealth: (_cron: unknown, handler: unknown) => (req: Request) => (handler as (sb: unknown, r: Request) => unknown)(sb, req),
}))
vi.mock('@/lib/cron-health/registry', () => ({ slotLinkRematchDigest: {} }))
vi.mock('@/lib/datetime/pht', () => ({ todayPHT: () => '2026-10-12' }))
vi.mock('@/lib/slot-linking/load', () => ({ loadUnlinkedWorklist: async () => [{ rowId: 'r1', tier: 'strong', typedName: 'A', typedPhone: '', storeName: 'S', candidates: [{ fullName: 'B' }] }] }))
vi.mock('@/lib/slot-linking/rematch-digest-pure', () => ({
  decideRematchDigest: () => ({ fire: true, fingerprint: 'fp1', count: 1, addedRowIds: ['r1'] }),
  buildRematchDigestMessage: () => ({ title: 't', body: 'b' }),
}))

const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))

const upsert = vi.fn()
let channels: string[] = ['email']
const sb = {
  from: (t: string) => {
    if (t === 'notification_registry') {
      const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { enabled: true, channels } }) }
      return q
    }
    if (t === 'idof_entries') {
      const q: Record<string, unknown> = { then: (res: (v: unknown) => unknown) => res({ data: [{ id: 'e1', detachment: { name: 'Alpha' } }], error: null }) }
      for (const m of ['select', 'is', 'gte', 'lte', 'order', 'limit']) q[m] = () => q
      return q
    }
    const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { value: 'old' } }), upsert }
    return q
  },
}

import { GET } from '../route'

const cursorWrites = () => upsert.mock.calls.filter((c) => Array.isArray(c[0]))
const run = () => (GET as unknown as (r: Request) => Promise<Record<string, unknown>>)(new Request('http://x'))

beforeEach(() => {
  vi.clearAllMocks()
  channels = ['email']
  notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: true })
  upsert.mockResolvedValue({ error: null })
})

describe('slot-link-rematch-digest cron: delivery before the cursor (#2208)', () => {
  it('in-app row not written: throws and the cursor is NOT advanced', async () => {
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: null, emailSent: true })
    await expect(run()).rejects.toThrow('slot_link_rematch_digest: in-app notification was not written')
    // Only the emailed-occurrence marker is written (#2235); the cursor row is never touched.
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
    // the cursor and the emailed marker reset travel in ONE upsert
    expect(cursorWrites()[0][0]).toEqual([
      { key: 'master_lists.slot_link_rematch.last_fingerprint', value: 'fp1' },
      { key: 'master_lists.slot_link_rematch.last_fingerprint.emailed_occurrence', value: '' },
    ])
  })
  it('passes a provider key base stable per PHT day', async () => {
    await run()
    expect(notifyAdmins.mock.calls[0][0].idempotencyBase).toBe('master_lists.slot_link_rematch_digest:2026-10-12')
  })
})

describe('slot-link-rematch-digest cron: the registry channels (#733)', () => {
  // Catches: the Email toggle alone skipping the run, so the inbox copy (still switched on) never arrives.
  it('email off, inbox on: the inbox notice still goes out with no email, then the cursor moves', async () => {
    channels = ['in_app']
    notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'row-1', emailSent: false })
    expect(await run()).toMatchObject({ fired: true })
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    // the legacy all-admin audience ignores the registry channels, so the restriction is what keeps email out
    expect(notifyAdmins.mock.calls[0][0].restrictChannels).toEqual(['in_app'])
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
