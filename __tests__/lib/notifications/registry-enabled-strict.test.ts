import { beforeEach, describe, expect, it, vi } from 'vitest'

// The mocked Supabase result for the one-row registry select; each test sets it.
let result: { data: unknown; error: unknown } = { data: null, error: null }
const calls: Array<[string, unknown]> = []
const builder = {
  select: (cols: string) => { calls.push(['select', cols]); return builder },
  eq: (col: string, val: unknown) => { calls.push([col, val]); return builder },
  maybeSingle: async () => result,
}
// What a plain awaited select (the shared memo's all-rows read) resolves to.
let allResult: { data: unknown; error: unknown } = { data: [], error: null }
Object.assign(builder, { then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(allResult).then(res, rej) })
const from = vi.fn((_t: string) => builder)
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from }) }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn() }))
vi.mock('@/lib/notifications/digest-cadence', () => ({ digestCadenceGate: vi.fn(async () => ({ send: true })) }))

import { getNotificationMeta, invalidateRegistryMemo, isNotificationEnabledStrict } from '@/lib/notifications/registry'
import { runBacklogDigestWithDeps } from '@/lib/doc201/backlog-digest-sweep'
import { OFFSCREEN_DIGEST_KIND } from '@/lib/doc201/license-offscreen'

beforeEach(() => {
  invalidateRegistryMemo()
  allResult = { data: [], error: null }
  calls.length = 0
  from.mockClear()
  vi.restoreAllMocks()
})

describe('isNotificationEnabledStrict', () => {
  it('a seeded disabled row is disabled; a seeded enabled row is enabled', async () => {
    result = { data: { enabled: false }, error: null }
    expect(await isNotificationEnabledStrict('admin', OFFSCREEN_DIGEST_KIND)).toBe(false)
    result = { data: { enabled: true }, error: null }
    expect(await isNotificationEnabledStrict('admin', OFFSCREEN_DIGEST_KIND)).toBe(true)
    expect(from).toHaveBeenCalledWith('notification_registry')
    expect(calls).toContainEqual(['source', 'admin'])
    expect(calls).toContainEqual(['key', OFFSCREEN_DIGEST_KIND])
  })

  it('an unseeded row counts as enabled (the registry default)', async () => {
    result = { data: null, error: null }
    expect(await isNotificationEnabledStrict('admin', OFFSCREEN_DIGEST_KIND)).toBe(true)
  })

  it('a Supabase error throws instead of defaulting to enabled', async () => {
    result = { data: null, error: { message: 'connection reset' } }
    await expect(isNotificationEnabledStrict('admin', OFFSCREEN_DIGEST_KIND)).rejects.toThrow('notification registry read failed')
  })
})

describe('isNotificationEnabledStrict and the shared registry memo', () => {
  const row = (enabled: boolean) => ({ data: [{ source: 'admin', key: OFFSCREEN_DIGEST_KIND, enabled }], error: null })

  it('a successful strict read drops a stale memo, so delivery sees the fresh state', async () => {
    allResult = row(false)
    expect((await getNotificationMeta('admin', OFFSCREEN_DIGEST_KIND)).enabled).toBe(false) // memo warm: disabled
    // An admin re-enables the kind on another instance.
    allResult = row(true)
    result = { data: { enabled: true }, error: null }
    expect(await isNotificationEnabledStrict('admin', OFFSCREEN_DIGEST_KIND)).toBe(true)
    expect((await getNotificationMeta('admin', OFFSCREEN_DIGEST_KIND)).enabled).toBe(true)
  })

  it('a failed strict read leaves a good memo in place (it is not swapped for an empty map)', async () => {
    allResult = row(false)
    expect((await getNotificationMeta('admin', OFFSCREEN_DIGEST_KIND)).enabled).toBe(false)
    allResult = { data: null, error: { message: 'connection reset' } } // the table is failing now
    result = { data: null, error: { message: 'connection reset' } }
    await expect(isNotificationEnabledStrict('admin', OFFSCREEN_DIGEST_KIND)).rejects.toThrow('notification registry read failed')
    expect((await getNotificationMeta('admin', OFFSCREEN_DIGEST_KIND)).enabled).toBe(false) // still the cached row, not the enabled default
  })
})

describe('the weekly licence notice with the REAL registry reader', () => {
  const run = async () => {
    const claimWeek = vi.fn(async () => ({ status: 'claimed' as const, token: 't' }))
    const loadRows = vi.fn(async () => [])
    const sendDigest = vi.fn(async () => {})
    const out = await runBacklogDigestWithDeps({
      today: '2026-11-16',
      loadRows: async () => [],
      sendDigest: async () => {},
      offScreen: {
        isEnabled: () => isNotificationEnabledStrict('admin', OFFSCREEN_DIGEST_KIND),
        loadRows, claimWeek, releaseWeek: async () => {}, markDelivered: async () => true, sendDigest,
      },
    })
    return { out, claimWeek, loadRows, sendDigest }
  }

  it('a failed registry SELECT takes no claim, reads and sends nothing, and reports the fail-closed status', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    result = { data: null, error: { message: 'connection reset' } }
    const { out, claimWeek, loadRows, sendDigest } = await run()
    expect(out.license_offscreen).toEqual({ status: 'send_failed', count: 0 })
    expect(claimWeek).not.toHaveBeenCalled()
    expect(loadRows).not.toHaveBeenCalled()
    expect(sendDigest).not.toHaveBeenCalled()
  })

  it('a seeded disabled row reports disabled and takes no claim', async () => {
    result = { data: { enabled: false }, error: null }
    const { out, claimWeek, sendDigest } = await run()
    expect(out.license_offscreen).toEqual({ status: 'disabled', count: 0 })
    expect(claimWeek).not.toHaveBeenCalled()
    expect(sendDigest).not.toHaveBeenCalled()
  })

  it('an unseeded row is enabled, so the run proceeds to read the week', async () => {
    result = { data: null, error: null }
    const { out, loadRows } = await run()
    expect(loadRows).toHaveBeenCalledTimes(1)
    expect(out.license_offscreen).toEqual({ status: 'none', count: 0 })
  })
})
