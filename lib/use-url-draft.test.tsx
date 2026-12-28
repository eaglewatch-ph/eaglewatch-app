import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act, cleanup } from '@testing-library/react'
import { useUrlDraft, flushPendingUrlDrafts } from './use-url-draft'

// The shared FilterBar's own suite (components/admin/queue-page/__tests__/
// FilterBar.search.test.tsx) already covers the debounced path end-to-end.
// These tests cover the hook contract the OTHER adopters rely on and that
// nothing else exercises: manual-commit mode, and markCommitted().

describe('useUrlDraft', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers(); cleanup() })

  it('ignores the echo of a value it committed itself', async () => {
    const onCommit = vi.fn()
    const { result, rerender } = renderHook(
      ({ committed }) => useUrlDraft(committed, onCommit, { debounceMs: 300 }),
      { initialProps: { committed: '' } },
    )

    await act(async () => { result.current.setDraft('celadoner') })
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(onCommit).toHaveBeenCalledWith('celadoner')

    // The user keeps typing while the round-trip is in flight…
    await act(async () => { result.current.setDraft('celadoner r') })
    // …and the echo of the OLD value lands.
    rerender({ committed: 'celadoner' })

    expect(result.current.draft).toBe('celadoner r')
  })

  it('ignores the trimmed echo of a value committed with trailing whitespace', async () => {
    // Callers commit `v.trim() || null` and the server trims `q`, so the URL
    // echoes "ana" for a commit of "ana ". Treating that as external wipes the
    // keystrokes typed after the pause (Guard Requests / Accessibility lists).
    const onCommit = vi.fn()
    const { result, rerender } = renderHook(
      ({ committed }) => useUrlDraft(committed, onCommit, { debounceMs: 300 }),
      { initialProps: { committed: '' } },
    )

    await act(async () => { result.current.setDraft('ana ') })
    await act(async () => { vi.advanceTimersByTime(300) })
    expect(onCommit).toHaveBeenCalledWith('ana ')

    await act(async () => { result.current.setDraft('ana b') })
    rerender({ committed: 'ana' })

    expect(result.current.draft).toBe('ana b')
  })

  it('adopts a genuinely external change', async () => {
    const onCommit = vi.fn()
    const { result, rerender } = renderHook(
      ({ committed }) => useUrlDraft(committed, onCommit, { debounceMs: 300 }),
      { initialProps: { committed: '' } },
    )

    await act(async () => { result.current.setDraft('typed') })
    // Reset filters / saved view / back button — a value this hook never sent.
    rerender({ committed: 'from-elsewhere' })

    expect(result.current.draft).toBe('from-elsewhere')
  })

  it('does not auto-commit when debouncing is disabled', async () => {
    const onCommit = vi.fn()
    const { result } = renderHook(() => useUrlDraft('', onCommit))

    await act(async () => { result.current.setDraft('typed') })
    await act(async () => { vi.advanceTimersByTime(5000) })
    expect(onCommit).not.toHaveBeenCalled()

    // The caller decides when — Enter, a Filter button.
    await act(async () => { result.current.commit('typed') })
    expect(onCommit).toHaveBeenCalledExactlyOnceWith('typed')
  })

  it('markCommitted keeps the echo-guard honest when a sibling control writes the URL', async () => {
    // The employees masterlist bar bundles this field's live draft into the URL
    // write fired by a sibling <select>. If the hook is not told that value
    // landed, its guard still holds the OLDER value, so the echo looks external
    // and gets adopted — wiping whatever was typed in between. That is the
    // original bug, one level up.
    const onCommit = vi.fn()
    const { result, rerender } = renderHook(
      ({ committed }) => useUrlDraft(committed, onCommit, { debounceMs: 300 }),
      { initialProps: { committed: '' } },
    )

    await act(async () => { result.current.setDraft('abc') })
    // Sibling control writes ?q=abc&status=… itself — no commit() call, so the
    // caller must mark it.
    await act(async () => { result.current.markCommitted('abc') })
    expect(onCommit).not.toHaveBeenCalled()

    // User types on while that write is in flight, then its echo lands.
    await act(async () => { result.current.setDraft('abcd') })
    rerender({ committed: 'abc' })

    expect(result.current.draft).toBe('abcd')
  })

  it('markCommitted cancels a pending debounced commit', async () => {
    // Otherwise the sibling's write and this field's own debounce both fire,
    // producing two URL writes for one user intent.
    const onCommit = vi.fn()
    const { result } = renderHook(() => useUrlDraft('', onCommit, { debounceMs: 300 }))

    await act(async () => { result.current.setDraft('abc') })
    await act(async () => { result.current.markCommitted('abc') })
    await act(async () => { vi.advanceTimersByTime(1000) })

    expect(onCommit).not.toHaveBeenCalled()
  })

  it('flushPendingUrlDrafts commits only a really pending draft, and only once', async () => {
    // Export reads the URL at click time: a flush must not re-write a box the person undid,
    // and the debounce timer must not write the flushed value a second time.
    const onCommit = vi.fn()
    const { result } = renderHook(() => useUrlDraft('', onCommit, { debounceMs: 300 }))

    await act(async () => { result.current.setDraft('a') })
    await act(async () => { result.current.setDraft('') })
    await act(async () => { flushPendingUrlDrafts() })
    expect(onCommit).not.toHaveBeenCalled()

    await act(async () => { result.current.setDraft('ana') })
    await act(async () => { flushPendingUrlDrafts() })
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(onCommit).toHaveBeenCalledExactlyOnceWith('ana')
  })
})
