import { describe, it, expect, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useOnlineStatus, isOnline } from '@/lib/offline/use-online-status'

function setOnLine(v: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: v })
}

afterEach(() => setOnLine(true))

describe('useOnlineStatus', () => {
  it('seeds from navigator.onLine', () => {
    setOnLine(false)
    const { result } = renderHook(() => useOnlineStatus())
    expect(result.current).toBe(false)
  })

  it('updates on online/offline events', async () => {
    setOnLine(true)
    const { result } = renderHook(() => useOnlineStatus())
    expect(result.current).toBe(true)
    await act(async () => { setOnLine(false); window.dispatchEvent(new Event('offline')) })
    expect(result.current).toBe(false)
    await act(async () => { setOnLine(true); window.dispatchEvent(new Event('online')) })
    expect(result.current).toBe(true)
  })
})

describe('isOnline', () => {
  it('returns false only when navigator.onLine is explicitly false', () => {
    setOnLine(false)
    expect(isOnline()).toBe(false)
    setOnLine(true)
    expect(isOnline()).toBe(true)
  })
})
