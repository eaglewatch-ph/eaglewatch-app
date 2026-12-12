// components/reports/ai-grammar/__tests__/useFilingReview.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { StrictMode } from 'react'
import { render, act } from '@testing-library/react'

const fetchFilingCheck = vi.hoisted(() => vi.fn())
const fetchFilingKinds = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const captureExceptionLazy = vi.hoisted(() => vi.fn())
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ captureExceptionLazy }))
vi.mock('../filing-fetch', () => ({ fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff: () => false }))   // the asymmetric cache has its own test (useFilingReview.kinds-cache.test.tsx)
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline }))
// The real step has its own tests (Task 4); here it is a probe exposing the callbacks.
type StepProps = { items: { checkId: string; key: string }[]; onFinish: (c: Record<string, { choice: 'use' | 'keep' }>) => void; onSkip: () => void; onBack: () => void }
let stepProps: StepProps | null = null
vi.mock('../FilingReviewStep', () => ({
  default: (p: StepProps) => { stepProps = p; return <div data-testid="step" /> },
  FilingCheckingNotice: ({ onSkip }: { onSkip: () => void }) => <button data-testid="checking" onClick={onSkip}>skip check</button>,
}))

import { useFilingReview, fileWithReview, raceAbort, FILING_STEP_TIMEOUT_MS, type FilingReview } from '../useFilingReview'

const K1 = '11111111-1111-4111-8111-111111111111'
const K2 = '22222222-2222-4222-8222-222222222222'
const item = (checkId: string, field: string, original: string, suggested: string) => ({ checkId, field, original, suggested, categories: ['grammar'], drift: [] })
const READY = { status: 'ready', items: [item(K1, 'rm_mic_concerns', 'wala po konsern', 'No concerns.')] }
const A = { field: 'rm_mic_concerns', label: 'RM/MIC concerns', text: 'wala po konsern' }
const B = { field: 'sa_recommendation', label: 'SA recommendation', text: 'ok naman po' }
const SEG = [A]
const CTX = {}

let api!: FilingReview
function Host({ kind = 'inspection', enabled = true }: { kind?: 'inspection' | 'ci'; enabled?: boolean }) {
  api = useFilingReview({ kind, surface: kind === 'ci' ? 'ci-submit' : 'inspection-mcdo-submit', enabled })
  return <>{api.step}</>
}
const flush = () => act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve() })
const begin = (segments = SEG) => api.begin({ context: CTX, segments })
const never = (_i: unknown, s: AbortSignal) => new Promise((_r, rej) => s.addEventListener('abort', () => rej(new Error('aborted'))))

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  stepProps = null
  isOnline.mockReturnValue(true)
  fetchFilingKinds.mockResolvedValue(new Set(['inspection']))
  fetchFilingCheck.mockResolvedValue(READY)
})
afterEach(() => { vi.useRealTimers() })

describe('auto-skips: the save is never blocked (Review Focus 1)', () => {
  it('no segments ⇒ proceed with no grammar and NO kinds read, token or fetch', async () => {
    render(<Host />)
    fetchFilingKinds.mockClear()
    const uuid = vi.spyOn(crypto, 'randomUUID')
    expect(await begin([])).toEqual({ status: 'proceed', grammar: null, ran: false })
    expect(fetchFilingKinds).not.toHaveBeenCalled()
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(uuid).not.toHaveBeenCalled()
  })
  it('a kind that is Off makes NO check request and mints no token', async () => {
    fetchFilingKinds.mockResolvedValue(new Set(['ci']))
    render(<Host />)
    const uuid = vi.spyOn(crypto, 'randomUUID')
    const p = begin(); await flush()
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: false })
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(uuid).not.toHaveBeenCalled()
  })
  it('offline ⇒ proceed before any check', async () => {
    isOnline.mockReturnValue(false)
    render(<Host />)
    expect(await begin()).toEqual({ status: 'proceed', grammar: null, ran: false })
    expect(fetchFilingCheck).not.toHaveBeenCalled()
  })
  it.each(['hidden', 'paused', 'not_configured', 'limited', 'error'])('a %s status ⇒ proceed with no grammar', async (status) => {
    fetchFilingCheck.mockResolvedValue({ status })
    render(<Host />)
    const p = begin(); await flush()
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: true })
    expect(stepProps).toBeNull()
  })
  it('a rejected fetch (network, redirect, deploy) ⇒ proceed with no grammar', async () => {
    fetchFilingCheck.mockRejectedValue(new TypeError('network'))
    render(<Host />)
    const p = begin(); await flush()
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: true })
  })
  it('15 s budget: a check that never answers is aborted and the save proceeds', async () => {
    let signal!: AbortSignal
    fetchFilingCheck.mockImplementation((_i: unknown, s: AbortSignal) => { signal = s; return never(_i, s) })
    render(<Host />)
    const p = begin(); await flush()
    expect(signal.aborted).toBe(false)
    await act(async () => { vi.advanceTimersByTime(FILING_STEP_TIMEOUT_MS) })
    expect(signal.aborted).toBe(true)
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: true })
  })
  it('a stalled kinds read is inside the same 15 s budget, sends nothing, and remembers nothing (a later attempt still checks)', async () => {
    render(<Host />)
    fetchFilingKinds.mockReturnValueOnce(new Promise(() => {}))    // AFTER render: the mount prefetch already consumed its call
    const p = begin(); await flush()
    await act(async () => { vi.advanceTimersByTime(FILING_STEP_TIMEOUT_MS) })
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: false })
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    const p2 = begin(); await flush()                       // the read recovered; nothing was marked uncertain
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
    await act(async () => { stepProps!.onSkip() }); await p2
  })
  it('every suggestion unchanged (suggested === original) ⇒ no step, no decisions', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [item(K1, 'rm_mic_concerns', 'wala po konsern', 'wala po konsern')] })
    render(<Host />)
    const p = begin(); await flush()
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: true })
    expect(stepProps).toBeNull()
  })
})

describe('additions beyond the brief', () => {
  // MUTATION: drop the `!enabled ||` guard in begin() -> red.
  it('enabled=false ⇒ proceed with no grammar and no kinds read, token or fetch', async () => {
    render(<Host enabled={false} />)
    expect(fetchFilingKinds).not.toHaveBeenCalled()      // the mount prefetch is off too
    expect(await begin()).toEqual({ status: 'proceed', grammar: null, ran: false })
    expect(fetchFilingKinds).not.toHaveBeenCalled()
    expect(fetchFilingCheck).not.toHaveBeenCalled()
  })
  // MUTATION: wrap fetchFilingCheck WITHOUT raceAbort (pass the bare call to await) -> red (p never settles on abort).
  it('cancel() frees the host promptly even when the fetch ignores the abort signal', async () => {
    fetchFilingCheck.mockImplementationOnce(() => new Promise(() => {}))   // never settles, never listens to the signal
    render(<Host />)
    const p = begin(); await flush()
    await act(async () => { api.cancel() })
    expect(await p).toEqual({ status: 'cancelled' })
  })
  // MUTATION: return outcomeFromMemory() from the non-ready branch (instead of PROCEED_NONE) -> red.
  it('a NON-READY status files with NO grammar fields even when another segment has a remembered decision', async () => {
    render(<Host />)
    let p = begin([A]); await flush()
    await act(async () => { stepProps!.onFinish({ [K1]: { choice: 'use' } }) }); await p
    fetchFilingCheck.mockResolvedValueOnce({ status: 'limited' })
    p = begin([A, B]); await flush()
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: true })
    const again = await begin([A, B])      // B is now uncertain (not re-sent); A's decision is still remembered
    expect(fetchFilingCheck).toHaveBeenCalledTimes(2)
    expect(again).toMatchObject({ grammar: { decisions: [{ checkId: K1, finalText: 'No concerns.' }] } })
  })
  // MUTATION: delete the `if (!current()) return cancelled` after the check await -> red (a late step would open after cancel).
  it('a cancel that lands between the check resolving and the hook continuing shows no late step', async () => {
    let resolveCheck!: (v: unknown) => void
    fetchFilingCheck.mockImplementationOnce(() => new Promise((r) => { resolveCheck = r }))
    const { queryByTestId } = render(<Host />)
    const p = begin(); await flush()
    await act(async () => { resolveCheck(READY); queueMicrotask(() => api.cancel()) })
    expect(await p).toEqual({ status: 'cancelled' })
    expect(queryByTestId('step')).toBeNull()
  })
  // MUTATION: make the toShow.length===0 branch return PROCEED_NONE instead of outcomeFromMemory() -> red.
  it('a normal completion where the NEW text yields nothing to show still returns the earlier decision (it is not an auto-skip)', async () => {
    const { queryByTestId } = render(<Host />)
    const p1 = begin([A]); await flush()
    await act(async () => { stepProps!.onFinish({ [K1]: { choice: 'use' } }) }); await p1
    fetchFilingCheck.mockResolvedValueOnce({ status: 'ready', items: [item(K2, 'sa_recommendation', 'ok naman po', 'ok naman po')] })
    const p2 = begin([A, B]); await flush()
    expect(await p2).toMatchObject({ status: 'proceed', ran: true, grammar: { decisions: [{ checkId: K1, finalText: 'No concerns.' }] } })
    expect(queryByTestId('step')).toBeNull()
  })
})

describe('the step', () => {
  it('Use ⇒ proceed with the token, the decisions and the change; the wire request carries no label', async () => {
    render(<Host />)
    const p = begin(); await flush()
    const sent = fetchFilingCheck.mock.calls[0][0]
    expect(sent).toMatchObject({ kind: 'inspection', surface: 'inspection-mcdo-submit', context: {}, segments: [{ field: 'rm_mic_concerns', text: 'wala po konsern' }] })
    expect(sent.segments[0]).not.toHaveProperty('label')
    expect(sent.filingToken).toMatch(/^[0-9a-f-]{36}$/)
    await act(async () => { stepProps!.onFinish({ [K1]: { choice: 'use' } }) })
    expect(await p).toMatchObject({ status: 'proceed', ran: true, grammar: { token: sent.filingToken, decisions: [{ checkId: K1, finalText: 'No concerns.' }] } })
  })
  it('Skip ⇒ keep-mine decisions for EVERY shown item (owner decision 3)', async () => {
    render(<Host />)
    const p = begin(); await flush()
    await act(async () => { stepProps!.onSkip() })
    expect(await p).toMatchObject({ status: 'proceed', ran: true, grammar: { decisions: [{ checkId: K1, finalText: 'wala po konsern' }], changes: [] } })
  })
  it('Back ⇒ cancelled; submitting the SAME text again re-shows the step with NO second check', async () => {
    render(<Host />)
    let p = begin(); await flush()
    await act(async () => { stepProps!.onBack() })
    expect(await p).toEqual({ status: 'cancelled' })
    p = begin(); await flush()
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
    expect(stepProps).not.toBeNull()
    await act(async () => { stepProps!.onSkip() }); await p
  })
})

describe('per-submission memory: one paid check per attempt (Review Focus 2, F3)', () => {
  it('a second begin while the first is open is BUSY and fetches nothing; StrictMode makes one check', async () => {
    render(<StrictMode><Host /></StrictMode>)
    const first = begin(); await flush()
    expect(await begin()).toEqual({ status: 'busy' })
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
    await act(async () => { stepProps!.onSkip() }); await first
  })
  it('timeout → failed save → retry of the SAME text ⇒ exactly ONE check call in total', async () => {
    fetchFilingCheck.mockImplementation(never)
    render(<Host />)
    const p = begin(); await flush()
    await act(async () => { vi.advanceTimersByTime(FILING_STEP_TIMEOUT_MS) })
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: true })
    expect(await begin()).toEqual({ status: 'proceed', grammar: null, ran: true })   // the retry: no second paid call
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
  })
  it('timeout → retry with ONE OTHER field changed ⇒ a check with ONLY that segment, under the same token', async () => {
    fetchFilingCheck.mockImplementationOnce(never)
    render(<Host />)
    const p = begin([A, B]); await flush()
    await act(async () => { vi.advanceTimersByTime(FILING_STEP_TIMEOUT_MS) })
    await p
    const t1 = fetchFilingCheck.mock.calls[0][0].filingToken
    fetchFilingCheck.mockResolvedValueOnce({ status: 'ready', items: [item(K2, 'sa_recommendation', 'ok naman po talaga', 'It is fine.')] })
    const p2 = begin([A, { ...B, text: 'ok naman po talaga' }]); await flush()
    expect(fetchFilingCheck).toHaveBeenCalledTimes(2)
    const second = fetchFilingCheck.mock.calls[1][0]
    expect(second.segments).toEqual([{ field: 'sa_recommendation', text: 'ok naman po talaga' }])
    expect(second.filingToken).toBe(t1)
    await act(async () => { stepProps!.onSkip() }); await p2
  })
  it('the writer skipping the running check also makes that text uncertain (no re-check on retry)', async () => {
    fetchFilingCheck.mockImplementation(never)
    const { getByTestId } = render(<Host />)
    const p = begin(); await flush()
    await act(async () => { getByTestId('checking').click() })
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: true })
    expect(await begin()).toEqual({ status: 'proceed', grammar: null, ran: true })
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
  })
  it('a non-ready status is remembered as uncertain too (no automatic second call)', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'limited' })
    render(<Host />)
    let p = begin(); await flush(); await p
    p = begin(); await flush(); await p
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
  })
  it('A → B → A: a failed-save retry that restores EARLIER text never triggers a third check (R2)', async () => {
    fetchFilingCheck.mockImplementation(never)
    render(<Host />)
    const A2 = { ...A, text: 'wala po talagang konsern' }
    let p = begin([A]); await flush()
    await act(async () => { vi.advanceTimersByTime(FILING_STEP_TIMEOUT_MS) }); await p      // A: sent, timed out → uncertain
    p = begin([A2]); await flush()
    await act(async () => { vi.advanceTimersByTime(FILING_STEP_TIMEOUT_MS) }); await p      // B: sent, timed out → uncertain
    expect(fetchFilingCheck).toHaveBeenCalledTimes(2)
    expect(await begin([A])).toEqual({ status: 'proceed', grammar: null, ran: true })                   // A again: remembered, NOT re-sent
    expect(fetchFilingCheck).toHaveBeenCalledTimes(2)
  })
  it('an auto-skip files with NO grammar fields even when another segment has a remembered decision; the memory survives for a later eligible retry (recheck 2, item 3)', async () => {
    render(<Host />)
    fetchFilingCheck.mockResolvedValueOnce(READY)
    let p = begin([A]); await flush()
    await act(async () => { stepProps!.onFinish({ [K1]: { choice: 'use' } }) }); await p          // A decided (Use) — then the save fails
    fetchFilingCheck.mockRejectedValueOnce(new TypeError('network'))               // B is new text and its check fails
    p = begin([A, B]); await flush()
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: true })                   // auto-skip ⇒ no grammar fields at all
    expect(fetchFilingCheck).toHaveBeenCalledTimes(2)
    const again = await begin([A, B])                                               // later eligible retry: B is uncertain (not re-sent), A still remembered
    expect(fetchFilingCheck).toHaveBeenCalledTimes(2)
    expect(again).toMatchObject({ status: 'proceed', ran: true, grammar: { decisions: [{ checkId: K1, finalText: 'No concerns.' }] } })
  })
  it('a `clean` answer is remembered: unchanged text is never sent again', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    render(<Host />)
    let p = begin(); await flush(); await p
    p = begin(); await flush(); await p
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
  })
  it('retry after a failed save returns the SAME decisions with no fetch and no step', async () => {
    render(<Host />)
    const p = begin(); await flush()
    await act(async () => { stepProps!.onFinish({ [K1]: { choice: 'use' } }) })
    const first = await p
    const again = await begin()
    expect(again).toEqual(first)
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
  })
  it('a retry with another field changed keeps the earlier decision AND adds the new one (same token)', async () => {
    render(<Host />)
    fetchFilingCheck.mockResolvedValueOnce(READY)
    const p1 = begin([A]); await flush()
    await act(async () => { stepProps!.onFinish({ [K1]: { choice: 'use' } }) }); await p1
    fetchFilingCheck.mockResolvedValueOnce({ status: 'ready', items: [item(K2, 'sa_recommendation', 'ok naman po', 'It is fine.')] })
    const p2 = begin([A, B]); await flush()
    expect(fetchFilingCheck.mock.calls[1][0].segments).toEqual([{ field: 'sa_recommendation', text: 'ok naman po' }])
    expect(stepProps!.items.map((i) => i.checkId)).toEqual([K2])      // only the NEW suggestion is shown
    await act(async () => { stepProps!.onFinish({ [K2]: { choice: 'keep' } }) })
    const out = await p2
    expect(out).toMatchObject({ status: 'proceed', ran: true, grammar: { decisions: [{ checkId: K1, finalText: 'No concerns.' }, { checkId: K2, finalText: 'ok naman po' }] } })
  })
  it('edited text for a previously DECIDED segment is new text: it is checked again', async () => {
    render(<Host />)
    const p1 = begin([A]); await flush()
    await act(async () => { stepProps!.onSkip() }); await p1
    fetchFilingCheck.mockResolvedValueOnce({ status: 'ready', items: [] })
    const p2 = begin([{ ...A, text: 'wala po talagang konsern' }]); await flush(); await p2
    expect(fetchFilingCheck).toHaveBeenCalledTimes(2)
  })
  it('reset() forgets everything: the same text is checked again under a NEW token', async () => {
    render(<Host />)
    let p = begin(); await flush(); await act(async () => { stepProps!.onSkip() }); await p
    const t1 = fetchFilingCheck.mock.calls[0][0].filingToken
    await act(async () => { api.reset() })
    p = begin(); await flush()
    expect(fetchFilingCheck).toHaveBeenCalledTimes(2)
    expect(fetchFilingCheck.mock.calls[1][0].filingToken).not.toBe(t1)
    await act(async () => { stepProps!.onSkip() }); await p
  })
})

describe('kinds are consulted on every attempt (F5)', () => {
  it('a kind switched Off after the first attempt is honoured by the next one — even for text that already has decisions', async () => {
    render(<Host />)
    let p = begin(); await flush(); await act(async () => { stepProps!.onSkip() }); await p
    fetchFilingKinds.mockResolvedValue(new Set())          // the helper's TTL expired and the switch is now Off
    fetchFilingCheck.mockClear()
    p = begin([A, B]); await flush()
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: false })   // unavailable ⇒ no grammar fields at all (R4)
    expect(fetchFilingCheck).not.toHaveBeenCalled()
  })
  it('Back → offline: unavailability beats a remembered suggestion — no step reopens, the save proceeds without grammar fields (R4)', async () => {
    const { queryByTestId } = render(<Host />)
    let p = begin(); await flush()
    await act(async () => { stepProps!.onBack() }); await p
    isOnline.mockReturnValue(false)
    p = begin(); await flush()
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: false })
    expect(queryByTestId('step')).toBeNull()
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
  })
  it('Back → the switch is turned Off after the TTL: no step reopens, no grammar fields (R4)', async () => {
    const { queryByTestId } = render(<Host />)
    let p = begin(); await flush()
    await act(async () => { stepProps!.onBack() }); await p
    fetchFilingKinds.mockResolvedValue(new Set())
    p = begin(); await flush()
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: false })
    expect(queryByTestId('step')).toBeNull()
  })
  it('an initial failed kinds read does not disable checks for the life of the form', async () => {
    fetchFilingKinds.mockResolvedValueOnce(new Set())      // the mount prefetch failed (the helper answers an empty set)
    fetchFilingKinds.mockResolvedValueOnce(new Set())      // …and so does the first attempt
    render(<Host />)
    expect(await begin()).toEqual({ status: 'proceed', grammar: null, ran: false })
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    fetchFilingKinds.mockResolvedValue(new Set(['inspection']))   // recovered
    const p = begin(); await flush()
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
    await act(async () => { stepProps!.onSkip() }); await p
  })
})

describe('cancel and unmount', () => {
  it('cancel() while checking aborts the fetch, resolves cancelled, shows no late step, and forgets the filing (new token next time)', async () => {
    let resolveCheck!: (v: unknown) => void
    let signal!: AbortSignal
    fetchFilingCheck.mockImplementationOnce((_i: unknown, s: AbortSignal) => { signal = s; return new Promise((r) => { resolveCheck = r }) })
    render(<Host />)
    const p = begin(); await flush()
    const t1 = fetchFilingCheck.mock.calls[0][0].filingToken
    await act(async () => { api.cancel() })
    expect(signal.aborted).toBe(true)
    resolveCheck(READY); await flush()
    expect(await p).toEqual({ status: 'cancelled' })
    expect(stepProps).toBeNull()
    const p2 = begin(); await flush()
    expect(fetchFilingCheck.mock.calls[1][0].filingToken).not.toBe(t1)
    await act(async () => { stepProps!.onSkip() }); await p2
  })
  it('unmounting while the step is open resolves cancelled (a closed sheet must not save)', async () => {
    const { unmount } = render(<Host />)
    const p = begin(); await flush()
    unmount()
    expect(await p).toEqual({ status: 'cancelled' })
  })
})

describe('fileWithReview', () => {
  it('writes the grammar fields into the FormData only when the writer decided', async () => {
    render(<Host />)
    const fd = new FormData(); fd.set('rm_mic_concerns', 'wala po konsern')
    const p = fileWithReview(api, { fd, context: CTX, segments: () => SEG }); await flush()
    await act(async () => { stepProps!.onFinish({ [K1]: { choice: 'use' } }) })
    expect(await p).toBe('proceed')
    expect(fd.get('rm_mic_concerns')).toBe('No concerns.')
    expect(fd.get('__grammar_token')).toBeTruthy()
    expect(JSON.parse(String(fd.get('__grammar_decisions')))).toEqual([{ checkId: K1, finalText: 'No concerns.' }])
  })
  it('an auto-skip leaves the FormData untouched — no grammar fields at all', async () => {
    isOnline.mockReturnValue(false)
    render(<Host />)
    const fd = new FormData(); fd.set('rm_mic_concerns', 'wala po konsern')
    expect(await fileWithReview(api, { fd, context: CTX, segments: () => SEG })).toBe('proceed')
    expect([...fd.keys()]).toEqual(['rm_mic_concerns'])
  })
})

describe('the form is only given up for a check that will really be sent (fix round 1)', () => {
  const deferredKinds = () => {
    let resolve!: (v: Set<string>) => void
    const p = new Promise<Set<string>>((r) => { resolve = r })
    fetchFilingKinds.mockReturnValue(p)
    return resolve
  }
  // MUTATION: call setPhaseSafe('checking') before the kinds read again -> `active` is true while the read is pending, red.
  it('a pending kinds read shows nothing: the host form stays up (active=false, no checking notice) and an Off answer proceeds with ran=false', async () => {
    const resolve = deferredKinds()
    const { queryByTestId } = render(<Host />)
    const p = begin(); await flush()
    expect(api.active).toBe(false)
    expect(queryByTestId('checking')).toBeNull()
    await act(async () => { resolve(new Set()) })
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: false })
    expect(api.active).toBe(false)
    expect(fetchFilingCheck).not.toHaveBeenCalled()
  })
  // MUTATION: never set 'checking' (or set it after the check resolves) -> the notice never shows while the check runs, red.
  it('once the kind is known to be On the checking notice appears for the real check', async () => {
    const resolve = deferredKinds()
    let answer!: (v: unknown) => void
    fetchFilingCheck.mockImplementation(() => new Promise((r) => { answer = r }))
    const { queryByTestId } = render(<Host />)
    const p = begin(); await flush()
    expect(queryByTestId('checking')).toBeNull()
    await act(async () => { resolve(new Set(['inspection'])) }); await flush()
    expect(queryByTestId('checking')).not.toBeNull()
    expect(api.active).toBe(true)
    await act(async () => { answer({ status: 'ready', items: [] }) })
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: true })
  })
  // MUTATION: return PROCEED_RAN_NONE from the kinds-read catch -> red.
  it('a failed kinds read (rejected) is not a check: ran=false', async () => {
    render(<Host />)
    fetchFilingKinds.mockRejectedValueOnce(new Error('network'))
    const p = begin(); await flush()
    expect(await p).toEqual({ status: 'proceed', grammar: null, ran: false })
    expect(fetchFilingCheck).not.toHaveBeenCalled()
  })
  // MUTATION: make markApplied a no-op -> the text is sent for checking, red. Drop the persistedForm normalisation -> the padded text is sent, red.
  it('markApplied: text with no known decision is remembered as clean (never sent in this submission); reset() forgets it', async () => {
    render(<Host />)
    await act(async () => { api.markApplied({ field: 'rm_mic_concerns', text: '  wala po konsern  ' }) })   // trim field: persisted form equals A.text
    expect(await begin([A])).toEqual({ status: 'proceed', grammar: null, ran: true })
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    await act(async () => { api.reset() })
    const p = begin([A]); await flush()
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
    await act(async () => { stepProps!.onSkip() }); await p
  })
  // MUTATION: make markApplied store 'clean' even when a decision matches -> the retry carries no decision, red; skip it -> a second check is paid, red.
  it('markApplied: an applied decision is carried forward — no new check, and the retry grammar re-sends the SAME decision under the SAME token', async () => {
    render(<Host />)
    let p = begin(); await flush()
    const token = fetchFilingCheck.mock.calls[0][0].filingToken
    await act(async () => { stepProps!.onFinish({ [K1]: { choice: 'use' } }) })
    expect(await p).toMatchObject({ grammar: { changes: [{ original: 'wala po konsern', final: 'No concerns.' }] } })
    // the host wrote "No concerns." inside a submit that then failed; the field now holds it
    await act(async () => { api.markApplied({ field: 'rm_mic_concerns', text: 'No concerns.' }) })
    fetchFilingCheck.mockClear()
    p = begin([{ ...A, text: 'No concerns.' }]); await flush()
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(await p).toMatchObject({ status: 'proceed', ran: true, grammar: { token, decisions: [{ checkId: K1, finalText: 'No concerns.' }] } })
  })
})

describe('hardening: ANY throw resolves proceed(null) and never leaves the host busy (final review)', () => {
  // MUTATION: drop the run().catch(...) in begin → begin REJECTS and the second begin stays 'busy'; drop its captureExceptionLazy call → the Sentry assertion goes red.
  it('a throw outside run()\'s own try (the online probe) resolves proceed(null), and the next attempt is not busy', async () => {
    render(<Host />)
    isOnline.mockImplementationOnce(() => { throw new Error('boom') })
    await expect(begin()).resolves.toEqual({ status: 'proceed', grammar: null, ran: false })
    // fail-open, but never silent: the unexpected throw reaches Sentry as a warning tagged with where it happened
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
    expect(captureExceptionLazy).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }), { level: 'warning', tags: expect.objectContaining({ ai_grammar_filing: 'begin' }) })
    const next = begin(); await flush()
    expect(stepProps).not.toBeNull()                                 // a fresh attempt runs normally — nothing stuck in flight
    await act(async () => { stepProps!.onFinish({ [K1]: { choice: 'use' } }) })
    expect((await next).status).toBe('proceed')
  })
  // MUTATION: drop the try/catch around the settle callback's body → the click throws and begin never resolves.
  it('a throw while turning the writer\'s click into decisions (gap b) resolves proceed(null) and closes the step', async () => {
    const { container } = render(<Host />)
    const p = begin(); await flush()
    const exploding = new Proxy({}, { get: () => { throw new Error('boom') } }) as Record<string, { choice: 'use' }>
    await act(async () => { stepProps!.onFinish(exploding) })
    await expect(p).resolves.toEqual({ status: 'proceed', grammar: null, ran: false })
    await flush()
    expect(container.querySelector('[data-testid="step"]')).toBeNull()
  })
  // MUTATION: call args.segments() OUTSIDE fileWithReview's try → the throw rejects fileWithReview; drop the captureExceptionLazy call in its catch → the Sentry assertion goes red.
  it('fileWithReview: a throwing segments THUNK (gap a) resolves proceed with no grammar fields and never calls begin', async () => {
    render(<Host />)
    fetchFilingKinds.mockClear()
    const fd = new FormData(); fd.set('rm_mic_concerns', 'wala po konsern')
    await expect(fileWithReview(api, { fd, context: CTX, segments: () => { throw new Error('boom') } })).resolves.toBe('proceed')
    expect([...fd.keys()]).toEqual(['rm_mic_concerns'])
    expect(fetchFilingKinds).not.toHaveBeenCalled()
    expect(captureExceptionLazy).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }), { level: 'warning', tags: { ai_grammar_filing: 'file_with_review' } })
  })
  // MUTATION: make begin itself throw (or reject) without fileWithReview's catch → fileWithReview rejects.
  it('fileWithReview: a rejecting begin resolves proceed and strips any half-written grammar field', async () => {
    const fd = new FormData(); fd.set('__grammar_token', 'stale')
    const broken = { begin: () => Promise.reject(new Error('boom')) } as unknown as FilingReview
    await expect(fileWithReview(broken, { fd, context: CTX, segments: () => SEG })).resolves.toBe('proceed')
    expect(fd.has('__grammar_token')).toBe(false)
    expect(captureExceptionLazy).toHaveBeenCalledWith(expect.objectContaining({ message: 'boom' }), { level: 'warning', tags: { ai_grammar_filing: 'file_with_review' } })
  })
  // MUTATION: remove p.catch(() => {}) from raceAbort's already-aborted path → an unhandled rejection is reported.
  it('raceAbort on an already-aborted signal handles the raced promise (no unhandled rejection)', async () => {
    vi.useRealTimers()
    const seen: unknown[] = []
    const onUnhandled = (e: unknown) => { seen.push(e) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const ctl = new AbortController(); ctl.abort()
      let rejectLater!: (e: Error) => void
      const inner = new Promise<never>((_r, rej) => { rejectLater = rej })
      await expect(raceAbort(inner, ctl.signal)).rejects.toThrow('aborted')
      rejectLater(new Error('late failure'))
      await new Promise((r) => setTimeout(r, 20))
      expect(seen).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
