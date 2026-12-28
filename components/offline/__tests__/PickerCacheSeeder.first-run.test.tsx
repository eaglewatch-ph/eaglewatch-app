/**
 * @vitest-environment jsdom
 */
// First run of the shared-phone code: no `meta.dataOwner` yet, so OfflineDataOwner clears the
// per-user data. The seeder's first identity/roster write must land AFTER that clear, or the
// clear wipes it and the phone has no identity until the next 30-minute refresh.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import type { LocalSession } from '@/lib/offline/local-session'
import { _resetOfflineDBForTests, idbClear, idbGet, idbPut, openOfflineDB } from '@/lib/offline/idb'

const m = vi.hoisted(() => ({
  session: { kind: 'user', id: 'A' } as LocalSession,
  events: [] as string[],
  clearDelayMs: 20,
}))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => m.session }))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => true }))
// The tidy's clear wipes the identity row, as the real one does; it takes a moment (IDB).
vi.mock('@/lib/offline/clear-user-data', async () => {
  const idb = await import('@/lib/offline/idb')
  return {
    clearOfflineUserData: async () => {
      await new Promise((r) => setTimeout(r, m.clearDelayMs))
      await idb.idbDelete('meta', 'identity')
      m.events.push('clear')
    },
  }
})
// The seeder's identity write (the real one goes through runOrderedSeed / the network).
vi.mock('@/lib/offline/picker-cache', async () => {
  const idb = await import('@/lib/offline/idb')
  return {
    refreshPickerCache: async () => {
      await idb.idbPut('meta', { key: 'identity', value: { userId: 'A' } })
      m.events.push('seed')
    },
  }
})

// The page warm-up starts after each seed and waits for the tidy too: left real, it outlives its test and arms a timer in the next.
vi.mock('@/lib/offline/warm-shells', () => ({ warmColdOpenShells: async () => {} }))

import OfflineDataOwner from '../OfflineDataOwner'
import PickerCacheSeeder from '../PickerCacheSeeder'
import { DATA_OWNER_META_KEY, DATA_OWNER_SETTLE_CAP_MS, readDataOwner } from '@/lib/offline/data-owner'

/** Waits for the seed itself: a fixed sleep fails on a busy CI machine, where IndexedDB can take longer (#343). */
const seeded = () => waitFor(() => expect(m.events).toContain('seed'), { timeout: 4_000 })
/** Did the seeder arm its wait-for-the-tidy timer? "No wait" is this, not how fast the machine was. */
const armedTheWait = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.some(([, ms]) => ms === DATA_OWNER_SETTLE_CAP_MS)

beforeEach(async () => {
  m.session = { kind: 'user', id: 'A' }
  m.events = []
  m.clearDelayMs = 20
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('meta')
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('first run (no dataOwner)', () => {
  it("seeder's identity write happens after the tidy, and survives", async () => {
    render(
      <>
        <PickerCacheSeeder />
        <OfflineDataOwner />
      </>,
    )
    await seeded()
    expect(m.events).toEqual(['clear', 'seed'])
    expect(await idbGet('meta', 'identity')).toBeTruthy()
    expect(await readDataOwner()).toBe('A')
  })

  it('same with the owner mounted first (the layout order)', async () => {
    render(
      <>
        <OfflineDataOwner />
        <PickerCacheSeeder />
      </>,
    )
    await seeded()
    expect(m.events).toEqual(['clear', 'seed'])
    expect(await idbGet('meta', 'identity')).toBeTruthy()
  })

  it('already stamped for this user: seeds at once, no wait', async () => {
    await idbPut('meta', { key: DATA_OWNER_META_KEY, value: 'A' })
    const timers = vi.spyOn(globalThis, 'setTimeout')
    render(<PickerCacheSeeder />)
    await seeded()
    expect(m.events).toEqual(['seed'])
    expect(armedTheWait(timers)).toBe(false)
  })

  it('no tidy ever reports (stuck IndexedDB): seeds after the ~1 s cap, not before', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout')
    render(<PickerCacheSeeder />)
    // The timer is armed only after an IndexedDB read, which a busy machine can take a while over.
    // Not the default timeout: waitFor's own 1 000 ms timer would pass for the cap's.
    await waitFor(() => expect(armedTheWait(timers)).toBe(true), { timeout: 4_000 })
    expect(m.events).toEqual([]) // dataOwner is null and no tidy reports: still waiting
    await seeded()
    expect(m.events).toEqual(['seed'])
  })

  it('unknown / signed-out cookie: seeds without waiting (nothing to tidy)', async () => {
    m.session = { kind: 'unknown' }
    const timers = vi.spyOn(globalThis, 'setTimeout')
    render(<PickerCacheSeeder />)
    await seeded()
    expect(m.events).toEqual(['seed'])
    expect(armedTheWait(timers)).toBe(false)
  })
})
