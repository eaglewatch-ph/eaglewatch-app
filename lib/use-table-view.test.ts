/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, cleanup } from '@testing-library/react'
import { useListView } from './use-table-view'

function stubMatchMedia(matches: boolean) {
  const mm = vi.fn((query: string) => ({ matches, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('matchMedia', mm)
  window.matchMedia = mm as unknown as typeof window.matchMedia
}

beforeEach(() => localStorage.clear())
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('useListView', () => {
  it('shows cards on a phone but leaves the saved desktop Table choice untouched', () => {
    // Catches: opening the list on a phone flips the office's saved Table preference to Cards (design §8.11).
    localStorage.setItem('gm:view:out-guards', 'table')
    stubMatchMedia(true)
    const { result } = renderHook(() => useListView('gm:view:out-guards'))
    expect(result.current.view).toBe('cards')
    expect(result.current.isPhone).toBe(true)
    expect(localStorage.getItem('gm:view:out-guards')).toBe('table')
  })

  it('on a wide screen follows the saved choice', () => {
    // Catches: the phone override leaking onto desktops (the Cards/Table toggle would stop working).
    localStorage.setItem('gm:view:out-guards', 'table')
    stubMatchMedia(false)
    const { result } = renderHook(() => useListView('gm:view:out-guards'))
    expect(result.current.view).toBe('table')
    expect(result.current.isPhone).toBe(false)
  })
})
