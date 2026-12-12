/**
 * @vitest-environment jsdom
 */
// First run of the shared-phone code: no `meta.dataOwner` yet, so OfflineDataOwner clears the
// per-user data. The seeder's first identity/roster write must land AFTER that clear, or the
// clear wipes it and the phone has no identity until the next 30-minute refresh.
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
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

import OfflineDataOwner from '../OfflineDataOwner'
import PickerCacheSeeder from '../PickerCacheSeeder'
import { DATA_OWNER_META_KEY, readDataOwner } from '@/lib/offline/data-owner'

const settle = (ms = 200) => act(async () => { await new Promise((r) => setTimeout(r, ms)) })

beforeEach(async () => {
  m.session = { kind: 'user', id: 'A' }
  m.events = []
  m.clearDelayMs = 20
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('meta')
})
afterEach(() => { cleanup() })

describe('first run (no dataOwner)', () => {
  it("seeder's identity write happens after the tidy, and survives", async () => {
    render(
      <>
        <PickerCacheSeeder />
        <OfflineDataOwner />
      </>,
    )
    await settle()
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
    await settle()
    expect(m.events).toEqual(['clear', 'seed'])
    expect(await idbGet('meta', 'identity')).toBeTruthy()
  })

  it('already stamped for this user: seeds at once, no wait', async () => {
    await idbPut('meta', { key: DATA_OWNER_META_KEY, value: 'A' })
    render(<PickerCacheSeeder />)
    await settle(30)
    expect(m.events).toEqual(['seed'])
  })

  it('no tidy ever reports (stuck IndexedDB): seeds after the ~1 s cap, not before', async () => {
    render(<PickerCacheSeeder />)
    await settle(300)
    expect(m.events).toEqual([]) // dataOwner is null and no tidy reports: still waiting
    await settle(1_000)
    expect(m.events).toEqual(['seed'])
  })

  it('unknown / signed-out cookie: seeds without waiting (nothing to tidy)', async () => {
    m.session = { kind: 'unknown' }
    render(<PickerCacheSeeder />)
    await settle(30)
    expect(m.events).toEqual(['seed'])
  })
})
