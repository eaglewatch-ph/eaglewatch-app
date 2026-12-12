import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

const resubmitGuardUIR = vi.hoisted(() => vi.fn())
const fetchFilingCheck = vi.hoisted(() => vi.fn())
const fetchFilingKinds = vi.hoisted(() => vi.fn())
vi.mock('../../actions', () => ({ resubmitGuardUIR }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({
  fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff: () => false,
}))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => true }))
vi.mock('@/components/reports/IncidentClassificationSelect', () => ({ default: () => null }))
// The form's OWN native draft is not under test (it excludes the narrative fields); the narrative draft uses the REAL localStorage layer.
vi.mock('@/lib/forms/use-native-draft', () => ({ useNativeDraft: () => ({ restoredAt: null, discard: () => {}, clear: () => {}, flush: () => {} }) }))

import GuardUirReviseForm from '../GuardUirReviseForm'
import { readDraft } from '@/lib/forms/draft-storage'

// Task 10a regression: the shared narrative form's behaviour on THIS consumer — the only one with a stored narrative draft.
const STORE_KEY = 'ew:draft:v1:guard-uir-revise:u1:uir-1:narrative'   // draftKey('guard-uir-revise', userId, uir.id) + ':narrative'
const base = {
  id: 'uir-1', narrative_rev: 1, incident_date: '2026-10-01T02:00:00Z', risk_category: 'green', incident_type: 'Tardiness',
  agency_notified: false, guard_controllable: false,
  who_text: 'A who', what_text: 'A what', when_text: '10pm', where_text: 'lobby', why_text: 'B why', how_text: 'nag roving', actions_taken: null,
}
type Uir = typeof base
const view = (u: Uir) => <GuardUirReviseForm uir={u as never} userId="u1" />
const el = (n: string) => document.querySelector<HTMLTextAreaElement>(`textarea[name="${n}"]`)!
const hidden = (n: string) => document.querySelector<HTMLInputElement>(`input[name="${n}"]`)!
const type = (n: string, value: string) => fireEvent.input(el(n), { target: { value } })

beforeEach(() => {
  vi.useFakeTimers(); localStorage.clear(); resubmitGuardUIR.mockReset(); fetchFilingCheck.mockReset()
  fetchFilingKinds.mockReset(); fetchFilingKinds.mockResolvedValue(new Set())   // kind off: the filing step proceeds straight to the save
})
afterEach(() => vi.useRealTimers())

describe('GuardUirReviseForm on the shared narrative form (10a)', () => {
  // MUTATION: make adopt() refuse a clean advance (drop `setSnapshot(next)` in narrative-form.tsx) -> red
  it('(i) clean adopt: a newer rev with no typing lands in the field and the bases', () => {
    const { rerender } = render(view(base))
    rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what' }))
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__base_what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  // MUTATION: adopt clean fields (WHY) while a conflict holds the update -> red
  it('(ii) a dirty changed field holds the WHOLE update: the other changed field and the rev stay put, notice shown', () => {
    const { rerender } = render(view(base))
    type('what_text', 'my edit')
    rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what', why_text: 'AI why' }))
    expect(el('what_text').value).toBe('my edit')
    expect(el('why_text').value).toBe('B why')
    expect(hidden('__narrative_rev').value).toBe('1')
    expect(hidden('__base_why_text').value).toBe('B why')
    expect(screen.getByRole('button', { name: /Reload WHAT/ })).toBeTruthy()
  })
  // MUTATION: make reloadConflicts skip adopt(next) -> red
  it('(iii) Reload advances every field and the rev together', () => {
    const { rerender } = render(view(base))
    type('what_text', 'my edit')
    rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what', why_text: 'AI why' }))
    fireEvent.click(screen.getByRole('button', { name: /Reload WHAT/ }))
    expect(el('what_text').value).toBe('AI what')
    expect(el('why_text').value).toBe('AI why')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  // MUTATION: make field().onInput add to dirty unconditionally -> red
  it('(iv) newline-equivalent input (server CRLF, textarea LF) raises no conflict', () => {
    const crlf = { ...base, what_text: 'a\r\nb' }
    const { rerender } = render(view(crlf))
    type('what_text', 'a\nb')
    rerender(view({ ...crlf, narrative_rev: 2, what_text: 'AI what' }))
    expect(screen.queryByRole('button', { name: /Reload/ })).toBeNull()
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  // MUTATION: skip the reduced-draft write / removal when a field becomes clean -> red
  it('(v) typing back to the original removes the stored draft; a remount at the same rev restores nothing', async () => {
    const first = render(view(base))
    type('what_text', 'my edit')
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(readDraft(STORE_KEY)?.data).toEqual({ rev: 1, texts: { what_text: 'my edit' } })
    type('what_text', 'A what')
    expect(localStorage.getItem(STORE_KEY)).toBeNull()
    first.rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what' }))   // the reverted field is clean: nothing to hold back
    expect(screen.queryByRole('button', { name: /Reload/ })).toBeNull()
    expect(el('what_text').value).toBe('AI what')
    first.unmount()
    expect(localStorage.getItem(STORE_KEY)).toBeNull()
    render(view(base))
    expect(el('what_text').value).toBe('A what')
  })
})

// Plan Task 14: a held update clears itself once nothing typed conflicts with it. This consumer owns the stored draft and the filing step,
// and (unlike the provider-bridged hosts) keeps its last successful result mounted.
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve() })
const submit = () => fireEvent.submit(document.querySelector('form')!)
const noticeGone = () => expect(screen.queryByRole('button', { name: /Reload/ })).toBeNull()
const announced = () => screen.queryAllByText('Updated to the latest version.').length
describe('GuardUirReviseForm: auto-clear a held update (Task 14)', () => {
  beforeEach(() => { vi.useRealTimers() })

  // MUTATION: drop the auto-adopt after a revert (adoptHeld call in narrative-form onInput) -> red
  it('(vi) conflict then revert: adopted, notice gone, Save posts the NEW rev', async () => {
    resubmitGuardUIR.mockResolvedValue({ success: true, narrativeRev: 3, narrative: { what_text: 'AI what' } })
    const { rerender } = render(view(base))
    type('what_text', 'my edit')
    rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what' }))
    expect(screen.getByRole('button', { name: /Reload WHAT/ })).toBeTruthy()
    type('what_text', 'A what')
    noticeGone()
    expect(announced()).toBe(1)
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('2')
    submit(); await flush()
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    const fd = resubmitGuardUIR.mock.calls[0][2] as FormData
    expect(fd.get('__narrative_rev')).toBe('2')
    expect(fd.get('what_text')).toBe('AI what')
  })

  // MUTATION: no retry on failure (drop the adoptHeld call in the settlement effect) -> red
  it('(4b) the save FAILED after the revert: the held snapshot is adopted once and the remaining edit is kept', async () => {
    let release!: (v: unknown) => void
    resubmitGuardUIR.mockImplementation(() => new Promise((r) => { release = r }))
    const { rerender } = render(view(base))
    type('why_text', 'my why')
    type('what_text', 'my edit')
    rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what' }))
    submit(); await flush()
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    expect(el('what_text').readOnly).toBe(true)                                   // the save is in flight
    type('what_text', 'A what')
    expect(screen.getByRole('button', { name: /Reload WHAT/ })).toBeTruthy()      // deferred: nothing adopted mid-save
    expect(hidden('__narrative_rev').value).toBe('1')
    await act(async () => { release({ error: 'Could not save.' }) })
    noticeGone()
    expect(hidden('__narrative_rev').value).toBe('2')
    expect(el('what_text').value).toBe('AI what')
    expect(el('why_text').value).toBe('my why')
    expect(announced()).toBe(1)
  })

  // MUTATION: count `saveState?.success` without the `saveState !== attemptStartResult` identity comparison (narrative-form.tsx settlement effect) -> red
  it('(4f) success, then a second attempt whose filing step is cancelled: the held snapshot is adopted (old success is not this attempt\'s)', async () => {
    resubmitGuardUIR.mockResolvedValue({ success: true, narrativeRev: 2, narrative: { what_text: 'my first edit' } })
    const { rerender } = render(view(base))
    type('what_text', 'my first edit')
    submit(); await flush()
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(hidden('__narrative_rev').value).toBe('2'))
    expect(el('what_text').value).toBe('my first edit')
    // second attempt: a held update (rev 3 touches WHAT), a review step that the writer leaves with "Back to my report"
    fetchFilingKinds.mockResolvedValue(new Set(['uir']))
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [{ checkId: '11111111-1111-4111-8111-111111111111', field: 'what_text', original: 'second', suggested: 'Second.', categories: ['grammar'], drift: [] }] })
    type('what_text', 'second')
    rerender(view({ ...base, narrative_rev: 3, what_text: 'R3 what' }))
    expect(screen.getByRole('button', { name: /Reload WHAT/ })).toBeTruthy()
    submit()
    await screen.findByRole('button', { name: /back to my report/i })
    type('what_text', 'my first edit')                                              // typed back while the step is open
    expect(hidden('__narrative_rev').value).toBe('2')
    fireEvent.click(screen.getByRole('button', { name: /back to my report/i }))
    await waitFor(() => expect(hidden('__narrative_rev').value).toBe('3'))
    noticeGone()
    expect(el('what_text').value).toBe('R3 what')
    expect(resubmitGuardUIR).toHaveBeenCalledTimes(1)                               // the cancelled attempt never dispatched
  })

  // MUTATION: skip the draft re-persist after adoption (writeDraft block in adoptHeld) -> red
  it('(7) a remount at the adopted rev restores the surviving edit into the form; the stored draft carries the new rev', () => {
    const first = render(view(base))
    type('what_text', 'my what')
    type('why_text', 'my why')
    first.rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what' }))
    type('what_text', 'A what')
    expect(hidden('__narrative_rev').value).toBe('2')
    expect(readDraft(STORE_KEY)?.data).toEqual({ rev: 2, texts: { why_text: 'my why' } })
    first.unmount()
    render(view({ ...base, narrative_rev: 2, what_text: 'AI what' }))
    expect(el('why_text').value).toBe('my why')
    expect(el('what_text').value).toBe('AI what')
    expect(screen.queryByText(/changed since you saved this draft/)).toBeNull()
  })
})
