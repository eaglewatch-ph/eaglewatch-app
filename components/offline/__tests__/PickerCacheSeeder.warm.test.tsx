/**
 * @vitest-environment jsdom
 */
// OD8 wiring: the shell warmer starts only after the picker refresh resolved, on mount and on `online`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'

const m = vi.hoisted(() => ({ events: [] as string[], online: true }))
vi.mock('@/lib/offline/data-owner', () => ({ whenDataOwnerSettled: async () => {} }))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => m.online }))
vi.mock('@/lib/offline/picker-cache', () => ({
  refreshPickerCache: async () => {
    await new Promise((r) => setTimeout(r, 10))
    m.events.push('seed')
  },
}))
vi.mock('@/lib/offline/warm-shells', () => ({
  warmColdOpenShells: async () => {
    m.events.push('warm')
    return { stored: 0, skipped: '' }
  },
}))

import PickerCacheSeeder from '../PickerCacheSeeder'

const settle = (ms = 50) => act(async () => { await new Promise((r) => setTimeout(r, ms)) })

beforeEach(() => {
  m.events = []
  m.online = true
})
afterEach(() => cleanup())

describe('PickerCacheSeeder warms form shells', () => {
  it('after the refresh resolves, not before', async () => {
    render(<PickerCacheSeeder />)
    await settle()
    expect(m.events).toEqual(['seed', 'warm'])
  })

  it('again on the online event', async () => {
    render(<PickerCacheSeeder />)
    await settle()
    m.events = []
    window.dispatchEvent(new Event('online'))
    await settle()
    expect(m.events).toEqual(['seed', 'warm'])
  })

  it('nothing on mount while offline', async () => {
    m.online = false
    render(<PickerCacheSeeder />)
    await settle()
    expect(m.events).toEqual([])
  })
})
