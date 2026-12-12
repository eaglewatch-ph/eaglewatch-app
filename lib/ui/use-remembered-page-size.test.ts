/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { isValidPageSize, useRememberedPageSize } from './use-remembered-page-size'

describe('isValidPageSize', () => {
  it('accepts any positive integer when no allowlist is given (legacy callers)', () => {
    expect(isValidPageSize(37)).toBe(true)
    expect(isValidPageSize(1)).toBe(true)
  })

  it('rejects zero, negatives, and non-integers when no allowlist is given', () => {
    expect(isValidPageSize(0)).toBe(false)
    expect(isValidPageSize(-5)).toBe(false)
    expect(isValidPageSize(NaN)).toBe(false)
    expect(isValidPageSize(2.5)).toBe(false)
  })

  it('clamps to an explicit allowlist when one is given', () => {
    const options = [25, 50, 100, 200] as const
    expect(isValidPageSize(50, options)).toBe(true)
    expect(isValidPageSize(37, options)).toBe(false) // positive integer, but not an allowed size
    expect(isValidPageSize(0, options)).toBe(false)
  })
})

describe('useRememberedPageSize', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it('restores a saved size once on mount when the URL has no explicit size', () => {
    localStorage.setItem('k1', '50')
    let restored: number | null = null
    renderHook(() => useRememberedPageSize('k1', false, 10, (n) => { restored = n }))
    expect(restored).toBe(50)
  })

  it('does not restore when the URL already has an explicit size', () => {
    localStorage.setItem('k2', '50')
    let restored: number | null = null
    renderHook(() => useRememberedPageSize('k2', true, 10, (n) => { restored = n }))
    expect(restored).toBeNull()
  })

  it('never restores an out-of-allowlist saved value', () => {
    localStorage.setItem('k3', '37')
    let restored: number | null = null
    renderHook(() =>
      useRememberedPageSize('k3', false, 10, (n) => { restored = n }, { options: [10, 25, 50, 100] }),
    )
    expect(restored).toBeNull()
  })

  it('does nothing at all when disabled — never touches localStorage', () => {
    localStorage.setItem('k4', '50')
    let restored: number | null = null
    const { rerender } = renderHook(
      ({ currentSize }) =>
        useRememberedPageSize('k4', true, currentSize, (n) => { restored = n }, { enabled: false }),
      { initialProps: { currentSize: 10 } },
    )
    expect(restored).toBeNull()
    rerender({ currentSize: 999 })
    // The persist effect must not have overwritten the pre-existing value.
    expect(localStorage.getItem('k4')).toBe('50')
  })

  it('persists the current size whenever the URL carries an explicit choice', () => {
    const { rerender } = renderHook(
      ({ currentSize }) => useRememberedPageSize('k5', true, currentSize, () => {}),
      { initialProps: { currentSize: 25 } },
    )
    expect(localStorage.getItem('k5')).toBe('25')
    rerender({ currentSize: 100 })
    expect(localStorage.getItem('k5')).toBe('100')
  })

  it('does not persist while the URL has no explicit size', () => {
    renderHook(() => useRememberedPageSize('k6', false, 25, () => {}))
    expect(localStorage.getItem('k6')).toBeNull()
  })
})
