import { beforeEach, describe, expect, it, vi } from 'vitest'

// #1920: the shared registry reader reads `error`, keeps serving the last good settings when a read fails (retrying on the next call),
// never caches a failed read, keeps the rows as the fallback across invalidateRegistryMemo, and has a strict twin that throws.
let result: { data: unknown; error: unknown } = { data: [], error: null }
const select = vi.fn(async (_cols: string) => result)
const from = vi.fn((_t: string) => ({ select }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from }) }))

const KEY = 'doc201.test_kind'
const rows = (enabled: boolean) => ({ data: [{ source: 'admin', key: KEY, enabled, channels: ['in_app', 'email'], audience: [{ t: 'owner' }] }], error: null })
const failed = { data: null, error: { message: 'connection reset' } }

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-16T01:00:00Z'))
  // a fresh module per test: the memo is module state and a cold read is only possible with no memo
  vi.resetModules()
  result = rows(true)
  select.mockClear()
  from.mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

async function fresh() {
  return import('@/lib/notifications/registry')
}

describe('getNotificationMeta with a failing read', () => {
  it('a failed read with a last good copy serves it WITHOUT refreshing the memo: the very next call retries', async () => {
    const r = await fresh()
    result = rows(false)
    expect((await r.getNotificationMeta('admin', KEY)).enabled).toBe(false)
    vi.advanceTimersByTime(31_000)            // the memo is stale now
    result = failed
    expect((await r.getNotificationMeta('admin', KEY)).enabled).toBe(false)   // last good, not the enabled default
    expect(console.error).toHaveBeenCalledWith('[notification-registry] read failed; serving the last good copy')
    const callsAfterFailure = select.mock.calls.length
    result = rows(true)                        // the database is back
    expect((await r.getNotificationMeta('admin', KEY)).enabled).toBe(true)         // retried at once, not after another 30 s
    expect(select.mock.calls.length).toBe(callsAfterFailure + 1)
  })

  it('a failed COLD read returns an empty map (the safe default) and caches nothing: the next call re-reads', async () => {
    const r = await fresh()
    result = failed
    expect((await r.getNotificationMeta('admin', KEY)).enabled).toBe(true)         // metaOrDefault for an unseeded kind
    expect(select).toHaveBeenCalledTimes(1)
    result = rows(false)
    expect((await r.getNotificationMeta('admin', KEY)).enabled).toBe(false)         // the empty map was NOT cached for 30 s
    expect(select).toHaveBeenCalledTimes(2)
  })

  it('null data without an error is also a failed read', async () => {
    const r = await fresh()
    result = { data: null, error: null }
    await r.getNotificationMeta('admin', KEY)
    result = rows(false)
    expect((await r.getNotificationMeta('admin', KEY)).enabled).toBe(false)
  })

  it('a good read is still memoized for the TTL (one SELECT for many calls)', async () => {
    const r = await fresh()
    await r.getNotificationMeta('admin', KEY)
    await r.getNotificationMeta('admin', KEY)
    expect(select).toHaveBeenCalledTimes(1)
  })
})

describe('invalidateRegistryMemo keeps the last good rows as the fallback', () => {
  it('after an invalidation a failed re-read still serves the previous settings', async () => {
    const r = await fresh()
    result = rows(false)
    await r.getNotificationMeta('admin', KEY)
    r.invalidateRegistryMemo()
    result = failed
    expect((await r.getNotificationMeta('admin', KEY)).enabled).toBe(false)
  })

  it('an invalidation forces the next read to hit the database', async () => {
    const r = await fresh()
    await r.getNotificationMeta('admin', KEY)
    r.invalidateRegistryMemo()
    result = rows(false)
    expect((await r.getNotificationMeta('admin', KEY)).enabled).toBe(false)
    expect(select).toHaveBeenCalledTimes(2)
  })

  it('invalidating before any read is harmless', async () => {
    const r = await fresh()
    expect(() => r.invalidateRegistryMemo()).not.toThrow()
  })
})

describe('getNotificationMetaStrict', () => {
  it('THROWS on a failed read, even with a last good copy (a claim holder must not send on stale or default settings)', async () => {
    const r = await fresh()
    result = rows(false)
    await r.getNotificationMeta('admin', KEY)
    r.invalidateRegistryMemo()
    result = failed
    await expect(r.getNotificationMetaStrict('admin', KEY)).rejects.toThrow('notification registry read failed')
  })

  it('THROWS on a cold failed read', async () => {
    const r = await fresh()
    result = failed
    await expect(r.getNotificationMetaStrict('admin', KEY)).rejects.toThrow('notification registry read failed')
  })

  it('returns the row on a good read and refreshes the shared memo', async () => {
    const r = await fresh()
    result = rows(false)
    expect((await r.getNotificationMetaStrict('admin', KEY)).enabled).toBe(false)
    expect((await r.getNotificationMeta('admin', KEY)).enabled).toBe(false)
    expect(select).toHaveBeenCalledTimes(1)
  })

  it('an unseeded kind is the registry default, like the lenient reader', async () => {
    const r = await fresh()
    result = { data: [], error: null }
    expect((await r.getNotificationMetaStrict('admin', 'unseeded.kind')).enabled).toBe(true)
  })
})

