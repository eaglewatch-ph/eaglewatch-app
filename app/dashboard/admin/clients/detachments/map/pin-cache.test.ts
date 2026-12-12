import { describe, it, expect, beforeEach } from 'vitest'
import { dispatchPinsChanged } from '@/lib/dashboard/pins-event'
import {
  clearPinCache, dependsOnMySites, getPinCache, invalidateMySitesEntries, pinCacheEpoch, setPinCache,
} from './pin-cache'
import type { MapPinResult } from './map-actions'

const res = (n: number): MapPinResult => ({
  rows: [], terminatedCount: n, coverageComputedAt: null, driftingIds: [], dataGapIds: [],
})
const MINE = JSON.stringify({ my_sites: '1' })
const ALL = JSON.stringify({ status: 'operational' })

beforeEach(() => clearPinCache())

describe('dependsOnMySites', () => {
  it('is true only for ?my_sites=1 filters', () => {
    expect(dependsOnMySites(MINE)).toBe(true)
    expect(dependsOnMySites(JSON.stringify({ area: 'NCR', my_sites: '1' }))).toBe(true)
    expect(dependsOnMySites(ALL)).toBe(false)
    expect(dependsOnMySites(JSON.stringify({ my_sites: '0' }))).toBe(false)
    expect(dependsOnMySites('{}')).toBe(false)
    expect(dependsOnMySites('not json')).toBe(false)
  })
})

describe('invalidateMySitesEntries', () => {
  it('drops only the My Sites entries', () => {
    setPinCache(MINE, res(1), pinCacheEpoch())
    setPinCache(ALL, res(2), pinCacheEpoch())
    invalidateMySitesEntries()
    expect(getPinCache(MINE)).toBeUndefined()
    expect(getPinCache(ALL)?.result.terminatedCount).toBe(2)
  })

  it('an older request cannot repopulate an invalidated cache', () => {
    const startedAt = pinCacheEpoch()
    invalidateMySitesEntries() // pin changed while the request was in flight
    expect(setPinCache(MINE, res(1), startedAt)).toBe(false)
    expect(getPinCache(MINE)).toBeUndefined()
  })

  it('a request started after the invalidation can write', () => {
    invalidateMySitesEntries()
    expect(setPinCache(MINE, res(3), pinCacheEpoch())).toBe(true)
    expect(getPinCache(MINE)?.result.terminatedCount).toBe(3)
  })
})

describe('clearPinCache', () => {
  it('drops everything and rejects writes from requests started before it', () => {
    const startedAt = pinCacheEpoch()
    setPinCache(ALL, res(1), startedAt)
    clearPinCache()
    expect(getPinCache(ALL)).toBeUndefined()
    expect(setPinCache(ALL, res(2), startedAt)).toBe(false)
  })
})

describe('pins changed while nothing was listening (unmounted)', () => {
  it('treats My Sites entries as stale on the next read, keeps the rest', () => {
    setPinCache(MINE, res(1), pinCacheEpoch())
    setPinCache(ALL, res(2), pinCacheEpoch())
    dispatchPinsChanged({ id: 'a', pinned: true }) // no one subscribed
    expect(getPinCache(MINE)).toBeUndefined()
    expect(getPinCache(ALL)?.result.terminatedCount).toBe(2)
  })

  it('an in-flight request that started before the change cannot repopulate it either', () => {
    const startedAt = pinCacheEpoch()
    dispatchPinsChanged({ id: 'a', pinned: true })
    // first touch after the change reconciles and bumps the epoch
    expect(getPinCache(MINE)).toBeUndefined()
    expect(setPinCache(MINE, res(1), startedAt)).toBe(false)
  })

  it('is reconciled once: a later read does not drop fresh entries', () => {
    dispatchPinsChanged({ id: 'a', pinned: true })
    setPinCache(MINE, res(5), pinCacheEpoch())
    expect(getPinCache(MINE)?.result.terminatedCount).toBe(5)
    expect(getPinCache(MINE)?.result.terminatedCount).toBe(5)
  })
})
