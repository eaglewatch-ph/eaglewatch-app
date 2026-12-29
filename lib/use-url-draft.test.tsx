import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { renderHook, act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { LinkTabs } from '@/components/ui/link-tabs'
import PermanentOutBookmarkNotice from '@/app/dashboard/admin/human-resources/PermanentOutBookmarkNotice'
import { onRouterTransitionStart } from '@/instrumentation-client'
import { useUrlDraft, flushPendingUrlDrafts } from './use-url-draft'

// instrumentation-client starts error monitoring when imported; only its navigation hook is under test.
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ loadSentry: async () => {}, onSentryReady: () => {} }))
vi.mock('@/lib/monitoring/pre-init-capture', () => ({ installPreInitCapture: () => {} }))
vi.mock('@/lib/monitoring/hydration-signal', () => ({ installHydrationTap: () => {} }))
vi.mock('@/lib/monitoring/hydration-redraw', () => ({ installRedrawRecorder: () => ({ take: () => null, stop: () => {} }) }))
// Stands in for the real Link: onNavigate runs on a plain click.
vi.mock('next/link', () => ({
  default: ({ href, onNavigate, scroll: _scroll, children, ...rest }: React.ComponentProps<'a'> & { href: string; scroll?: boolean; onNavigate?: () => void }) => (
    <a {...rest} href={href} onClick={(e) => { e.preventDefault(); onNavigate?.() }}>{children}</a>
  ),
}))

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

  // The box stays mounted while the next page loads: its late write pushed the old page over the one just chosen.
  // A filter, sort or page write is a navigation too, and dropping the search then would lose what was typed.
  it.each([
    { to: '/dashboard/other', writes: 0 },
    { to: 'http://localhost:3000/dashboard/other?q=x', writes: 0 },
    { to: '/dashboard/list?page=2', writes: 1 },
    { to: '?sort=name', writes: 1 },
  ])('a navigation to $to leaves $writes waiting write(s)', async ({ to, writes }) => {
    window.history.replaceState(null, '', '/dashboard/list')
    const onCommit = vi.fn()
    const { result } = renderHook(() => useUrlDraft('', onCommit, { debounceMs: 300 }))

    await act(async () => { result.current.setDraft('ana') })
    await act(async () => { onRouterTransitionStart(to, 'push') })
    await act(async () => { vi.advanceTimersByTime(1000) })

    expect(onCommit).toHaveBeenCalledTimes(writes)
    window.history.replaceState(null, '', '/')
  })

  // On Back the address has already moved when the navigation starts, so the late write pulled the user forward again,
  // or put the search on the view gone back to when both share the pathname.
  it.each(['/dashboard/home', '/dashboard/list?view=promotions'])('Back to %s drops a waiting search', async (back) => {
    window.history.replaceState(null, '', '/dashboard/list')
    const onCommit = vi.fn()
    const { result } = renderHook(() => useUrlDraft('', onCommit, { debounceMs: 300 }))

    await act(async () => { result.current.setDraft('ana') })
    window.history.replaceState(null, '', back)
    await act(async () => { onRouterTransitionStart(window.location.href, 'traverse') })
    await act(async () => { vi.advanceTimersByTime(1000) })

    expect(onCommit).not.toHaveBeenCalled()
    window.history.replaceState(null, '', '/')
  })

  // The tabs keep the pathname, so the navigation itself cannot tell them from a filter write.
  // The current tab's own link changes nothing, and dropping the search there left typed text that never ran.
  // With another param in the URL that link does reset it: the search is dropped, and its text must go too.
  it.each([
    { at: '/list?view=a', tab: 'Other tab', writes: 0, box: '' },
    { at: '/list?view=a', tab: 'This tab', writes: 1, box: 'ana' },
    { at: '/list?view=a&page=2', tab: 'This tab', writes: 0, box: '' },
  ])('at $at a click on $tab leaves $writes waiting write(s)', async ({ at, tab, writes, box }) => {
    window.history.replaceState(null, '', at)
    const onCommit = vi.fn()
    const { result } = renderHook(() => useUrlDraft('', onCommit, { debounceMs: 300 }))
    render(<LinkTabs label="Views" current="a" items={[{ id: 'a', label: 'This tab', href: '/list?view=a' }, { id: 'b', label: 'Other tab', href: '/list?view=b' }]} />)

    await act(async () => { result.current.setDraft('ana') })
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: tab })) })
    await act(async () => { vi.advanceTimersByTime(1000) })

    expect(onCommit).toHaveBeenCalledTimes(writes)
    expect(result.current.draft).toBe(box)
    window.history.replaceState(null, '', '/')
  })

  // The roster's notice opens a tab without LinkTabs: the late search wrote the roster view back over it.
  it('the Permanent Out notice link drops a waiting search', async () => {
    window.history.replaceState(null, '', '/list?status=resigned')
    const onCommit = vi.fn()
    const { result } = renderHook(() => useUrlDraft('', onCommit, { debounceMs: 300 }))
    render(<PermanentOutBookmarkNotice status="resigned" permanentOutHref="/list?view=permanent_out" />)

    await act(async () => { result.current.setDraft('ana') })
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: /Permanent Out tab/ })) })
    await act(async () => { vi.advanceTimersByTime(1000) })

    expect(onCommit).not.toHaveBeenCalled()
    expect(result.current.draft).toBe('')
    window.history.replaceState(null, '', '/')
  })
})
