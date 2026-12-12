/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { pushRecent, getRecents, parseEntityFromPathname, attemptCaptureRecent, RECENTS_STORAGE_KEY } from '../recents-tracker'
import type { RecentEntry } from '../types'

const NOW = 1730000000

beforeEach(() => {
  if (typeof localStorage !== 'undefined') localStorage.clear()
  if (typeof document !== 'undefined') document.body.innerHTML = ''
})

describe('pushRecent / getRecents', () => {
  it('pushRecent stores a new entry and getRecents returns it', () => {
    pushRecent({ type: 'detachment', id: 'uuid-1', label: 'Quezon Mall', ts: NOW })
    const recents = getRecents()
    expect(recents).toHaveLength(1)
    expect(recents[0].id).toBe('uuid-1')
  })

  it('de-dupes by (type, id), bumping ts on repeat push', () => {
    pushRecent({ type: 'detachment', id: 'uuid-1', label: 'Quezon Mall', ts: NOW - 100 })
    pushRecent({ type: 'detachment', id: 'uuid-1', label: 'Quezon Mall', ts: NOW })
    const recents = getRecents()
    expect(recents).toHaveLength(1)
    expect(recents[0].ts).toBe(NOW)
  })

  it('orders by most-recent first (LRU)', () => {
    pushRecent({ type: 'detachment', id: 'a', label: 'A', ts: NOW - 200 })
    pushRecent({ type: 'guard_request', id: 'b', label: 'B', ts: NOW - 100 })
    pushRecent({ type: 'employee', id: 'c', label: 'C', ts: NOW })
    expect(getRecents().map(r => r.id)).toEqual(['c', 'b', 'a'])
  })

  it('caps internal storage at 20', () => {
    for (let i = 0; i < 25; i++) {
      pushRecent({ type: 'detachment', id: `d-${i}`, label: `Det ${i}`, ts: NOW + i })
    }
    expect(getRecents()).toHaveLength(20)
    expect(getRecents().some(r => r.id === 'd-0')).toBe(false)
    expect(getRecents().some(r => r.id === 'd-24')).toBe(true)
  })

  it('skips push when label is empty or a loading sentinel', () => {
    pushRecent({ type: 'detachment', id: 'a', label: '', ts: NOW })
    pushRecent({ type: 'detachment', id: 'b', label: 'Loading', ts: NOW })
    pushRecent({ type: 'detachment', id: 'c', label: '…', ts: NOW })
    expect(getRecents()).toHaveLength(0)
  })

  it('recovers silently from corrupt JSON in localStorage', () => {
    localStorage.setItem(RECENTS_STORAGE_KEY, '{not valid json')
    const recents = getRecents()
    expect(recents).toEqual([])
    pushRecent({ type: 'detachment', id: 'a', label: 'A', ts: NOW })
    expect(getRecents()).toHaveLength(1)
  })

  it('survives localStorage.setItem throwing (quota exceeded)', () => {
    const orig = localStorage.setItem
    localStorage.setItem = () => { throw new Error('QuotaExceededError') }
    expect(() => pushRecent({ type: 'detachment', id: 'a', label: 'A', ts: NOW })).not.toThrow()
    localStorage.setItem = orig
  })
})

describe('parseEntityFromPathname', () => {
  it('parses detachment id from /admin/clients/detachments/[id]', () => {
    expect(parseEntityFromPathname('/dashboard/admin/clients/detachments/abc-uuid'))
      .toEqual({ type: 'detachment', id: 'abc-uuid' })
  })

  it('parses guard request id from /admin/deployment/guard-request/[id]', () => {
    expect(parseEntityFromPathname('/dashboard/admin/deployment/guard-request/1284'))
      .toEqual({ type: 'guard_request', id: '1284' })
  })

  it('parses employee id from /admin/human-resources/employees/[id]', () => {
    expect(parseEntityFromPathname('/dashboard/admin/human-resources/employees/jdc-uuid'))
      .toEqual({ type: 'employee', id: 'jdc-uuid' })
  })

  it('parses supervisor-portal guard page as employee entity (cross-portal recents)', () => {
    expect(parseEntityFromPathname('/dashboard/supervisors-portal/guards/jdc-uuid'))
      .toEqual({ type: 'employee', id: 'jdc-uuid' })
  })

  it('returns null for non-tracked paths', () => {
    expect(parseEntityFromPathname('/dashboard/admin')).toBeNull()
    expect(parseEntityFromPathname('/dashboard/admin/clients/detachments')).toBeNull()
    expect(parseEntityFromPathname('/dashboard/admin/human-resources/employees/abc/edit')).toBeNull()
  })

  it('returns null for invalid input', () => {
    expect(parseEntityFromPathname('')).toBeNull()
    expect(parseEntityFromPathname('not-a-path')).toBeNull()
  })
})

describe('attemptCaptureRecent', () => {
  const NOW_MS = NOW * 1000

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('captures-on-first-attempt when label is immediately available', () => {
    document.body.innerHTML = '<h1 data-recent-label="Quezon Mall">Quezon Mall</h1>'
    const ok = attemptCaptureRecent({ type: 'detachment', id: 'uuid-1' }, NOW_MS)
    expect(ok).toBe(true)
    const recents = getRecents()
    expect(recents).toHaveLength(1)
    expect(recents[0]).toMatchObject({ type: 'detachment', id: 'uuid-1', label: 'Quezon Mall' })
    expect(recents[0].ts).toBe(NOW)
  })

  it('returns false when label is missing (allowing the hook to retry)', () => {
    // No data-recent-label in the DOM yet (mimics pre-hydration).
    const ok = attemptCaptureRecent({ type: 'employee', id: 'jdc-uuid' }, NOW_MS)
    expect(ok).toBe(false)
    expect(getRecents()).toHaveLength(0)
  })

  it('retries-and-captures when label appears after a small delay', async () => {
    // First attempt: empty DOM → returns false.
    const first = attemptCaptureRecent({ type: 'employee', id: 'jdc-uuid' }, NOW_MS)
    expect(first).toBe(false)
    expect(getRecents()).toHaveLength(0)

    // Simulate the SPA / client-component finishing hydration before the
    // retry fires — the label element appears in the DOM.
    await new Promise<void>(resolve => {
      setTimeout(() => {
        document.body.innerHTML = '<h1 data-recent-label="Juan Dela Cruz">Juan Dela Cruz</h1>'
        resolve()
      }, 10)
    })

    // Retry now finds the label and pushes.
    const second = attemptCaptureRecent({ type: 'employee', id: 'jdc-uuid' }, NOW_MS)
    expect(second).toBe(true)
    const recents = getRecents()
    expect(recents).toHaveLength(1)
    expect(recents[0]).toMatchObject({ type: 'employee', id: 'jdc-uuid', label: 'Juan Dela Cruz' })
  })

  it('treats whitespace-only labels as missing', () => {
    document.body.innerHTML = '<h1 data-recent-label="   ">x</h1>'
    const ok = attemptCaptureRecent({ type: 'detachment', id: 'uuid-1' }, NOW_MS)
    expect(ok).toBe(false)
    expect(getRecents()).toHaveLength(0)
  })
})
