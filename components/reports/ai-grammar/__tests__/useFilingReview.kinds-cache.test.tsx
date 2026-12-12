// components/reports/ai-grammar/__tests__/useFilingReview.kinds-cache.test.tsx
// The asymmetric kinds cache (final review Imp2), through the REAL filing-fetch module and the real hook: only `fetch` is
// stubbed. A cached Off proceeds at once and refreshes in the background; a cached On that has gone stale is re-read before
// anything is checked; a background refresh that flips the kind On takes effect on the next attempt.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, act } from '@testing-library/react'

const isOnline = vi.hoisted(() => vi.fn(() => true))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline }))
vi.mock('../FilingReviewStep', () => ({
  default: () => <div data-testid="step" />,
  FilingCheckingNotice: () => <div data-testid="checking" />,
}))

import { useFilingReview, type FilingReview } from '../useFilingReview'
import { fetchFilingKinds, resetFilingKindsCache, FILING_KINDS_TTL_MS } from '../filing-fetch'

const SEG = [{ field: 'rm_mic_concerns', label: 'Concerns', text: 'wala po konsern' }]
const ok = (body: unknown) => ({ ok: true, status: 200, redirected: false, json: async () => body }) as Response

let kindsReply: () => Promise<Response>
let kindsCalls = 0
let checkCalls = 0
const fetchMock = vi.fn(async (url: string) => {
  if (url === '/api/ai-grammar/filing-kinds') { kindsCalls += 1; return kindsReply() }
  checkCalls += 1
  return ok({ status: 'ready', items: [] })          // nothing to show: begin proceeds as soon as the check answers
})

let api!: FilingReview
function Host() {
  api = useFilingReview({ kind: 'inspection', surface: 'inspection-mcdo-submit' })
  return <>{api.step}</>
}
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
const settledNow = async <T,>(p: Promise<T>): Promise<{ done: boolean; value?: T }> => {
  let out: { done: boolean; value?: T } = { done: false }
  void p.then((value) => { out = { done: true, value } })
  await flush()
  return out
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockClear()
  resetFilingKindsCache()
  kindsCalls = 0; checkCalls = 0
  kindsReply = async () => ok({ kinds: [] })
  isOnline.mockReturnValue(true)
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

async function prime(kinds: string[]) {
  kindsReply = async () => ok({ kinds })
  await act(async () => { await fetchFilingKinds() })
}

describe('asymmetric kinds cache (final review Imp2)', () => {
  // MUTATION: delete the cachedFilingKindOff() line in begin's run() → begin waits on the stalled kinds read (not settled).
  it('a cached Off — even past the TTL — proceeds at once with NO wait on the network, and refreshes in the background', async () => {
    await prime([])
    render(<Host />)
    await flush()
    vi.advanceTimersByTime(FILING_KINDS_TTL_MS + 1)                // stale
    kindsReply = () => new Promise(() => {})                          // the refresh stalls: nothing may wait on it
    const before = kindsCalls
    const r = await settledNow(api.begin({ context: {}, segments: SEG }))
    expect(r).toEqual({ done: true, value: { status: 'proceed', grammar: null, ran: false } })
    expect(kindsCalls).toBe(before + 1)                               // the background refresh went out
    expect(checkCalls).toBe(0)                                        // never call while Off
  })
  // MUTATION: drop the TTL test in fetchFilingKinds (serve any cached answer) → the stale On is trusted and the check is called.
  it('a cached On that has gone stale is RE-READ before anything is checked (a kind switched Off is never called)', async () => {
    await prime(['inspection'])
    render(<Host />)
    await flush()
    vi.advanceTimersByTime(FILING_KINDS_TTL_MS + 1)
    kindsReply = async () => ok({ kinds: [] })                       // switched Off since
    const before = kindsCalls
    const r = await settledNow(api.begin({ context: {}, segments: SEG }))
    expect(r.value).toEqual({ status: 'proceed', grammar: null, ran: false })
    expect(kindsCalls).toBe(before + 1)
    expect(checkCalls).toBe(0)
  })
  // MUTATION: make cachedFilingKindOff return true for any cached answer (drop `kinds.has(kind)`) → a cached On is skipped, no check.
  it('a cached On that has gone stale and is still On goes on to check, after the re-read', async () => {
    await prime(['inspection'])
    render(<Host />)
    await flush()
    vi.advanceTimersByTime(FILING_KINDS_TTL_MS + 1)
    const before = kindsCalls
    await settledNow(api.begin({ context: {}, segments: SEG }))
    expect(kindsCalls).toBe(before + 1)
    expect(checkCalls).toBe(1)
  })
  // MUTATION: skip the background refresh in cachedFilingKindOff → the cache stays Off and the second attempt never checks.
  it('a background refresh that flips the kind On takes effect on the NEXT attempt', async () => {
    await prime([])
    render(<Host />)
    await flush()
    vi.advanceTimersByTime(FILING_KINDS_TTL_MS + 1)
    kindsReply = async () => ok({ kinds: ['inspection'] })            // the owner switched it On
    const first = await settledNow(api.begin({ context: {}, segments: SEG }))
    expect(first.value).toEqual({ status: 'proceed', grammar: null, ran: false })   // this attempt: no step, no wait
    expect(checkCalls).toBe(0)
    await flush()                                                     // the refresh lands
    await settledNow(api.begin({ context: {}, segments: SEG }))
    expect(checkCalls).toBe(1)                                        // next attempt: checked
  })
  it('no cached answer waits for the read', async () => {
    kindsReply = async () => ok({ kinds: ['inspection'] })
    render(<Host />)
    await settledNow(api.begin({ context: {}, segments: SEG }))
    expect(checkCalls).toBe(1)
  })
})
