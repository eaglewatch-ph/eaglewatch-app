// lib/forms/__tests__/use-controlled-draft.test.tsx
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'

const KEY = 'ew:draft:v1:test-form:u1'

describe('useControlledDraft', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('persists edits passed via the live snapshot (the frozen-initializer bug)', async () => {
    const { rerender } = renderHook(
      ({ value }) => useControlledDraft(value, { storageKey: KEY }),
      { initialProps: { value: { reason: '' } } },
    )
    rerender({ value: { reason: 'typed text' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    const stored = JSON.parse(localStorage.getItem(KEY)!)
    expect(stored.data).toEqual({ reason: 'typed text' })
  })

  it('debounces — only the latest snapshot is written', async () => {
    const { rerender } = renderHook(
      ({ value }) => useControlledDraft(value, { storageKey: KEY }),
      { initialProps: { value: { reason: '' } } },
    )
    rerender({ value: { reason: 'a' } })
    await act(async () => { vi.advanceTimersByTime(200) })
    rerender({ value: { reason: 'ab' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    const stored = JSON.parse(localStorage.getItem(KEY)!)
    expect(stored.data).toEqual({ reason: 'ab' })
  })

  it('pristine-skip: an all-empty snapshot never writes (and never clobbers)', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { reason: 'keep me' } }))
    renderHook(() => useControlledDraft({ reason: '' }, { storageKey: KEY }))
    await act(async () => { vi.advanceTimersByTime(600) })
    const stored = JSON.parse(localStorage.getItem(KEY)!)
    expect(stored.data).toEqual({ reason: 'keep me' })
  })

  it('restores once on mount and exposes restored + restoredAt', () => {
    const savedAt = Date.now() - 5000
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt, data: { reason: 'old draft' } }))
    const { result } = renderHook(() =>
      useControlledDraft({ reason: '' }, { storageKey: KEY }),
    )
    expect(result.current.restored).toEqual({ reason: 'old draft' })
    expect(result.current.restoredAt).toBe(savedAt)
  })

  it('exposes restored=null when there is no draft', () => {
    const { result } = renderHook(() =>
      useControlledDraft({ reason: '' }, { storageKey: KEY }),
    )
    expect(result.current.restored).toBeNull()
    expect(result.current.restoredAt).toBeNull()
  })

  it('enabled:false suppresses restore and persist; flipping true restores', async () => {
    localStorage.setItem(KEY, JSON.stringify({ v: 1, savedAt: Date.now(), data: { reason: 'late' } }))
    const { result, rerender } = renderHook(
      ({ enabled, value }) => useControlledDraft(value, { storageKey: KEY, enabled }),
      { initialProps: { enabled: false, value: { reason: 'typed' } } },
    )
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(result.current.restored).toBeNull()
    // typed value was NOT persisted while disabled
    expect(JSON.parse(localStorage.getItem(KEY)!).data).toEqual({ reason: 'late' })
    rerender({ enabled: true, value: { reason: 'typed' } })
    expect(result.current.restored).toEqual({ reason: 'late' })
  })

  it('clear() removes the stored draft', async () => {
    const { result, rerender } = renderHook(
      ({ value }) => useControlledDraft(value, { storageKey: KEY }),
      { initialProps: { value: { reason: '' } } },
    )
    rerender({ value: { reason: 'x' } })
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(localStorage.getItem(KEY)).not.toBeNull()
    await act(async () => { result.current.clear() })
    expect(localStorage.getItem(KEY)).toBeNull()
  })
})
