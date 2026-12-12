import { describe, it, expect } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import type { ReactNode } from 'react'
import { ReportTextProvider, useReportText, newReviewCache, nextStamp, publishView } from '../ReportTextProvider'
import type { GrammarReviewView } from '@/lib/ai-grammar/review'

const wrap = (rev: number, what = 'old') => ({ children }: { children: ReactNode }) => (
  <ReportTextProvider initialRev={rev} initialValues={{ what_text: what }}>{children}</ReportTextProvider>
)

describe('ReportTextProvider', () => {
  it('is null outside a provider (forms work without it)', () => {
    expect(renderHook(() => useReportText()).result.current).toBeNull()
  })
  it('adopts a newer server update, ignores an equal or older one', async () => {
    const { result } = renderHook(() => useReportText(), { wrapper: wrap(2) })
    await act(async () => { result.current!.applyServerUpdate({ what_text: 'new' }, 3) })
    expect(result.current!.rev).toBe(3)
    expect(result.current!.values.what_text).toBe('new')
    await act(async () => { result.current!.applyServerUpdate({ what_text: 'same-rev' }, 3) })
    await act(async () => { result.current!.applyServerUpdate({ what_text: 'stale' }, 1) })
    expect(result.current!.values.what_text).toBe('new')
  })
  it('merges partial updates (fields not sent keep their value)', async () => {
    const { result } = renderHook(() => useReportText(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <ReportTextProvider initialRev={0} initialValues={{ what_text: 'a', how_text: 'b' }}>{children}</ReportTextProvider>
      ),
    })
    await act(async () => { result.current!.applyServerUpdate({ what_text: 'A' }, 1) })
    expect(result.current!.values).toEqual({ what_text: 'A', how_text: 'b' })
  })
  it('a newer initialRev from the server (revalidate) replaces the state', () => {
    let rev = 1
    let what = 'one'
    const { result, rerender } = renderHook(() => useReportText(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <ReportTextProvider initialRev={rev} initialValues={{ what_text: what }}>{children}</ReportTextProvider>
      ),
    })
    rev = 5; what = 'five'
    rerender()
    expect(result.current!.rev).toBe(5)
    expect(result.current!.values.what_text).toBe('five')
  })
  it('carries the pending suggestion count', async () => {
    const { result } = renderHook(() => useReportText(), { wrapper: wrap(0) })
    await act(async () => { result.current!.setPendingCount(4) })
    expect(result.current!.pendingCount).toBe(4)
  })
  it('exposes ONE review cache per page, stable across updates (the panel de-duplicates paid checks through it)', async () => {
    const { result } = renderHook(() => useReportText(), { wrapper: wrap(1) })
    const first = result.current!.reviewCache
    expect(first.reviews).toBeInstanceOf(Map)
    expect(first.published).toBeInstanceOf(Map)
    await act(async () => { result.current!.applyServerUpdate({ what_text: 'n' }, 2) })
    await act(async () => { result.current!.setPendingCount(3) })
    expect(result.current!.reviewCache).toBe(first)
  })
})

describe('publishView ordering (3a Codex recheck R1 / R2)', () => {
  const ready = { status: 'ready', rev: 3, current: {}, items: [], checkedFields: 0, uncheckedFields: 0, paused: false } satisfies GrammarReviewView
  it('an older read never overwrites a newer one; a newer read does', () => {
    const c = newReviewCache()
    expect(publishView(c, 'k', 5, ready).accepted).toBe(true)
    expect(publishView(c, 'k', 3, { ...ready, paused: true }).accepted).toBe(false)
    expect(c.published.get('k')!.view).toBe(ready)
    expect(publishView(c, 'k', 7, { ...ready, paused: true }).accepted).toBe(true)
  })
  it('a denial sets the report-level latch WHATEVER its stamp, is stamped at arrival, and is never refused by ordering', () => {
    const c = newReviewCache()
    publishView(c, 'k', 9, ready)
    const r = publishView(c, 'k', 2, { status: 'hidden' })              // a read that started long ago
    expect(r.accepted).toBe(true)
    expect(c.denial).toMatchObject({ view: { status: 'hidden' }, key: 'k' })
    expect(c.denial!.seq).toBeGreaterThan(0)
    const first = c.denial!.seq
    publishView(c, 'other', 1, { status: 'ineligible' })                 // refreshed, newer stamp, new key
    expect(c.denial).toMatchObject({ view: { status: 'ineligible' }, key: 'other' })
    expect(c.denial!.seq).toBeGreaterThan(first)
  })
  it('while latched a ready READ that started before the latch is refused; one that started after clears it and publishes', () => {
    const c = newReviewCache()
    publishView(c, 'k', nextStamp(c), ready)                            // a read that started first
    publishView(c, 'k', nextStamp(c), { status: 'hidden' })             // a denial (its own stamp is taken on arrival)
    const at = c.denial!.seq
    const stale = publishView(c, 'k', at, { ...ready, paused: true })   // not newer than the latch
    expect(stale.accepted).toBe(false)
    expect(stale.entry).toBeUndefined()
    expect(c.denial).not.toBeNull()
    expect(c.published.get('k')!.view).toBe(ready)
    const fresh = publishView(c, 'k', at + 1, { ...ready, paused: true })
    expect(fresh.accepted).toBe(true)
    expect(c.denial).toBeNull()
    expect(c.published.get('k')!.view).toEqual({ ...ready, paused: true })
  })
  it('error / loading style results are not denials: nothing in the cache changes for an accepted ready view', () => {
    const c = newReviewCache()
    const p = Promise.resolve(ready)
    c.reviews.set('k', p)
    publishView(c, 'k', 2, ready)
    expect(c.reviews.get('k')).toBe(p)
  })
  it('a mutation reply never clears the latch (it still publishes under its key), and an earlier mutation never beats a later one that already arrived', () => {
    const c = newReviewCache()
    publishView(c, 'k', 2, { status: 'ineligible' })
    const latch = c.denial
    const r = publishView(c, 'k', 99, ready, 1)                          // arrives later, with a higher stamp
    expect(r.accepted).toBe(true)
    expect(c.published.get('k')!.view).toBe(ready)                       // the data is there for a later read to restore
    expect(c.denial).toBe(latch)                                         // … but the denial stands
    const d = newReviewCache()
    expect(publishView(d, 'k', 3, { ...ready, paused: true }, 2).accepted).toBe(true)    // the LATER mutation's reply arrives first
    expect(publishView(d, 'k', 4, ready, 1).accepted).toBe(false)                         // the earlier one's reply lands afterwards
    expect(publishView(d, 'x', 5, ready, 1).entry).toBeUndefined()                        // nothing published for that key: nothing to show
  })
})

describe('hadAccess (the page has been shown a ready view at least once)', () => {
  const ready = { status: 'ready', rev: 3, current: {}, items: [], checkedFields: 0, uncheckedFields: 0, paused: false } satisfies GrammarReviewView
  it('is false on a new cache', () => {
    expect(newReviewCache().hadAccess).toBe(false)
  })
  it('turns true when a ready READ is accepted', () => {
    const c = newReviewCache()
    publishView(c, 'k', nextStamp(c), ready)
    expect(c.hadAccess).toBe(true)
  })
  it('turns true when a ready MUTATION reply is accepted', () => {
    const c = newReviewCache()
    publishView(c, 'k', nextStamp(c), ready, 1)
    expect(c.hadAccess).toBe(true)
  })
  it('never goes back to false: a denial (any kind) leaves it true', () => {
    const c = newReviewCache()
    publishView(c, 'k', nextStamp(c), ready)
    for (const status of ['hidden', 'ineligible', 'not_configured'] as const) publishView(c, 'k', nextStamp(c), { status })
    expect(c.denial).not.toBeNull()
    expect(c.hadAccess).toBe(true)
  })
  it('a denial alone does not set it', () => {
    const c = newReviewCache()
    publishView(c, 'k', nextStamp(c), { status: 'hidden' })
    expect(c.hadAccess).toBe(false)
  })
  it('an error view is not a ready view (the panel never publishes it, and publishing one would not set it)', () => {
    const c = newReviewCache()
    publishView(c, 'k', nextStamp(c), { status: 'error', message: 'x' })
    expect(c.hadAccess).toBe(false)
  })
  it('a ready READ refused because it started before the latch does not set it', () => {
    const c = newReviewCache()
    const early = nextStamp(c)                                       // the read starts …
    publishView(c, 'k', nextStamp(c), { status: 'hidden' })          // … a denial lands first
    expect(publishView(c, 'k', early, ready).accepted).toBe(false)
    expect(c.hadAccess).toBe(false)
  })
  it('a ready read refused as older than a newer published one does not set it either', () => {
    const c = newReviewCache()
    c.published.set('k', { seq: 9, view: { ...ready, paused: true } })
    expect(publishView(c, 'k', 3, ready).accepted).toBe(false)
    expect(c.hadAccess).toBe(false)
  })
  it('a mutation reply refused (an earlier mutation behind a later one that already arrived) does not set it', () => {
    const c = newReviewCache()
    c.maxMut = 2
    expect(publishView(c, 'k', nextStamp(c), ready, 1).accepted).toBe(false)
    expect(c.hadAccess).toBe(false)
  })
})

describe('newReviewCache settled set', () => {
  it('starts with an empty WeakSet of settled review promises', () => {
    const c = newReviewCache()
    expect(c.settled).toBeInstanceOf(WeakSet)
    const p = Promise.resolve({ status: 'hidden' } as GrammarReviewView)
    expect(c.settled.has(p)).toBe(false)
  })
})
