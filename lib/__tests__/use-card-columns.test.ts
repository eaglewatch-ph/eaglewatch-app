/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useCardColumns, CARD_GRID_CLASS } from '@/lib/use-card-columns'

beforeEach(() => localStorage.clear())

describe('useCardColumns', () => {
  it('defaults to 2 columns', () => {
    const { result } = renderHook(() => useCardColumns('k'))
    expect(result.current[0]).toBe(2)
  })

  it('persists the chosen value and restores it on remount', async () => {
    const { result } = renderHook(() => useCardColumns('k'))
    await act(async () => { result.current[1](3) })
    expect(result.current[0]).toBe(3)
    expect(localStorage.getItem('k')).toBe('3')

    const { result: again } = renderHook(() => useCardColumns('k'))
    expect(again.current[0]).toBe(3)
  })

  it('ignores an out-of-range stored value', () => {
    localStorage.setItem('k', '9')
    const { result } = renderHook(() => useCardColumns('k'))
    expect(result.current[0]).toBe(2)
  })

  it('maps every column count to a literal grid class', () => {
    expect(CARD_GRID_CLASS[1]).toBe('md:grid-cols-1')
    expect(CARD_GRID_CLASS[2]).toBe('md:grid-cols-2')
    expect(CARD_GRID_CLASS[3]).toBe('md:grid-cols-3')
  })
})
