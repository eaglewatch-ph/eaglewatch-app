// components/reports/ai-grammar/__tests__/AiGrammarPanel.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { StrictMode, type ReactElement } from 'react'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'

// The review is a route-handler fetch now (3a Codex C1), not a Server Action.
// `getGrammarReview` is the stand-in for what the SERVER answers: the fetch stub
// below forwards each POST to it and wraps the reply in a Response, so a mocked
// rejection is a network error. The actions module deliberately does NOT export
// a getGrammarReview any more — the panel using it would crash these tests.
const getGrammarReview = vi.hoisted(() => vi.fn())
const fetchMock = vi.hoisted(() => vi.fn())
const applyGrammar = vi.hoisted(() => vi.fn())
const rejectGrammar = vi.hoisted(() => vi.fn())
const getGrammarHistory = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({ applyGrammar, rejectGrammar, getGrammarHistory }))
const toastError = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: toastError } }))

import AiGrammarPanel, { CHECKING_MAX_POLLS, CHECKING_POLL_MS } from '../AiGrammarPanel'
import { ReportTextProvider, useReportText, subscribeReviews, type ReviewCache } from '../ReportTextProvider'

const item = (checkId: string, field: string, drift: string[] = [], extra: Record<string, unknown> = {}) => ({
  checkId, field, label: field.toUpperCase(), original: 'guard seen sleep', suggested: 'The guard was seen sleeping.',
  categories: ['grammar'], writerKept: false,
  driftFlags: drift, missingNumbers: drift.length ? ['14:30'] : [], missingNames: [], ...extra,
})
const K1 = '11111111-1111-4111-8111-111111111111'
const K2 = '22222222-2222-4222-8222-222222222222'
const READY = { status: 'ready', rev: 3, current: { what_text: 'guard seen sleep' }, checkedFields: 2, uncheckedFields: 0, paused: false, items: [item(K1, 'what_text'), item(K2, 'how_text', ['number_missing'])] }
const CONFLICT = 'This text changed since the check — showing the latest.'

function Probe() {
  const t = useReportText()
  return <><span data-testid="rev">{t?.rev}</span><span data-testid="what">{t?.values.what_text}</span><span data-testid="pending">{t?.pendingCount}</span><span data-testid="fields">{t?.pendingFields.join(",")}</span>
    <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'saved by form' }, 9)}>outside save</button></>
}

function renderPanel(strict = false) {
  const tree = (
    <ReportTextProvider initialRev={3} initialValues={{ what_text: 'guard seen sleep' }}>
      <AiGrammarPanel kind="ci" reportId="r1" eligibilityKey="resolved" />
      <Probe />
    </ReportTextProvider>
  )
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree)
}

/** The panel element a viewer is actually looking at, or null. A reviewer whose panel is latched away by a hidden / not_configured
 *  denial still sees ONE compact "not available right now" shell (+ Check again); that shell is not a live panel — it carries no
 *  suggestions. Ineligible / never-had-access cases assert the strict `querySelector(...) === null` instead. */
const livePanel = (c: HTMLElement) => {
  const p = c.querySelector('[data-ai-grammar-panel]')
  const rest = (p?.textContent ?? '').replace(/AI grammar check isn't available right now\.|AI checks aren't configured right now\.|Checking…|Checked just now — still unavailable\.|Couldn't check right now\.|Check again/g, '').trim()
  return p && rest !== '' ? p : null
}

/** The CI detail's shape: the provider stays mounted; the panel mounts only in view mode and follows the CI's status. */
function Host({ show = true, status = 'resolved' }: { show?: boolean; status?: string }) {
  return (
    <ReportTextProvider initialRev={3} initialValues={{ what_text: 'guard seen sleep' }}>
      {show ? <AiGrammarPanel kind="ci" reportId="r1" eligibilityKey={status} /> : <p>editing</p>}
      <Probe />
    </ReportTextProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  fetchMock.mockImplementation(async (url: string, init: { body: string }) => {
    expect(url).toBe('/api/ai-grammar/review')
    const { kind, id } = JSON.parse(init.body)
    return new Response(JSON.stringify(await getGrammarReview(kind, id)), { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', fetchMock)
  getGrammarReview.mockResolvedValue(READY)
  getGrammarHistory.mockResolvedValue({ ok: true, data: [] })
  applyGrammar.mockResolvedValue({ ok: true, data: { receipt: { newRev: 4, appliedAt: 't' }, view: { ...READY, rev: 4, current: { what_text: 'The guard was seen sleeping.' }, items: [item(K2, 'how_text', ['number_missing'])] } } })
  rejectGrammar.mockResolvedValue({ ok: true, data: { view: { ...READY, items: [item(K2, 'how_text', ['number_missing'])] } } })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

describe('AiGrammarPanel', () => {
  it('shows a checking state, then one card per suggestion with the count and pending count', async () => {
    renderPanel()
    expect(screen.getByText(/Checking grammar/)).toBeTruthy()
    await waitFor(() => expect(screen.getByText(/2 of 2 fields have suggestions/)).toBeTruthy())
    expect(screen.getAllByRole('button', { name: /^Approve$/ })).toHaveLength(2)
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('2'))
  })
  it('StrictMode mounts make ONE review request (each may be a paid model call)', async () => {
    renderPanel(true)
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(getGrammarReview).toHaveBeenCalledTimes(1)
  })
  it('Edit → Cancel (unmount + remount) while the check is still running makes ONE request and shows its result', async () => {
    let resolve: (v: unknown) => void = () => {}
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    const { rerender } = render(<Host />)
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(1))
    rerender(<Host show={false} />)   // Edit: the panel unmounts
    rerender(<Host />)                // Cancel: a NEW panel instance mounts
    await act(async () => { resolve(READY) })
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(getGrammarReview).toHaveBeenCalledTimes(1)
  })
  it('a remount after the check finished shows the cached view with no request', async () => {
    const { rerender } = render(<Host />)
    await screen.findByText(/2 of 2 fields have suggestions/)
    rerender(<Host show={false} />)
    rerender(<Host />)
    expect(screen.getByText(/2 of 2 fields have suggestions/)).toBeTruthy()
    expect(getGrammarReview).toHaveBeenCalledTimes(1)
  })
  it('Approve sends the suggestion with a fresh UUID op id and pushes the new rev/text into the page', async () => {
    renderPanel()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(1))
    const [kind, id, input] = applyGrammar.mock.calls[0]
    expect([kind, id]).toEqual(['ci', 'r1'])
    expect(input).toMatchObject({ rev: 3, items: [{ checkId: K1, finalText: 'The guard was seen sleeping.' }] })
    expect(input.opId).toMatch(/^[0-9a-f-]{36}$/)
    await waitFor(() => expect(screen.getByTestId('rev').textContent).toBe('4'))
    expect(screen.getByTestId('what').textContent).toBe('The guard was seen sleeping.')
    expect(getGrammarReview).toHaveBeenCalledTimes(1)   // the apply's own view is adopted for rev 4 — no re-check
  })
  it('a double click applies once', async () => {
    renderPanel()
    const btn = (await screen.findAllByRole('button', { name: /^Approve$/ }))[0]
    fireEvent.click(btn); fireEvent.click(btn)
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(1))
  })
  it('Approve all skips drift-flagged suggestions and says so', async () => {
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: /Approve 1 · 1 needs a look/ }))
    await waitFor(() => expect(applyGrammar).toHaveBeenCalled())
    expect(applyGrammar.mock.calls[0][2].items).toEqual([{ checkId: K1, finalText: 'The guard was seen sleeping.' }])
  })
  it('Edit → Save sends the edited text; saving the ORIGINAL text records a rejection instead', async () => {
    renderPanel()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Edit$/ }))[0])
    fireEvent.change(screen.getByLabelText('Edit WHAT_TEXT'), { target: { value: 'The guard was asleep.' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await waitFor(() => expect(applyGrammar.mock.calls[0][2].items).toEqual([{ checkId: K1, finalText: 'The guard was asleep.' }]))
    applyGrammar.mockClear()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Edit$/ }))[0])
    fireEvent.change(screen.getByLabelText('Edit HOW_TEXT'), { target: { value: 'guard seen sleep' } })
    fireEvent.click(screen.getByRole('button', { name: /^Save$/ }))
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledWith('ci', 'r1', K2))
    expect(applyGrammar).not.toHaveBeenCalled()
  })
  it('a lost response retries with the SAME op id', async () => {
    applyGrammar.mockRejectedValueOnce(new Error('network'))
    renderPanel()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    fireEvent.click(await screen.findByRole('button', { name: /Retry/ }))
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(2))
    expect(applyGrammar.mock.calls[1][2].opId).toBe(applyGrammar.mock.calls[0][2].opId)
  })
  it('an ambiguous server result also keeps the SAME op id for Retry', async () => {
    applyGrammar.mockResolvedValueOnce({ error: 'unconfirmed', ambiguous: true })
    renderPanel()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    fireEvent.click(await screen.findByRole('button', { name: /Retry/ }))
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(2))
    expect(applyGrammar.mock.calls[1][2].opId).toBe(applyGrammar.mock.calls[0][2].opId)
  })
  it('an apply CONFLICT adopts the fresh view and pushes its rev/text into the page', async () => {
    applyGrammar.mockResolvedValueOnce({ error: CONFLICT, view: { ...READY, rev: 7, current: { what_text: 'someone else' }, items: [], checkedFields: 2 } })
    renderPanel()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(screen.getByTestId('rev').textContent).toBe('7'))
    expect(screen.getByTestId('what').textContent).toBe('someone else')
    expect(toastError).toHaveBeenCalledWith(CONFLICT)
  })
  it('a reject CONFLICT adopts the fresh view too', async () => {
    rejectGrammar.mockResolvedValueOnce({ error: CONFLICT, view: { ...READY, rev: 8, current: { what_text: 'newer' }, items: [] } })
    renderPanel()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(screen.getByTestId('rev').textContent).toBe('8'))
  })
  it('a conflict that brings UNCHECKED text re-checks ONCE for the new rev and never reads clean meanwhile', async () => {
    let resolve: (v: unknown) => void = () => {}
    applyGrammar.mockResolvedValueOnce({ error: CONFLICT, view: { ...READY, rev: 7, current: { what_text: 'someone else wrote this' }, items: [], checkedFields: 0, uncheckedFields: 1 } })
    renderPanel()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    expect(screen.getByText(/1 field not checked yet/)).toBeTruthy()
    expect(screen.queryByText(/no corrections needed/)).toBeNull()
    await act(async () => { resolve({ ...READY, rev: 7, current: { what_text: 'someone else wrote this' }, items: [item(K1, 'what_text')], checkedFields: 1, uncheckedFields: 0 }) })
    await screen.findByText(/1 of 1 fields have suggestions/)
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
  })
  it('reject at the same rev keeps the earlier paused truth (one request, never "clean")', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, paused: true, uncheckedFields: 1 })
    rejectGrammar.mockResolvedValueOnce({ ok: true, data: { view: { ...READY, items: [], checkedFields: 1, uncheckedFields: 1, paused: false } } })
    renderPanel()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalled())
    // the reject's own (empty) view is shown — never the stale rev-3 cards again …
    await waitFor(() => expect(screen.queryAllByRole('button', { name: /^Approve$/ })).toHaveLength(0))
    // … with the earlier check's paused truth inherited, not "not checked yet" and never "clean"
    expect(await screen.findByText(/Paused — monthly AI budget reached/)).toBeTruthy()
    expect(screen.queryByText(/not checked yet/)).toBeNull()
    expect(screen.queryByText(/no corrections needed/)).toBeNull()
    expect(getGrammarReview).toHaveBeenCalledTimes(1)
  })
  // MUTATION: drop pausedUntil from the inherited view in the effect that inherits a prior paused reply -> the date is lost -> red.
  it('reject at the same rev inherits the earlier paused reply\'s resume day too', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, paused: true, pausedUntil: '2026-12-01', uncheckedFields: 1 })
    rejectGrammar.mockResolvedValueOnce({ ok: true, data: { view: { ...READY, items: [], checkedFields: 1, uncheckedFields: 1, paused: false } } })
    renderPanel()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryAllByRole('button', { name: /^Approve$/ })).toHaveLength(0))
    expect((await screen.findByText(/Paused until/)).textContent).toContain('Paused until December 1, 2026')
    expect(screen.queryByText(/no corrections needed/)).toBeNull()
  })
  it('a mutation view with unchecked fields and no stated reason never reads clean and offers Check again', async () => {
    rejectGrammar.mockResolvedValueOnce({ ok: true, data: { view: { ...READY, items: [], checkedFields: 1, uncheckedFields: 1 } } })
    renderPanel()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    expect(await screen.findByText(/1 field not checked yet/)).toBeTruthy()
    expect(screen.queryByText(/no corrections needed/)).toBeNull()
    expect(getGrammarReview).toHaveBeenCalledTimes(1)          // rev 3 was already checked: inherit, don't re-pay
    fireEvent.click(screen.getByRole('button', { name: /Check again/ }))
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))   // an explicit, forced re-check
  })
  it('an outside save (rev moved without this panel) re-checks ONCE for that rev', async () => {
    renderPanel()
    await screen.findByText(/2 of 2 fields have suggestions/)
    getGrammarReview.mockResolvedValue({ ...READY, rev: 9, current: { what_text: 'saved by form' } })
    fireEvent.click(screen.getByRole('button', { name: 'outside save' }))
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    await act(async () => { await Promise.resolve() })
    expect(getGrammarReview).toHaveBeenCalledTimes(2)   // the rev-9 view does not trigger another request
  })
  it('unresolved → resolved shows the panel without a reload (one request per state)', async () => {
    getGrammarReview.mockResolvedValueOnce({ status: 'ineligible' })
    const { rerender, container } = render(<Host status="unresolved" />)
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull())   // the (fetch) reply is a few ticks away
    rerender(<Host status="resolved" />)
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
  })
  it('resolved → email_sent hides the stale suggestions and zeroes the pending count; back to resolved asks the server again (the denial latch outranks the pre-denial cached check)', async () => {
    const { rerender, container } = render(<Host status="resolved" />)
    await screen.findByText(/2 of 2 fields have suggestions/)
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('2'))
    getGrammarReview.mockResolvedValueOnce({ status: 'ineligible' })
    rerender(<Host status="email_sent" />)
    await waitFor(() => expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull())
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('0'))
    rerender(<Host status="resolved" />)
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(getGrammarReview).toHaveBeenCalledTimes(3)   // ONE fresh read: the cached resolved check pre-dates the denial, so it may not restore anything
  })
  it('resolved → email_sent → resolved where the email_sent reply lands LAST: the restored resolved view stays', async () => {
    const { rerender } = render(<Host status="resolved" />)
    await screen.findByText(/2 of 2 fields have suggestions/)
    let lateIneligible: (v: unknown) => void = () => {}
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { lateIneligible = r }))
    rerender(<Host status="email_sent" />)                  // request for email_sent starts …
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    rerender(<Host status="resolved" />)                    // … and the page is back on resolved (cache hit) before it answers
    await screen.findByText(/2 of 2 fields have suggestions/)
    await act(async () => { lateIneligible({ status: 'ineligible' }) })   // the stale reply lands last
    expect(screen.getByText(/2 of 2 fields have suggestions/)).toBeTruthy()
    expect(screen.getByTestId('pending').textContent).toBe('2')
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
  })
  it('an unchecked conflict view whose re-check is pending, then a status change: the new state is adopted and loading ends', async () => {
    let recheck: (v: unknown) => void = () => {}
    applyGrammar.mockResolvedValueOnce({ error: CONFLICT, view: { ...READY, rev: 7, current: { what_text: 'someone else wrote this' }, items: [], checkedFields: 0, uncheckedFields: 1 } })
    const { rerender, container } = render(<Host status="resolved" />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { recheck = r }))   // the re-check for rev 7 hangs …
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    getGrammarReview.mockResolvedValueOnce({ status: 'ineligible' })
    rerender(<Host status="email_sent" />)                                               // … and the CI is emailed meanwhile
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull())  // the NEW state is adopted …
    expect(screen.queryByText(/Checking grammar/)).toBeNull()                                   // … and loading has ended
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('0'))
    await act(async () => { recheck({ ...READY, rev: 7, current: { what_text: 'someone else wrote this' }, items: [item(K1, 'what_text')], checkedFields: 1, uncheckedFields: 0 }) })
    expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull()                       // the stale re-check never lands
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
  })
  it('"checking" (another tab is checking this text) polls with forced requests until the result lands, then stops; never "clean" meanwhile', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const CHECKING = { ...READY, items: [], checkedFields: 0, uncheckedFields: 2, checking: true }
    getGrammarReview.mockResolvedValueOnce(CHECKING).mockResolvedValueOnce(CHECKING).mockResolvedValue(READY)
    renderPanel()
    expect(await screen.findByText(/Another check of this report is still running/)).toBeTruthy()
    expect(screen.queryByText(/no corrections needed/)).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS * 5) })
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
  })
  it('"checking" gives up after CHECKING_MAX_POLLS and offers Check again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    getGrammarReview.mockResolvedValue({ ...READY, items: [], checkedFields: 0, uncheckedFields: 2, checking: true })
    renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    for (let i = 0; i < CHECKING_MAX_POLLS; i++) await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    expect(await screen.findByRole('button', { name: /Check again/ })).toBeTruthy()
    // F7: once the poll is exhausted the copy must not promise it "updates by itself"
    expect(screen.getByText(/Still being checked elsewhere/)).toBeTruthy()
    expect(screen.queryByText(/updates by itself/)).toBeNull()
    const calls = getGrammarReview.mock.calls.length
    expect(calls).toBe(1 + CHECKING_MAX_POLLS)
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS * 3) })
    expect(getGrammarReview).toHaveBeenCalledTimes(calls)
  })
  it('"checking" then every poll REJECTS (deploy / offline): stops after CHECKING_MAX_POLLS attempts and offers Check again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    getGrammarReview.mockResolvedValueOnce({ ...READY, items: [], checkedFields: 0, uncheckedFields: 2, checking: true })
    getGrammarReview.mockRejectedValue(new Error('Failed to find Server Action'))
    renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    // rejections back off (10 s, 20 s, 40 s … capped): advance generously per attempt
    for (let i = 0; i < CHECKING_MAX_POLLS; i++) await act(async () => { await vi.advanceTimersByTimeAsync(20 * 60_000) })
    expect(await screen.findByRole('button', { name: /Check again/ })).toBeTruthy()
    expect(getGrammarReview).toHaveBeenCalledTimes(1 + CHECKING_MAX_POLLS)
    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 60_000) })
    expect(getGrammarReview).toHaveBeenCalledTimes(1 + CHECKING_MAX_POLLS)   // terminated, not just slowed
  })
  it('"checking" with MIXED rejections and checking replies is bounded too', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const CHECKING = { ...READY, items: [], checkedFields: 0, uncheckedFields: 2, checking: true }
    getGrammarReview.mockResolvedValueOnce(CHECKING)
    for (let i = 0; i < CHECKING_MAX_POLLS; i++) {
      if (i % 2 === 0) getGrammarReview.mockRejectedValueOnce(new Error('network'))
      else getGrammarReview.mockResolvedValueOnce(CHECKING)
    }
    getGrammarReview.mockResolvedValue(CHECKING)
    renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    for (let i = 0; i < CHECKING_MAX_POLLS; i++) await act(async () => { await vi.advanceTimersByTimeAsync(20 * 60_000) })
    expect(await screen.findByRole('button', { name: /Check again/ })).toBeTruthy()
    expect(getGrammarReview).toHaveBeenCalledTimes(1 + CHECKING_MAX_POLLS)
    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 60_000) })
    expect(getGrammarReview).toHaveBeenCalledTimes(1 + CHECKING_MAX_POLLS)
  })
  it('paused + no items: says paused, NEVER "no corrections needed"', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, items: [], paused: true, uncheckedFields: 1 })
    renderPanel()
    expect(await screen.findByText(/Paused — monthly AI budget reached/)).toBeTruthy()
    expect(screen.queryByText(/no corrections needed/)).toBeNull()
  })
  it('notConfigured: says existing suggestions only, never "no corrections needed"', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, items: [], notConfigured: true, uncheckedFields: 1 })
    renderPanel()
    expect(await screen.findByText(/AI checks are not configured — existing suggestions only/)).toBeTruthy()
    expect(screen.queryByText(/no corrections needed/)).toBeNull()
  })
  it('a clean check (items empty, nothing unchecked, no flags) says no corrections needed', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, items: [] })
    renderPanel()
    expect(await screen.findByText(/no corrections needed/)).toBeTruthy()
  })
  it('writerKept items carry the tag', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, items: [item(K1, 'what_text', [], { writerKept: true })] })
    renderPanel()
    expect(await screen.findByText('The writer kept their wording')).toBeTruthy()
  })
  it('hidden / ineligible render nothing', async () => {
    for (const status of ['hidden', 'ineligible']) {
      getGrammarReview.mockResolvedValueOnce({ status })
      const { container, unmount } = renderPanel()
      await waitFor(() => expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull())
      unmount()
    }
  })
  it('not configured on the first load is shown (an admitted reviewer is never left guessing)', async () => {
    getGrammarReview.mockResolvedValueOnce({ status: 'not_configured' })
    const { container } = renderPanel()
    await screen.findByText("AI checks aren't configured right now.")
    expect(container.querySelector('[data-ai-grammar-panel]')).not.toBeNull()
  })
  it('error state offers Try again (a forced re-request)', async () => {
    getGrammarReview.mockResolvedValueOnce({ status: 'error', message: "Couldn't check grammar right now." })
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: /Try again/ }))
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
  })
  it('after an apply the history provider re-reads (through the rev change, exactly once)', async () => {
    const { NarrativeHistoryProvider } = await import('../NarrativeHistory')
    render(
      <ReportTextProvider initialRev={3} initialValues={{ what_text: 'guard seen sleep' }}>
        <NarrativeHistoryProvider kind="ci" reportId="r1" enabled><AiGrammarPanel kind="ci" reportId="r1" eligibilityKey="resolved" /></NarrativeHistoryProvider>
      </ReportTextProvider>,
    )
    await waitFor(() => expect(getGrammarHistory).toHaveBeenCalledTimes(1)) // initial load
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(getGrammarHistory).toHaveBeenCalledTimes(2))
    await act(async () => { await Promise.resolve() })
    expect(getGrammarHistory).toHaveBeenCalledTimes(2)
  })
  it('CRLF: Edit → type the original back with LF line breaks → Save is a REJECT, never an apply', async () => {
    const ORIGINAL = 'Line one\r\nline two'
    getGrammarReview.mockResolvedValue({
      status: 'ready', rev: 3, current: { what_text: ORIGINAL }, checkedFields: 1, uncheckedFields: 0, paused: false,
      items: [item(K1, 'what_text', [], { original: ORIGINAL, suggested: 'Line one.\r\nLine two' })],
    })
    rejectGrammar.mockResolvedValue({ ok: true, data: { view: { status: 'ready', rev: 3, current: { what_text: ORIGINAL }, checkedFields: 1, uncheckedFields: 0, paused: false, items: [] } } })
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    // a textarea hands back LF
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit WHAT_TEXT' }), { target: { value: 'Line one\nline two' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledWith('ci', 'r1', K1))
    expect(applyGrammar).not.toHaveBeenCalled()
  })
  it('CRLF: Edit → a REAL change still applies, with the textarea text as typed (the server converts the line breaks)', async () => {
    const ORIGINAL = 'Line one\r\nline two'
    getGrammarReview.mockResolvedValue({
      status: 'ready', rev: 3, current: { what_text: ORIGINAL }, checkedFields: 1, uncheckedFields: 0, paused: false,
      items: [item(K1, 'what_text', [], { original: ORIGINAL, suggested: 'Line one.\r\nLine two' })],
    })
    applyGrammar.mockResolvedValue({ error: 'x' })
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Edit WHAT_TEXT' }), { target: { value: 'Line one!\nline two' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(applyGrammar).toHaveBeenCalled())
    expect(applyGrammar.mock.calls[0][2].items[0].finalText).toBe('Line one!\nline two')
  })
  it('compact is forwarded to the cards (plain view is one column)', async () => {
    getGrammarReview.mockResolvedValue(READY)
    render(
      <ReportTextProvider initialRev={3} initialValues={{ what_text: 'guard seen sleep' }}>
        <AiGrammarPanel kind="uir" reportId="r1" eligibilityKey="pending" compact />
      </ReportTextProvider>,
    )
    fireEvent.click((await screen.findAllByRole('button', { name: /plain before \/ after/i }))[0])
    expect(document.querySelector('.md\\:grid-cols-2')).toBeNull()
  })
})

describe('AiGrammarPanel — fix round 1', () => {
  it('an apply reply that lands while the panel is unmounted (Edit clicked) still reaches the provider and the next panel', async () => {
    let resolveApply: (v: unknown) => void = () => {}
    applyGrammar.mockImplementationOnce(() => new Promise((r) => { resolveApply = r }))
    const { rerender } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(1))
    rerender(<Host show={false} />)                          // Edit: the panel unmounts mid-apply
    await act(async () => {
      resolveApply({ ok: true, data: { receipt: { newRev: 4, appliedAt: 't' }, view: { ...READY, rev: 4, current: { what_text: 'The guard was seen sleeping.' }, items: [item(K2, 'how_text', ['number_missing'])] } } })
    })
    expect(screen.getByTestId('rev').textContent).toBe('4')   // the edit form would otherwise keep rev 3
    expect(screen.getByTestId('what').textContent).toBe('The guard was seen sleeping.')
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('1'))
    rerender(<Host />)                                       // Cancel: a new panel
    await screen.findByText(/1 of 2 fields have suggestions/)
    expect(screen.getAllByRole('button', { name: /^Approve$/ })).toHaveLength(1)
    expect(getGrammarReview).toHaveBeenCalledTimes(1)
  })
  it('a same-rev reject reply that lands after the status changed does not bring stale suggestions back', async () => {
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    const { rerender, container } = render(<Host status="resolved" />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    getGrammarReview.mockResolvedValueOnce({ status: 'ineligible' })
    rerender(<Host status="email_sent" />)
    await waitFor(() => expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull())
    await act(async () => { resolveReject({ ok: true, data: { view: { ...READY, items: [item(K2, 'how_text', ['number_missing'])] } } }) })
    expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull()
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('0'))
  })
  it('after the checking poll gave up, a same-rev reject does not restart the poll', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const CHECKING = { ...READY, uncheckedFields: 1, checking: true, items: [item(K1, 'what_text'), item(K2, 'how_text')] }
    getGrammarReview.mockResolvedValue(CHECKING)
    rejectGrammar.mockResolvedValueOnce({ ok: true, data: { view: { ...READY, uncheckedFields: 1, items: [item(K2, 'how_text')] } } })
    renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    for (let i = 0; i < CHECKING_MAX_POLLS; i++) await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    await screen.findByText(/Still being checked elsewhere/)
    const calls = getGrammarReview.mock.calls.length
    expect(calls).toBe(1 + CHECKING_MAX_POLLS)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS * 5) })
    expect(getGrammarReview).toHaveBeenCalledTimes(calls)                 // no new poll cycle
    expect(screen.queryByText(/updates by itself/)).toBeNull()
    expect(screen.getByRole('button', { name: /Check again/ })).toBeTruthy()   // the user's way back
  })
  it('Check again keeps the pending count while the re-check is loading (no 2 -> 0 -> 2 flicker)', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, uncheckedFields: 1 })
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('2'))
    let resolve: (v: unknown) => void = () => {}
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await screen.findByText(/Checking grammar/)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('pending').textContent).toBe('2')
    await act(async () => { resolve({ ...READY, items: [item(K1, 'what_text')], checkedFields: 1, uncheckedFields: 0 }) })
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('1'))
  })
  it('a forced re-check that resolves before an older pending reply for the SAME key wins; the older reply is ignored', async () => {
    let older: (v: unknown) => void = () => {}
    let newer: (v: unknown) => void = () => {}
    // a conflict brings unchecked text at rev 7: the panel makes ONE real check (the older request) …
    applyGrammar.mockResolvedValueOnce({ error: CONFLICT, view: { ...READY, rev: 7, current: { what_text: 'someone else wrote this' }, items: [], checkedFields: 0, uncheckedFields: 1 } })
    renderPanel()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { older = r }))
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    // … and while it is pending the reviewer asks again (forced, SAME key) and that answer comes first
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { newer = r }))
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(3))
    const fresh = { ...READY, rev: 7, current: { what_text: 'someone else wrote this' }, items: [item(K1, 'what_text')], checkedFields: 1, uncheckedFields: 0 }
    await act(async () => { newer(fresh) })
    await screen.findByText(/1 of 1 fields have suggestions/)
    await act(async () => { older({ ...fresh, items: [], checkedFields: 1, paused: true, uncheckedFields: 1 }) })
    expect(screen.getByText(/1 of 1 fields have suggestions/)).toBeTruthy()
    expect(screen.queryByText(/Paused/)).toBeNull()
  })
})

describe('AiGrammarPanel — fix round 2', () => {
  it('Check again is disabled while an approve / reject is in flight, and works again afterwards', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, uncheckedFields: 1 })
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    renderPanel()
    const check = await screen.findByRole('button', { name: /Check again/ }) as HTMLButtonElement
    fireEvent.click(screen.getAllByRole('button', { name: /^Reject$/ })[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    expect(check.disabled).toBe(true)
    fireEvent.click(check)
    expect(getGrammarReview).toHaveBeenCalledTimes(1)          // no forced check while the mutation is pending
    await act(async () => { resolveReject({ ok: true, data: { view: { ...READY, uncheckedFields: 1, items: [item(K2, 'how_text')] } } }) })
    const again = await screen.findByRole('button', { name: /Check again/ }) as HTMLButtonElement
    expect(again.disabled).toBe(false)
    fireEvent.click(again)
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
  })
  it('Try again is disabled while an approve / reject is in flight', async () => {
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    const { rerender } = render(<Host status="resolved" />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    getGrammarReview.mockResolvedValueOnce({ status: 'error', message: "Couldn't check grammar right now." })
    rerender(<Host status="email_sent" />)                    // the page moved on; its check failed
    const retry = await screen.findByRole('button', { name: /Try again/ }) as HTMLButtonElement
    expect(retry.disabled).toBe(true)
    await act(async () => { resolveReject({ ok: true, data: { view: { ...READY, items: [] } } }) })
    await waitFor(() => expect((screen.getByRole('button', { name: /Try again/ }) as HTMLButtonElement).disabled).toBe(false))
  })
  it('of two forced re-checks for the SAME key the LATEST-requested one wins, whatever order the replies land in', async () => {
    // Defence in depth for the forced-path loadGen bump: the busy guard above makes the
    // Reject -> Check again -> (reply) -> Check again path unreachable, so this drives the
    // same shape through every control that is still enabled.
    getGrammarReview.mockResolvedValue({ ...READY, uncheckedFields: 1 })
    const forced: ((v: unknown) => void)[] = []
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    renderPanel()
    await screen.findByRole('button', { name: /Check again/ })
    getGrammarReview.mockImplementation(() => new Promise((r) => { forced.push(r) }))
    fireEvent.click(screen.getAllByRole('button', { name: /^Reject$/ })[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: /Check again/ }))          // R1 (only if the button is enabled during busy)
    await act(async () => { resolveReject({ ok: true, data: { view: { ...READY, uncheckedFields: 1, items: [item(K2, 'how_text')] } } }) })
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))   // the latest request
    await waitFor(() => expect(forced.length).toBeGreaterThan(0))
    const latest = { ...READY, items: [item(K1, 'what_text')], checkedFields: 1, uncheckedFields: 0 }
    const older = { ...READY, items: [], checkedFields: 1, uncheckedFields: 1, paused: true }
    await act(async () => { forced[forced.length - 1](latest) })                   // the latest answers first …
    await screen.findByText(/1 of 1 fields have suggestions/)
    await act(async () => { for (const r of forced.slice(0, -1)) r(older) })       // … then the older ones
    expect(screen.getByText(/1 of 1 fields have suggestions/)).toBeTruthy()
    expect(screen.queryByText(/Paused/)).toBeNull()
  })
})

describe('AiGrammarPanel — Codex C1 (route handler, not a Server Action)', () => {
  const reply = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status })
  it('posts JSON to the review route', async () => {
    renderPanel()
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/ai-grammar/review')
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' } })
    expect(JSON.parse(init.body)).toEqual({ kind: 'ci', id: 'r1' })
  })
  it('a non-2xx reply is a REJECTION: "Couldn\'t check" + Try again, and Try again asks the server again', async () => {
    fetchMock.mockResolvedValueOnce(reply(500, { status: 'ready', rev: 3, items: [] }))   // a parseable body must not rescue a 500
    renderPanel()
    expect(await screen.findByText(/Couldn't check grammar right now/)).toBeTruthy()
    fetchMock.mockClear()
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
  it('an unparseable 200 body (e.g. a login page) and a 403 are rejections too, and a remount asks again', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>login</html>', { status: 200 }))
    const { rerender } = render(<Host />)
    expect(await screen.findByText(/Couldn't check grammar right now/)).toBeTruthy()
    rerender(<Host show={false} />)
    fetchMock.mockResolvedValueOnce(reply(403, { error: 'Forbidden.' }))
    rerender(<Host />)                                        // the failed key was forgotten -> a new request
    expect(await screen.findByText(/Couldn't check grammar right now/)).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
  it('"checking" then every poll answers 503: counted like a rejection — stops after CHECKING_MAX_POLLS and offers Check again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    getGrammarReview.mockResolvedValueOnce({ ...READY, items: [], checkedFields: 0, uncheckedFields: 2, checking: true })
    renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    fetchMock.mockImplementation(async () => reply(503))
    for (let i = 0; i < CHECKING_MAX_POLLS; i++) await act(async () => { await vi.advanceTimersByTimeAsync(20 * 60_000) })
    expect(await screen.findByRole('button', { name: /Check again/ })).toBeTruthy()
    expect(fetchMock).toHaveBeenCalledTimes(1 + CHECKING_MAX_POLLS)
    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 60_000) })
    expect(fetchMock).toHaveBeenCalledTimes(1 + CHECKING_MAX_POLLS)
  })
  it('a review request that never answers does not stop the reviewer rejecting a suggestion (the review no longer joins the Server Action queue)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const CHECKING = { ...READY, uncheckedFields: 1, checking: true, items: [item(K1, 'what_text'), item(K2, 'how_text')] }
    getGrammarReview.mockResolvedValueOnce(CHECKING)
    renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    fetchMock.mockImplementation(() => new Promise(() => {}))          // the next poll hangs forever
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    expect(fetchMock).toHaveBeenCalledTimes(2)                          // the hung poll is in flight …
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: /^Reject$/ })[0]) })
    expect(rejectGrammar).toHaveBeenCalledTimes(1)                      // … and the reject starts at once
  })
})

describe('AiGrammarPanel — Codex C3 (a reply that lands after a remount reaches the visible panel)', () => {
  const rejectedK1 = { ok: true, data: { view: { ...READY, items: [item(K2, 'how_text', ['number_missing'])] } } }   // same rev 3: reject does not bump it
  it('(a) Reject → Edit → Cancel (remount) → THEN the reject resolves: the visible panel shows ONE card and the nudge count is 1', async () => {
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    const { rerender } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    rerender(<Host show={false} />)                                 // Edit
    rerender(<Host />)                                              // Cancel: a NEW panel adopts the cached two-card view
    expect(screen.getByText(/2 of 2 fields have suggestions/)).toBeTruthy()
    await act(async () => { resolveReject(rejectedK1) })
    await screen.findByText(/1 of 2 fields have suggestions/)
    expect(screen.getAllByRole('button', { name: /^Approve$/ })).toHaveLength(1)
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('1'))
    expect(getGrammarReview).toHaveBeenCalledTimes(1)               // no extra paid request
  })
  it('(a2) the same for a CONFLICT reply at the same rev', async () => {
    let resolveApply: (v: unknown) => void = () => {}
    applyGrammar.mockImplementationOnce(() => new Promise((r) => { resolveApply = r }))
    const { rerender } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(1))
    rerender(<Host show={false} />)
    rerender(<Host />)
    await act(async () => { resolveApply({ error: CONFLICT, view: { ...READY, items: [item(K2, 'how_text', ['number_missing'])] } }) })
    await screen.findByText(/1 of 2 fields have suggestions/)
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('1'))
  })
  it('(b) two mutations from two instances resolve OUT OF ORDER: the newer one wins on screen and in the nudge count', async () => {
    const resolvers: ((v: unknown) => void)[] = []
    rejectGrammar.mockImplementation(() => new Promise((r) => { resolvers.push(r) }))
    const { rerender } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])       // instance A rejects K1 (older)
    await waitFor(() => expect(resolvers).toHaveLength(1))
    rerender(<Host show={false} />)
    rerender(<Host />)                                                                       // instance B …
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[1])        // … rejects K2 (newer)
    await waitFor(() => expect(resolvers).toHaveLength(2))
    // the server handled them in order, so the NEWER reply says nothing is left
    await act(async () => { resolvers[1]({ ok: true, data: { view: { ...READY, items: [], checkedFields: 2 } } }) })
    await waitFor(() => expect(screen.queryAllByRole('button', { name: /^Approve$/ })).toHaveLength(0))
    // … and the OLDER reply (one card left) lands late
    await act(async () => { resolvers[0](rejectedK1) })
    expect(screen.queryAllByRole('button', { name: /^Approve$/ })).toHaveLength(0)
    expect(screen.queryByText(/of 2 fields have suggestions/)).toBeNull()
    expect(screen.getByTestId('pending').textContent).toBe('0')
    // a later remount also reads the newer view
    rerender(<Host show={false} />)
    rerender(<Host />)
    expect(screen.queryAllByRole('button', { name: /^Approve$/ })).toHaveLength(0)
    expect(screen.getByTestId('pending').textContent).toBe('0')
  })
  it('(b2) the same out-of-order pair with NO panel mounted (Edit mode): the late older reply leaves the nudge count alone', async () => {
    const resolvers: ((v: unknown) => void)[] = []
    rejectGrammar.mockImplementation(() => new Promise((r) => { resolvers.push(r) }))
    const { rerender } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(resolvers).toHaveLength(1))
    rerender(<Host show={false} />)
    rerender(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[1])
    await waitFor(() => expect(resolvers).toHaveLength(2))
    rerender(<Host show={false} />)                                  // Edit again: nobody is on screen
    await act(async () => { resolvers[1]({ ok: true, data: { view: { ...READY, items: [], checkedFields: 2 } } }) })
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('0'))
    await act(async () => { resolvers[0](rejectedK1) })               // the older reply (one card left) lands late
    expect(screen.getByTestId('pending').textContent).toBe('0')
  })
  it('(d) a mutation reply older than a newer check of the SAME key (now ineligible) does not bring the suggestions back', async () => {
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    getGrammarReview.mockResolvedValue({ ...READY, uncheckedFields: 1 })
    const { rerender, container } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    rerender(<Host show={false} />)
    rerender(<Host />)                                               // instance B, cached view
    getGrammarReview.mockResolvedValueOnce({ status: 'ineligible' })
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))   // a NEWER check of the same key
    await waitFor(() => expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull())
    await act(async () => { resolveReject(rejectedK1) })             // the older reply lands afterwards
    expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull()
    expect(screen.getByTestId('pending').textContent).toBe('0')
  })
  it('(c) a reply for a key the page has LEFT never shows, even on a panel that remounted meanwhile', async () => {
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    const { rerender, container } = render(<Host status="resolved" />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    getGrammarReview.mockResolvedValue({ status: 'ineligible' })
    rerender(<Host status="email_sent" />)                          // the CI was emailed: the panel hides …
    await waitFor(() => expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull())
    rerender(<Host show={false} status="email_sent" />)             // … Edit …
    rerender(<Host status="email_sent" />)                          // … Cancel: a new panel on the NEW key
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('0'))
    await act(async () => { resolveReject(rejectedK1) })            // the old key's reply lands now
    expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull()
    expect(screen.getByTestId('pending').textContent).toBe('0')
  })
})

describe('AiGrammarPanel — Codex recheck R1 (a mutation reply is stamped when it ARRIVES)', () => {
  beforeEach(() => {   // earlier once-queues must not leak in
    getGrammarReview.mockReset(); getGrammarReview.mockResolvedValue(READY)
    rejectGrammar.mockReset(); rejectGrammar.mockResolvedValue({ ok: true, data: { view: { ...READY, items: [item(K2, 'how_text', ['number_missing'])] } } })
  })
  const CHECKING2 = { ...READY, uncheckedFields: 2, checking: true }                       // two cards, another check still running → polls
  const rejectedView = { ...READY, uncheckedFields: 1, checking: true, items: [item(K2, 'how_text', ['number_missing'])] }
  it('(a) Reject starts, a poll starts and reads the OLD state, the reject commits and replies first: the poll\'s finished view with the rejected card does NOT supersede it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    getGrammarReview.mockResolvedValueOnce(CHECKING2)
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    fireEvent.click(screen.getAllByRole('button', { name: /^Reject$/ })[0])                // the reject starts (stamp n) …
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    let resolvePoll: (v: unknown) => void = () => {}
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolvePoll = r }))
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })         // … the poll starts after it (n+1) and its read hangs
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    await act(async () => { resolveReject({ ok: true, data: { view: rejectedView } }) })   // the reject's reply arrives first …
    await screen.findByText(/1 of 2 fields have suggestions/)
    await act(async () => { resolvePoll({ ...READY }) })                                   // … the poll's read (pre-commit) finishes with BOTH cards
    expect(screen.getByText(/1 of 2 fields have suggestions/)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /^Approve$/ })).toHaveLength(1)
    expect(screen.getByText(/✕ HOW_TEXT|✕ WHAT_TEXT/)).toBeTruthy()
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('1'))
  })
  it('(b) a read that STARTS after the reject reply arrived and returns a newer view wins', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    getGrammarReview.mockResolvedValueOnce(CHECKING2)
    rejectGrammar.mockResolvedValueOnce({ ok: true, data: { view: rejectedView } })
    renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    fireEvent.click(screen.getAllByRole('button', { name: /^Reject$/ })[0])
    await screen.findByText(/1 of 2 fields have suggestions/)
    // the next poll starts AFTER the reply: the other check has finished and nothing is left to check
    getGrammarReview.mockResolvedValueOnce({ ...READY, items: [item(K2, 'how_text', ['number_missing'])], checkedFields: 2 })
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    await waitFor(() => expect(screen.queryByText(/Another check of this report is still running/)).toBeNull())
    expect(screen.getByText(/1 of 2 fields have suggestions/)).toBeTruthy()
    expect(screen.getByTestId('pending').textContent).toBe('1')
  })
  it('(c) the original C3 reproducer still holds with arrival stamps: reject → Edit → Cancel → reply lands', async () => {
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    const { rerender } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    rerender(<Host show={false} />)
    rerender(<Host />)
    await act(async () => { resolveReject({ ok: true, data: { view: { ...READY, items: [item(K2, 'how_text', ['number_missing'])] } } }) })
    await screen.findByText(/1 of 2 fields have suggestions/)
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('1'))
  })
})

describe('AiGrammarPanel — Codex recheck R2 (server denials survive a remount)', () => {
  beforeEach(() => {   // earlier once-queues must not leak in
    getGrammarReview.mockReset(); getGrammarReview.mockResolvedValue(READY)
    rejectGrammar.mockReset(); rejectGrammar.mockResolvedValue({ ok: true, data: { view: { ...READY, items: [item(K2, 'how_text', ['number_missing'])] } } })
  })
  const UNCHECKED2 = { ...READY, uncheckedFields: 1 }    // shows "Check again"
  async function denyThenRemount(denial: { status: string }) {
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { rerender, container } = render(<Host />)
    await screen.findByText(/2 of 2 fields have suggestions/)
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('2'))
    getGrammarReview.mockResolvedValueOnce(denial)
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await waitFor(() => expect(livePanel(container)).toBeNull())
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('0'))
    const calls = getGrammarReview.mock.calls.length
    rerender(<Host show={false} />)       // Edit
    rerender(<Host />)                    // Cancel: a NEW panel
    return { container, calls, rerender }
  }
  it('(a) ready with 2 suggestions → Check again returns hidden → Edit → Cancel: the panel stays gone, count 0, no new fetch', async () => {
    const { container, calls } = await denyThenRemount({ status: 'hidden' })
    expect(livePanel(container)).toBeNull()
    expect(screen.getByTestId('pending').textContent).toBe('0')
    expect(getGrammarReview).toHaveBeenCalledTimes(calls)
  })
  it('(a2) the same when the denial arrives from the checking POLL', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    getGrammarReview.mockResolvedValueOnce({ ...READY, uncheckedFields: 2, checking: true }).mockResolvedValueOnce({ status: 'hidden' })
    const { rerender, container } = render(<Host />)
    await screen.findByText(/Another check of this report is still running/)
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    await waitFor(() => expect(livePanel(container)).toBeNull())
    rerender(<Host show={false} />)
    rerender(<Host />)
    expect(livePanel(container)).toBeNull()
    expect(screen.getByTestId('pending').textContent).toBe('0')
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
  })
  it('(b) the same with ineligible', async () => {
    const { container, calls } = await denyThenRemount({ status: 'ineligible' })
    expect(container.querySelector('[data-ai-grammar-panel]')).toBeNull()
    expect(screen.getByTestId('pending').textContent).toBe('0')
    expect(getGrammarReview).toHaveBeenCalledTimes(calls)
  })
  it('(b2) and with not_configured', async () => {
    const { container, calls } = await denyThenRemount({ status: 'not_configured' })
    expect(livePanel(container)).toBeNull()
    expect(getGrammarReview).toHaveBeenCalledTimes(calls)
  })
  it('(c) a late reply (a reject that started earlier) arriving after the published hidden does not bring the suggestions back', async () => {
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { rerender, container } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    rerender(<Host show={false} />)
    rerender(<Host />)
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await waitFor(() => expect(livePanel(container)).toBeNull())
    await act(async () => { resolveReject({ ok: true, data: { view: { ...READY, items: [item(K2, 'how_text', ['number_missing'])] } } }) })
    expect(livePanel(container)).toBeNull()
    rerender(<Host show={false} />)
    rerender(<Host />)
    expect(livePanel(container)).toBeNull()
    expect(screen.getByTestId('pending').textContent).toBe('0')
  })
  it('(d) an error reply is NOT published: a remount still shows the ready view, and Try again still works', async () => {
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { rerender } = render(<Host />)
    await screen.findByText(/2 of 2 fields have suggestions/)
    getGrammarReview.mockResolvedValueOnce({ status: 'error', message: 'Boom' })
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await screen.findByText('Boom')
    rerender(<Host show={false} />)
    rerender(<Host />)
    expect(screen.getByText(/2 of 2 fields have suggestions/)).toBeTruthy()      // the earlier ready view, not the transient error
    getGrammarReview.mockResolvedValueOnce({ status: 'error', message: 'Boom' })
    fireEvent.click(screen.getByRole('button', { name: /Check again/ }))
    await screen.findByRole('button', { name: /Try again/ })
    getGrammarReview.mockResolvedValueOnce(UNCHECKED2)
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))
    await screen.findByText(/2 of 2 fields have suggestions/)
  })
})

describe('AiGrammarPanel — fix 2 review I1 (a refused poll reply keeps polling)', () => {
  beforeEach(() => {
    getGrammarReview.mockReset(); getGrammarReview.mockResolvedValue(READY)
    rejectGrammar.mockReset(); applyGrammar.mockReset()
  })
  const K3 = '33333333-3333-4333-8333-333333333333'
  const CHECKING2 = { ...READY, uncheckedFields: 2, checking: true }
  const stillChecking1 = { ...READY, uncheckedFields: 1, checking: true, items: [item(K2, 'how_text', ['number_missing'])] }
  const finished = { ...READY, items: [item(K2, 'how_text', ['number_missing']), item(K3, 'what_text')], checkedFields: 3 }
  /** Reject starts, then a poll starts and hangs; returns the two resolvers. */
  async function rejectThenPoll() {
    let resolveReject: (v: unknown) => void = () => {}
    let resolvePoll: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    getGrammarReview.mockResolvedValueOnce(CHECKING2)
    renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    fireEvent.click(screen.getAllByRole('button', { name: /^Reject$/ })[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolvePoll = r }))
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    return { resolveReject: (v: unknown) => resolveReject(v), resolvePoll: (v: unknown) => resolvePoll(v) }
  }
  it('(1) the poll reply is REFUSED (read pre-dated the reject): polling continues and the newer finished view wins', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { resolveReject, resolvePoll } = await rejectThenPoll()
    await act(async () => { resolveReject({ ok: true, data: { view: stillChecking1 } }) })
    await screen.findByText(/1 of 2 fields have suggestions/)
    await act(async () => { resolvePoll(finished) })                       // refused: the read started before the reject's reply
    expect(screen.getByText(/1 of 2 fields have suggestions/)).toBeTruthy()
    expect(screen.getByText(/Another check of this report is still running/)).toBeTruthy()
    getGrammarReview.mockResolvedValueOnce(finished)                       // the next poll starts after the reply
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    await screen.findByText(/2 of 3 fields have suggestions/)
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
    expect(screen.queryByText(/Another check of this report is still running/)).toBeNull()
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('2'))
  })
  it('(2) the poll reply arrives FIRST: the reject reply (arriving later) is what stands, and the poll resumes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { resolveReject, resolvePoll } = await rejectThenPoll()
    await act(async () => { resolvePoll(finished) })                       // accepted (nothing newer yet) …
    await screen.findByText(/2 of 3 fields have suggestions/)
    await act(async () => { resolveReject({ ok: true, data: { view: stillChecking1 } }) })   // … then the post-commit reply outranks it
    await screen.findByText(/1 of 2 fields have suggestions/)
    expect(screen.getAllByRole('button', { name: /^Approve$/ })).toHaveLength(1)
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('1'))
    getGrammarReview.mockResolvedValueOnce(finished)                       // still checking → the poll restarted
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    await screen.findByText(/2 of 3 fields have suggestions/)
  })
  it('(4) a CONFLICT view reply versus an in-flight poll: the conflict view stands, then the later poll wins', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    let resolveApply: (v: unknown) => void = () => {}
    let resolvePoll: (v: unknown) => void = () => {}
    applyGrammar.mockImplementationOnce(() => new Promise((r) => { resolveApply = r }))
    getGrammarReview.mockResolvedValueOnce(CHECKING2)
    renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    fireEvent.click(screen.getAllByRole('button', { name: /^Approve$/ })[0])
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(1))
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolvePoll = r }))
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    await act(async () => { resolveApply({ error: CONFLICT, view: stillChecking1 }) })
    await screen.findByText(/1 of 2 fields have suggestions/)
    expect(toastError).toHaveBeenCalledWith(CONFLICT)
    await act(async () => { resolvePoll(finished) })                       // pre-commit read: refused
    expect(screen.getByText(/1 of 2 fields have suggestions/)).toBeTruthy()
    getGrammarReview.mockResolvedValueOnce(finished)
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    await screen.findByText(/2 of 3 fields have suggestions/)
  })
  it('(5) a refused reply never ends the poll while the standing view is checking, and it still counts toward the bound', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { resolveReject, resolvePoll } = await rejectThenPoll()
    await act(async () => { resolveReject({ ok: true, data: { view: stillChecking1 } }) })
    await screen.findByText(/1 of 2 fields have suggestions/)
    getGrammarReview.mockResolvedValue(stillChecking1)                     // the other check never finishes
    await act(async () => { resolvePoll(finished) })                       // refused → NOT the end of the poll
    for (let i = 0; i < CHECKING_MAX_POLLS; i++) await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    expect(await screen.findByRole('button', { name: /Check again/ })).toBeTruthy()
    expect(screen.getByText(/Still being checked elsewhere/)).toBeTruthy()
    // 1 load + the refused poll + 9 more = CHECKING_MAX_POLLS attempts, then it stops
    expect(getGrammarReview).toHaveBeenCalledTimes(1 + CHECKING_MAX_POLLS)
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS * 3) })
    expect(getGrammarReview).toHaveBeenCalledTimes(1 + CHECKING_MAX_POLLS)
  })
  it('(3) an apply that bumps the rev replying AFTER a reject from the other instance: the later state stands on screen and in the provider', async () => {
    const resolvers: { apply: (v: unknown) => void; reject: (v: unknown) => void } = { apply: () => {}, reject: () => {} }
    applyGrammar.mockImplementationOnce(() => new Promise((r) => { resolvers.apply = r }))
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolvers.reject = r }))
    const { rerender } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])    // instance A: apply K1 (earlier, rev 3 → 4)
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(1))
    rerender(<Host show={false} />)
    rerender(<Host />)                                                                      // instance B …
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[1])        // … rejects K2 (later), still shown at rev 3
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    const later = { ...READY, rev: 4, current: { what_text: 'The guard was seen sleeping.' }, items: [], checkedFields: 2 }
    await act(async () => { resolvers.reject({ ok: true, data: { view: later } }) })       // the server handled apply, then reject
    await waitFor(() => expect(screen.getByTestId('rev').textContent).toBe('4'))
    await act(async () => { resolvers.apply({ ok: true, data: { receipt: { newRev: 4, appliedAt: 't' }, view: { ...later, items: [item(K2, 'how_text', ['number_missing'])] } } }) })
    expect(screen.queryAllByRole('button', { name: /^Approve$/ })).toHaveLength(0)
    expect(screen.getByTestId('rev').textContent).toBe('4')
    expect(screen.getByTestId('pending').textContent).toBe('0')
    rerender(<Host show={false} />)
    rerender(<Host />)
    expect(screen.queryAllByRole('button', { name: /^Approve$/ })).toHaveLength(0)
    expect(screen.getByTestId('pending').textContent).toBe('0')
  })
})

describe('AiGrammarPanel — Codex recheck 2 (a report-level denial latch: D1-D5)', () => {
  beforeEach(() => {   // earlier once-queues must not leak in
    getGrammarReview.mockReset(); getGrammarReview.mockResolvedValue(READY)
    rejectGrammar.mockReset(); applyGrammar.mockReset()
  })
  const UNCHECKED2 = { ...READY, uncheckedFields: 1 }    // shows "Check again"
  const committed = 'The guard was seen sleeping.'
  const rejectReply = { ok: true, data: { view: { ...UNCHECKED2, items: [item(K2, 'how_text', ['number_missing'])] } } }
  const applyReply = { ok: true, data: { receipt: { newRev: 4, appliedAt: 't' }, view: { ...UNCHECKED2, rev: 4, current: { what_text: committed }, items: [item(K2, 'how_text', ['number_missing'])] } } }
  const none = (c: HTMLElement) => livePanel(c) === null
  /** Edit → Cancel: the provider stays, a NEW panel instance mounts on the cached view. */
  const remount = (rerender: (ui: ReactElement) => void) => { rerender(<Host show={false} />); rerender(<Host />) }

  it('(D1) an apply commits rev 4, a read publishes hidden under the rev-3 key, THEN the apply reply lands: hidden stays, nudge 0, provider at rev 4, ONE fresh read for rev 4 restores or keeps it hidden', async () => {
    let resolveApply: (v: unknown) => void = () => {}
    applyGrammar.mockImplementationOnce(() => new Promise((r) => { resolveApply = r }))
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { rerender, container } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(1))
    remount(rerender)                                                    // a second instance (its Check again is enabled)
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await waitFor(() => expect(none(container)).toBe(true))
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
    let resolveFresh: (v: unknown) => void = () => {}
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolveFresh = r }))
    await act(async () => { resolveApply(applyReply) })                 // the delayed apply reply lands, publishing rev 4
    expect(screen.getByTestId('rev').textContent).toBe('4')             // the committed text still reaches the page …
    expect(screen.getByTestId('what').textContent).toBe(committed)
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(3))   // … and exactly ONE fresh read asks about rev 4
    expect(none(container)).toBe(true)                                   // … while the denial still hides everything
    expect(screen.getByTestId('pending').textContent).toBe('0')
    await act(async () => { resolveFresh({ ...READY, rev: 4, current: { what_text: committed }, items: [item(K1, 'what_text')], checkedFields: 2 }) })
    await screen.findByText(/1 of 2 fields have suggestions/)            // an authorized read restores the suggestions
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('1'))
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
  })
  it('(D1b) the same, but the fresh rev-4 read says hidden: it stays hidden, also after a remount, with no further read', async () => {
    let resolveApply: (v: unknown) => void = () => {}
    applyGrammar.mockImplementationOnce(() => new Promise((r) => { resolveApply = r }))
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { rerender, container } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(1))
    remount(rerender)
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await waitFor(() => expect(none(container)).toBe(true))
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    await act(async () => { resolveApply(applyReply) })
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(3))
    await act(async () => { await Promise.resolve() })
    expect(none(container)).toBe(true)
    expect(screen.getByTestId('pending').textContent).toBe('0')
    expect(screen.getByTestId('rev').textContent).toBe('4')
    remount(rerender)
    expect(none(container)).toBe(true)
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
  })
  it('(D2) Reject; Edit → Cancel; Check again starts; the reject reply arrives; THEN the read returns hidden: hidden, count 0, hidden after another remount with no extra fetch', async () => {
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { rerender, container } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    remount(rerender)
    let resolveRead: (v: unknown) => void = () => {}
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolveRead = r }))
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))   // the read STARTS (stamp n) …
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    await act(async () => { resolveReject(rejectReply) })                       // … the reject reply ARRIVES (stamp > n) …
    await screen.findByText(/1 of 2 fields have suggestions/)
    await act(async () => { resolveRead({ status: 'hidden' }) })                // … and the read answers hidden
    expect(none(container)).toBe(true)
    expect(screen.getByTestId('pending').textContent).toBe('0')
    remount(rerender)
    expect(none(container)).toBe(true)
    expect(screen.getByTestId('pending').textContent).toBe('0')
    expect(getGrammarReview).toHaveBeenCalledTimes(2)                           // no extra fetch
  })
  it('(D3) a ready read that STARTED before the denial arrived but replies after it neither shows nor clears the latch', async () => {
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { rerender, container } = render(<Host />)
    await screen.findByRole('button', { name: /Check again/ })
    let resolveEarly: (v: unknown) => void = () => {}
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolveEarly = r }))
    fireEvent.click(screen.getByRole('button', { name: /Check again/ }))        // read A starts (older) and hangs
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    remount(rerender)                                                            // instance B on the cached view
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ })) // read B starts later and is denied
    await waitFor(() => expect(none(container)).toBe(true))
    await act(async () => { resolveEarly(UNCHECKED2) })                          // A's pre-denial ready reply lands
    expect(none(container)).toBe(true)
    expect(screen.getByTestId('pending').textContent).toBe('0')
    remount(rerender)
    expect(none(container)).toBe(true)                                           // the latch is still set
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
  })
  it('(D4) a ready read that STARTED after the denial (the page moved to a new rev) clears the latch and shows', async () => {
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { container } = render(<Host />)
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await waitFor(() => expect(none(container)).toBe(true))
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
    getGrammarReview.mockResolvedValueOnce({ ...READY, rev: 9, current: { what_text: 'saved by form' }, items: [item(K1, 'what_text')], checkedFields: 1 })
    fireEvent.click(screen.getByRole('button', { name: 'outside save' }))        // rev 3 → 9: ONE fresh read, started after the denial
    await screen.findByText(/1 of 1 fields have suggestions/)
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('1'))
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
  })
  it('(D5) a mutation reply never clears the latch: a reject that started earlier replies ready after a denial — still hidden, also after a remount, no fetch', async () => {
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { rerender, container } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    remount(rerender)
    getGrammarReview.mockResolvedValueOnce({ status: 'ineligible' })
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await waitFor(() => expect(none(container)).toBe(true))
    await act(async () => { resolveReject(rejectReply) })
    expect(none(container)).toBe(true)
    expect(screen.getByTestId('pending').textContent).toBe('0')
    remount(rerender)
    expect(none(container)).toBe(true)
    expect(screen.getByTestId('pending').textContent).toBe('0')
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
  })
  it('(D6) nobody is mounted (Edit) when a ready mutation reply lands under the latch: the nudge count stays 0', async () => {
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { rerender, container } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    remount(rerender)
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await waitFor(() => expect(none(container)).toBe(true))
    rerender(<Host show={false} />)                                             // Edit: no panel on the page
    await act(async () => { resolveReject(rejectReply) })
    expect(screen.getByTestId('pending').textContent).toBe('0')
    rerender(<Host />)                                                           // Cancel: still denied, no fetch
    expect(none(container)).toBe(true)
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
  })
  it('(D7) the denial arrives while nobody is mounted (Edit during the check): the nudge count drops to 0 and the denial survives Cancel', async () => {
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { rerender, container } = render(<Host />)
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('2'))
    let resolveRead: (v: unknown) => void = () => {}
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolveRead = r }))
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    rerender(<Host show={false} />)                                             // Edit
    await act(async () => { resolveRead({ status: 'hidden' }) })
    expect(screen.getByTestId('pending').textContent).toBe('0')
    rerender(<Host />)
    expect(none(container)).toBe(true)
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
  })
})

describe('AiGrammarPanel — fix 3 review I1 (a report-level denial latches even for a key the page has left)', () => {
  beforeEach(() => {
    getGrammarReview.mockReset(); getGrammarReview.mockResolvedValue(READY)
    rejectGrammar.mockReset(); applyGrammar.mockReset()
  })
  const UNCHECKED2 = { ...READY, uncheckedFields: 1 }
  const committed = 'The guard was seen sleeping.'
  const applyReply = { ok: true, data: { receipt: { newRev: 4, appliedAt: 't' }, view: { ...READY, rev: 4, current: { what_text: committed }, items: [item(K2, 'how_text', ['number_missing'])] } } }
  const none = (c: HTMLElement) => livePanel(c) === null
  const remount = (rerender: (ui: ReactElement) => void) => { rerender(<Host show={false} />); rerender(<Host />) }
  /** E1: Approve starts; Edit → Cancel; a Check again read on the rev-3 key hangs; the apply reply lands FIRST (page → rev 4); THEN the old read answers. */
  async function e1(denial: { status: string }) {
    let resolveApply: (v: unknown) => void = () => {}
    let resolveRead: (v: unknown) => void = () => {}
    applyGrammar.mockImplementationOnce(() => new Promise((r) => { resolveApply = r }))
    getGrammarReview.mockResolvedValue(UNCHECKED2)
    const { rerender, container } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(applyGrammar).toHaveBeenCalledTimes(1))
    remount(rerender)
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolveRead = r }))
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    await act(async () => { resolveApply(applyReply) })
    await waitFor(() => expect(screen.getByTestId('rev').textContent).toBe('4'))
    await screen.findByText(/1 of 2 fields have suggestions/)               // rev 4 is on screen (no latch yet)
    await act(async () => { resolveRead(denial) })                          // the rev-3 read answers: the switch went Off meanwhile
    return { rerender, container }
  }
  it('(a) E1: a late hidden for the left rev-3 key hides the panel, count 0, still hidden after a remount with no fetch', async () => {
    const { rerender, container } = await e1({ status: 'hidden' })
    expect(none(container)).toBe(true)
    expect(screen.getByTestId('pending').textContent).toBe('0')
    expect(screen.getByTestId('rev').textContent).toBe('4')                  // the committed text still reached the page
    remount(rerender)
    expect(none(container)).toBe(true)
    expect(screen.getByTestId('pending').textContent).toBe('0')
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
  })
  it('(b) the same for not_configured', async () => {
    const { rerender, container } = await e1({ status: 'not_configured' })
    expect(none(container)).toBe(true)
    expect(screen.getByTestId('pending').textContent).toBe('0')
    remount(rerender)
    expect(none(container)).toBe(true)
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
  })
  it('(c) a late INELIGIBLE for a left key is still ignored (status-specific)', async () => {
    const { container } = await e1({ status: 'ineligible' })
    expect(none(container)).toBe(false)
    expect(screen.getByText(/1 of 2 fields have suggestions/)).toBeTruthy()
    expect(screen.getByTestId('pending').textContent).toBe('1')
  })
  it('(d1) the same via the checking POLL: a hidden for the left key arrives after the page moved on', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    getGrammarReview.mockResolvedValueOnce({ ...READY, uncheckedFields: 2, checking: true })
    const { rerender, container } = render(<Host />)
    await screen.findByText(/Another check of this report is still running/)
    let resolvePoll: (v: unknown) => void = () => {}
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolvePoll = r }))
    await act(async () => { await vi.advanceTimersByTimeAsync(CHECKING_POLL_MS) })
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    getGrammarReview.mockResolvedValueOnce({ ...READY, rev: 9, current: { what_text: 'saved by form' } })
    fireEvent.click(screen.getByRole('button', { name: 'outside save' }))    // the page moves to rev 9 while the poll read hangs
    await screen.findByText(/2 of 2 fields have suggestions/)
    await act(async () => { resolvePoll({ status: 'hidden' }) })
    expect(none(container)).toBe(true)
    expect(screen.getByTestId('pending').textContent).toBe('0')
    remount(rerender)
    expect(none(container)).toBe(true)
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
  })
  it('(d2) the same via the unchecked-fields RE-CHECK', async () => {
    let resolveRecheck: (v: unknown) => void = () => {}
    applyGrammar.mockResolvedValueOnce({ error: CONFLICT, view: { ...READY, rev: 7, current: { what_text: 'someone else wrote this' }, items: [], checkedFields: 0, uncheckedFields: 1 } })
    const { rerender, container } = render(<Host />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolveRecheck = r }))   // the rev-7 re-check hangs
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    getGrammarReview.mockResolvedValueOnce({ ...READY, rev: 9, current: { what_text: 'saved by form' } })
    fireEvent.click(screen.getByRole('button', { name: 'outside save' }))
    await screen.findByText(/2 of 2 fields have suggestions/)
    await act(async () => { resolveRecheck({ status: 'not_configured' }) })
    expect(none(container)).toBe(true)
    expect(screen.getByTestId('pending').textContent).toBe('0')
    remount(rerender)
    expect(none(container)).toBe(true)
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
  })
})

describe('AiGrammarPanel — check again on a latched panel + signed out is not a denial', () => {
  beforeEach(() => {   // earlier once-queues must not leak in
    getGrammarReview.mockReset(); getGrammarReview.mockResolvedValue(READY)
    rejectGrammar.mockReset(); applyGrammar.mockReset()
  })
  const HIDDEN_LINE = "AI grammar check isn't available right now."
  const NOT_CONFIGURED_LINE = "AI checks aren't configured right now."
  const SIGNED_OUT = { status: 'error', message: 'Your session has expired. Reload the page to sign in again.', signedOut: true }
  const none = (c: HTMLElement) => c.querySelector('[data-ai-grammar-panel]') === null
  const checkAgain = () => screen.queryByRole('button', { name: /^Check again$/ }) as HTMLButtonElement | null
  const pending = () => screen.getByTestId('pending').textContent
  /** A reviewer who had the panel (ready), then the server denies on a status change. */
  async function latched(denial: { status: string }) {
    const view = render(<Host status="resolved" />)
    await screen.findByText(/2 of 2 fields have suggestions/)
    await waitFor(() => expect(pending()).toBe('2'))
    getGrammarReview.mockResolvedValueOnce(denial)
    view.rerender(<Host status="email_sent" />)
    return view
  }
  const deferred = () => {
    let resolve: (v: unknown) => void = () => {}
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    return (v: unknown) => resolve(v)
  }

  it('(a) hidden on the very first load (never had access): nothing renders, no button', async () => {
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    const { container } = renderPanel()
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(1))
    // The panel mounts as "Checking grammar…", so waiting for it to be gone is not vacuous (a flush of one
    // microtask was not enough under full-suite load).
    await waitFor(() => expect(none(container)).toBe(true))
    expect(checkAgain()).toBeNull()
  })
  it('(a2) not_configured on the very first load shows the "aren\'t configured" line and Check again (a missing key is never silent)', async () => {
    getGrammarReview.mockResolvedValueOnce({ status: 'not_configured' })
    renderPanel()
    await screen.findByText(NOT_CONFIGURED_LINE)
    expect(checkAgain()).not.toBeNull()
    getGrammarReview.mockResolvedValueOnce(READY)
    fireEvent.click(checkAgain()!)
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(screen.getAllByRole('button', { name: /^Approve$/ }).length).toBeGreaterThan(0)
  })
  it('(k) Codex review: a Check again that lands after the page LEFT its key never strands that key in "Checking…" (status round-trip)', async () => {
    const view = await latched({ status: 'hidden' })                      // latched on email_sent
    await screen.findByText(HIDDEN_LINE)
    const finish = deferred()
    fireEvent.click(checkAgain()!)                                        // a retry on email_sent, still in flight …
    await screen.findByText('Checking…')
    getGrammarReview.mockResolvedValueOnce({ status: 'not_configured' })
    view.rerender(<Host status="resolved" />)                             // … the page moves to another status
    await screen.findByText(NOT_CONFIGURED_LINE)
    await act(async () => { finish({ status: 'hidden' }) })               // the retry lands for a key the page has left
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    view.rerender(<Host status="email_sent" />)                           // back on the retry's key, denied again
    await screen.findByText(HIDDEN_LINE)
    expect(screen.queryByText('Checking…')).toBeNull()
    expect(checkAgain()!.disabled).toBe(false)
  })
  it('(k2) an OLDER Check again landing never overwrites a newer one still in flight (the newer key stays "Checking…", button disabled)', async () => {
    const view = await latched({ status: 'hidden' })                      // latched on email_sent
    await screen.findByText(HIDDEN_LINE)
    const finishOld = deferred()
    fireEvent.click(checkAgain()!)                                        // attempt 1 on email_sent
    await screen.findByText('Checking…')
    getGrammarReview.mockResolvedValueOnce({ status: 'not_configured' })
    view.rerender(<Host status="resolved" />)
    await screen.findByText(NOT_CONFIGURED_LINE)
    const finishNew = deferred()
    fireEvent.click(checkAgain()!)                                        // attempt 2 on resolved, in flight
    await screen.findByText('Checking…')
    await act(async () => { finishOld({ status: 'hidden' }) })            // attempt 1 lands late
    expect(screen.getByText('Checking…')).toBeTruthy()
    expect(checkAgain()!.disabled).toBe(true)                            // no second paid read possible meanwhile
    await act(async () => { finishNew({ status: 'not_configured' }) })
    await screen.findByText('Checked just now — still unavailable.')
    expect(checkAgain()!.disabled).toBe(false)
  })
  it('(b) ready, then a later read returns hidden: the line + Check again, the nudge count 0', async () => {
    await latched({ status: 'hidden' })
    await screen.findByText(HIDDEN_LINE)
    expect(checkAgain()!.disabled).toBe(false)
    expect(pending()).toBe('0')
    expect(screen.queryByText(/fields have suggestions/)).toBeNull()
  })
  it('(c) Check again: ONE fetch, "Checking…" meanwhile, a ready reply brings the suggestions + count back and clears the latch', async () => {
    await latched({ status: 'hidden' })
    await screen.findByText(HIDDEN_LINE)
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
    const reply = deferred()
    fireEvent.click(checkAgain()!)
    await screen.findByText('Checking…')
    expect(checkAgain()!.disabled).toBe(true)
    expect(pending()).toBe('0')
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
    await act(async () => { reply(READY) })
    await screen.findByText(/2 of 2 fields have suggestions/)
    await waitFor(() => expect(pending()).toBe('2'))
    expect(screen.queryByText(HIDDEN_LINE)).toBeNull()
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
  })
  it('(c2) …and the latch really is cleared: a remount shows the suggestions with no fetch, and a status change adopts normally', async () => {
    const { rerender } = await latched({ status: 'hidden' })
    await screen.findByText(HIDDEN_LINE)
    fireEvent.click(checkAgain()!)
    await screen.findByText(/2 of 2 fields have suggestions/)
    rerender(<Host show={false} status="email_sent" />)
    rerender(<Host status="email_sent" />)
    expect(screen.getByText(/2 of 2 fields have suggestions/)).toBeTruthy()
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
    getGrammarReview.mockResolvedValueOnce({ ...READY, items: [item(K1, 'what_text')], checkedFields: 1 })
    rerender(<Host status="reopened" />)
    await screen.findByText(/1 of 1 fields have suggestions/)
    await waitFor(() => expect(pending()).toBe('1'))
  })
  it('(d) Check again → hidden again: still latched, the "still unavailable" note, count 0', async () => {
    await latched({ status: 'hidden' })
    await screen.findByText(HIDDEN_LINE)
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    fireEvent.click(checkAgain()!)
    await screen.findByText('Checked just now — still unavailable.')
    expect(screen.getByText(HIDDEN_LINE)).toBeTruthy()
    expect(checkAgain()!.disabled).toBe(false)
    expect(pending()).toBe('0')
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
  })
  it('(d2) the note goes away on the next attempt, and a later ready reply still restores the panel', async () => {
    await latched({ status: 'hidden' })
    await screen.findByText(HIDDEN_LINE)
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    fireEvent.click(checkAgain()!)
    await screen.findByText('Checked just now — still unavailable.')
    const reply = deferred()
    fireEvent.click(checkAgain()!)
    await screen.findByText('Checking…')
    expect(screen.queryByText('Checked just now — still unavailable.')).toBeNull()
    await act(async () => { reply(READY) })
    await screen.findByText(/2 of 2 fields have suggestions/)
  })
  it('(e) Check again → the fetch rejects: "Couldn\'t check right now.", the latch stays, the button is still enabled — and a later try can restore', async () => {
    await latched({ status: 'hidden' })
    await screen.findByText(HIDDEN_LINE)
    getGrammarReview.mockRejectedValueOnce(new Error('network'))
    fireEvent.click(checkAgain()!)
    await screen.findByText("Couldn't check right now.")
    expect(screen.getByText(HIDDEN_LINE)).toBeTruthy()
    expect(checkAgain()!.disabled).toBe(false)
    expect(pending()).toBe('0')
    fireEvent.click(checkAgain()!)
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(screen.queryByText("Couldn't check right now.")).toBeNull()
  })
  it('(e2) an error REPLY (not a rejection) is the same: latch stays, "Couldn\'t check right now."', async () => {
    await latched({ status: 'hidden' })
    await screen.findByText(HIDDEN_LINE)
    getGrammarReview.mockResolvedValueOnce({ status: 'error', message: "Couldn't check grammar right now." })
    fireEvent.click(checkAgain()!)
    await screen.findByText("Couldn't check right now.")
    expect(screen.getByText(HIDDEN_LINE)).toBeTruthy()
    expect(screen.queryByText("Couldn't check grammar right now.")).toBeNull()   // the error view itself is never shown under the latch
    getGrammarReview.mockResolvedValueOnce(SIGNED_OUT)
    fireEvent.click(checkAgain()!)
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(4))
    await screen.findByText("Couldn't check right now.")
    expect(screen.getByText(HIDDEN_LINE)).toBeTruthy()
  })
  it('(f) not_configured after access: its own line + Check again', async () => {
    await latched({ status: 'not_configured' })
    await screen.findByText(NOT_CONFIGURED_LINE)
    expect(screen.queryByText(HIDDEN_LINE)).toBeNull()
    expect(checkAgain()).not.toBeNull()
    expect(pending()).toBe('0')
  })
  it('(g) ineligible after access: nothing at all', async () => {
    const { container } = await latched({ status: 'ineligible' })
    await waitFor(() => expect(none(container)).toBe(true))
    expect(checkAgain()).toBeNull()
    expect(pending()).toBe('0')
  })
  it('(h) Edit → Cancel (remount) while latched: the line + Check again still render, with no new fetch', async () => {
    const { rerender } = await latched({ status: 'hidden' })
    await screen.findByText(HIDDEN_LINE)
    rerender(<Host show={false} status="email_sent" />)
    expect(screen.queryByText(HIDDEN_LINE)).toBeNull()
    rerender(<Host status="email_sent" />)
    expect(screen.getByText(HIDDEN_LINE)).toBeTruthy()
    expect(checkAgain()!.disabled).toBe(false)
    expect(pending()).toBe('0')
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
  })
  it('(i) Check again is disabled while an approve / reject is in flight, and works afterwards', async () => {
    let resolveReject: (v: unknown) => void = () => {}
    rejectGrammar.mockImplementationOnce(() => new Promise((r) => { resolveReject = r }))
    const { rerender } = render(<Host status="resolved" />)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(rejectGrammar).toHaveBeenCalledTimes(1))
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    rerender(<Host status="email_sent" />)                           // the denial arrives while the reject is pending
    await screen.findByText(HIDDEN_LINE)
    expect(checkAgain()!.disabled).toBe(true)
    fireEvent.click(checkAgain()!)
    expect(getGrammarReview).toHaveBeenCalledTimes(2)                // no forced check while the mutation is pending
    await act(async () => { resolveReject({ ok: true, data: { view: { ...READY, items: [item(K2, 'how_text')] } } }) })
    await waitFor(() => expect(checkAgain()!.disabled).toBe(false))
    fireEvent.click(checkAgain()!)
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(3))
  })
  it('(j) a signedOut error WITH prior access: the message + Try again, never latched; Try again → ready restores', async () => {
    const { container, rerender } = render(<Host status="resolved" />)
    await screen.findByText(/2 of 2 fields have suggestions/)
    getGrammarReview.mockResolvedValueOnce(SIGNED_OUT)
    rerender(<Host status="email_sent" />)
    await screen.findByText(SIGNED_OUT.message)
    expect(screen.queryByRole('button', { name: /^Check again$/ })).toBeNull()
    expect(screen.queryByText(HIDDEN_LINE)).toBeNull()
    expect(pending()).toBe('0')
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))
    await screen.findByText(/2 of 2 fields have suggestions/)
    await waitFor(() => expect(pending()).toBe('2'))
    expect(container.querySelector('[data-ai-grammar-panel]')).not.toBeNull()
    expect(getGrammarReview).toHaveBeenCalledTimes(3)
  })
  it('(j2) a signedOut error with NO prior access: nothing rendered, not even Try again', async () => {
    getGrammarReview.mockResolvedValueOnce(SIGNED_OUT)
    const { container } = renderPanel()
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(none(container)).toBe(true)
    expect(screen.queryByText(SIGNED_OUT.message)).toBeNull()
    expect(screen.queryByRole('button', { name: /Try again/ })).toBeNull()
  })
  it('(j3) an ordinary error view keeps today\'s behaviour (message + Try again) with or without prior access', async () => {
    getGrammarReview.mockResolvedValueOnce({ status: 'error', message: "Couldn't check grammar right now." })
    renderPanel()
    await screen.findByText("Couldn't check grammar right now.")
    expect(screen.getByRole('button', { name: /Try again/ })).toBeTruthy()
  })
})

// 3c recheck: the UIR queue's row bridge outlives a closed sheet only while a decision is in flight on the cache.
describe('AiGrammarPanel — in-flight decisions on the review cache', () => {
  let cache: ReviewCache | undefined
  function Grab() { cache = useReportText()?.reviewCache; return null }
  const renderGrab = () => {
    cache = undefined
    return render(
      <ReportTextProvider initialRev={3} initialValues={{ what_text: 'guard seen sleep' }}>
        <AiGrammarPanel kind="ci" reportId="r1" eligibilityKey="resolved" /><Grab />
      </ReportTextProvider>,
    )
  }
  const deferred = () => { let res: (v: unknown) => void = () => {}; let rej: (e: unknown) => void = () => {}; const p = new Promise((a, b) => { res = a; rej = b }); return { p, res, rej } }

  it('apply: inFlight is 1 while the request is pending, 0 once it succeeds, and listeners hear the settle', async () => {
    const d = deferred()
    applyGrammar.mockImplementationOnce(() => d.p)
    renderGrab()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(cache!.inFlight).toBe(1))
    const heard: number[] = []
    const unsub = subscribeReviews(cache!, () => heard.push(cache!.inFlight))
    await act(async () => { d.res({ ok: true, data: { receipt: { newRev: 4, appliedAt: 't' }, view: { ...READY, rev: 4, items: [item(K2, 'how_text', ['number_missing'])] } } }) })
    expect(cache!.inFlight).toBe(0)
    expect(heard[heard.length - 1]).toBe(0)          // the LAST notification already shows the settled count
    unsub()
  })
  it('apply: a server refusal (r.ok false) and a lost response both settle it back to 0, with a notification', async () => {
    const d1 = deferred()
    applyGrammar.mockImplementationOnce(() => d1.p)
    renderGrab()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(cache!.inFlight).toBe(1))
    const heard: number[] = []
    subscribeReviews(cache!, () => heard.push(cache!.inFlight))
    await act(async () => { d1.res({ error: 'nope' }) })
    expect(cache!.inFlight).toBe(0)
    expect(heard[heard.length - 1]).toBe(0)
    // a rejected promise (network): Retry button appears; the retry is a second decision
    const d2 = deferred()
    applyGrammar.mockImplementationOnce(() => d2.p)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(cache!.inFlight).toBe(1))
    heard.length = 0
    await act(async () => { d2.rej(new Error('network')) })
    expect(cache!.inFlight).toBe(0)
    expect(heard[heard.length - 1]).toBe(0)
  })
  it('reject: inFlight is 1 while pending and 0 after, on success and on failure', async () => {
    const d = deferred()
    rejectGrammar.mockImplementationOnce(() => d.p)
    renderGrab()
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(cache!.inFlight).toBe(1))
    const heard: number[] = []
    subscribeReviews(cache!, () => heard.push(cache!.inFlight))
    await act(async () => { d.res({ ok: true, data: { view: { ...READY, items: [item(K2, 'how_text', ['number_missing'])] } } }) })
    expect(cache!.inFlight).toBe(0)
    expect(heard[heard.length - 1]).toBe(0)
    const d2 = deferred()
    rejectGrammar.mockImplementationOnce(() => d2.p)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Reject$/ }))[0])
    await waitFor(() => expect(cache!.inFlight).toBe(1))
    await act(async () => { d2.rej(new Error('network')) })
    expect(cache!.inFlight).toBe(0)
  })
})

describe('AiGrammarPanel — pendingFields follow the shown fields (U4, 3d-1)', () => {
  const fields = () => screen.getByTestId('fields').textContent
  // MUTATION: never publish the fields (drop the setPendingFields call) -> red.
  it('a ready view publishes its item fields, in order, with NO extra fetch; applying one shrinks the list', async () => {
    renderPanel()
    await screen.findByText(/2 of 2 fields have suggestions/)
    await waitFor(() => expect(fields()).toBe('what_text,how_text'))
    expect(getGrammarReview).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])
    await waitFor(() => expect(fields()).toBe('how_text'))
    expect(screen.getByTestId('pending').textContent).toBe('1')
    expect(getGrammarReview).toHaveBeenCalledTimes(1)
  })
  // MUTATION: key the publishing effect on the count only (drop the fields key) -> red.
  it('same COUNT, different fields: the list follows the fields, not the count', async () => {
    applyGrammar.mockResolvedValue({ ok: true, data: { receipt: { newRev: 4, appliedAt: 't' }, view: { ...READY, rev: 4, current: { what_text: 'The guard was seen sleeping.' }, items: [item(K2, 'why_text'), item('33333333-3333-4333-8333-333333333333', 'how_text')] } } })
    getGrammarReview.mockResolvedValue({ ...READY, items: [item(K1, 'what_text'), item(K2, 'why_text')] })
    renderPanel()
    await waitFor(() => expect(fields()).toBe('what_text,why_text'))
    fireEvent.click((await screen.findAllByRole('button', { name: /^Approve$/ }))[0])   // apply what_text; the reply surfaces a NEW how_text suggestion
    await waitFor(() => expect(fields()).toBe('why_text,how_text'))
    expect(screen.getByTestId('pending').textContent).toBe('2')                          // the count never moved
  })
  // MUTATION: leave the fields untouched when the panel is latched away -> red.
  it('a terminal denial clears the fields together with the count', async () => {
    const { rerender } = render(<Host status="resolved" />)
    await waitFor(() => expect(fields()).toBe('what_text,how_text'))
    getGrammarReview.mockResolvedValueOnce({ status: 'ineligible' })
    rerender(<Host status="email_sent" />)
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('0'))
    expect(fields()).toBe('')
  })
})

// U10 (3d-1 Task 8): "Check again" while the panel is PAUSED. The server side — a paused reservation sends 0 model calls, a reserved
// one sends 1 — is proven in lib/ai-grammar/__tests__/review.paused.test.ts; the SQL proof that a pause writes no run is
// scripts/test_ai_grammar_reserve_review.sql (ai_grammar_reserve_review answers `paused` only when ai_grammar_reserve yielded no run).
describe('AiGrammarPanel — Check again while paused (U10)', () => {
  const PAUSED = { ...READY, items: [item(K1, 'what_text')], checkedFields: 1, uncheckedFields: 1, paused: true }
  const PAUSED_EMPTY = { ...READY, items: [], checkedFields: 1, uncheckedFields: 1, paused: true }
  const noClean = () => {
    expect(screen.queryByText(/no corrections needed/)).toBeNull()
    expect(document.body.textContent).not.toContain('✓ AI grammar')
  }
  // MUTATION: leave `!view.paused` in canRecheck -> the button never exists -> red.
  it('a paused view offers Check again', async () => {
    getGrammarReview.mockResolvedValue(PAUSED_EMPTY)
    renderPanel()
    await screen.findByText(/Paused — monthly AI budget reached/)
    expect(screen.getByRole('button', { name: /Check again/ })).toBeTruthy()
    noClean()
  })
  // MUTATION: treat a still-paused reply as clean/idle (drop the 'still' phase) -> the "still paused" line is missing -> red.
  it('pressing it asks the route once; a reply that is still paused says so, keeps the banner, never claims clean, re-enables the button', async () => {
    getGrammarReview.mockResolvedValue(PAUSED_EMPTY)
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    expect(await screen.findByText('Checked just now — still paused (monthly AI budget reached).')).toBeTruthy()
    expect(getGrammarReview).toHaveBeenCalledTimes(2)             // the mount read + exactly one re-check
    expect(screen.getByText(/Paused — monthly AI budget reached/)).toBeTruthy()
    noClean()
    expect((screen.getByRole('button', { name: /Check again/ }) as HTMLButtonElement).disabled).toBe(false)
  })
  // MUTATION: drop the `pausedAsking` early return in checkPausedAgain -> red (the same-tick second press makes a third getGrammarReview call; the old
  // sequential second click hit an already-removed button, so it passed without any guard).
  it('while the re-check is running the panel reads "Checking…", has no Check again button, and two quick presses make one request', async () => {
    getGrammarReview.mockResolvedValueOnce(PAUSED_EMPTY)
    renderPanel()
    const btn = await screen.findByRole('button', { name: /Check again/ })
    let release!: (v: unknown) => void
    getGrammarReview.mockImplementationOnce(() => new Promise((r) => { release = r }))
    await act(async () => { btn.click(); btn.click() })   // both presses land in ONE tick, before React re-renders the button away
    expect(await screen.findByText('Checking…')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Check again/ })).toBeNull()
    noClean()
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
    await act(async () => { release(PAUSED_EMPTY) })
    await screen.findByText(/still paused/)
    expect(getGrammarReview).toHaveBeenCalledTimes(2)
  })
  // MUTATION: settle 'still' for ANY ready reply (not only a paused one) -> the "still paused" line shows on the normal view -> red.
  it('a reply that is ready and not paused shows the normal cards, with no paused banner and no stale "still paused" line', async () => {
    getGrammarReview.mockResolvedValueOnce(PAUSED)
    renderPanel()
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    getGrammarReview.mockResolvedValue(READY)
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(screen.queryByText(/Paused/)).toBeNull()
    expect(screen.queryByText(/still paused/)).toBeNull()
  })
  // MUTATION: settle a rejected attempt as 'still' instead of idle -> "Checked just now" leaks onto the next paused view -> red.
  it('a rejected re-check shows the failure line, never a clean claim, and Try again asks once more', async () => {
    getGrammarReview.mockResolvedValueOnce(PAUSED_EMPTY)
    renderPanel()
    const btn = await screen.findByRole('button', { name: /Check again/ })
    getGrammarReview.mockRejectedValueOnce(new Error('net'))
    fireEvent.click(btn)
    expect(await screen.findByText(/Couldn't check grammar right now/)).toBeTruthy()
    noClean()
    // the failed attempt's state must not leak onto a later paused view
    getGrammarReview.mockResolvedValueOnce(PAUSED_EMPTY)
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))
    await screen.findByText(/Paused — monthly AI budget reached/)
    expect(screen.queryByText(/Checked just now/)).toBeNull()
    expect(screen.queryByText(/Couldn't check right now/)).toBeNull()
  })
  it('a paused view WITH suggestions keeps its cards and offers Check again too', async () => {
    getGrammarReview.mockResolvedValue(PAUSED)
    renderPanel()
    await screen.findByText(/1 of 1 fields have suggestions/)
    expect(screen.getByRole('button', { name: /Check again/ })).toBeTruthy()
    expect(screen.getByText(/Paused — monthly AI budget reached/)).toBeTruthy()
  })
  it('keeps the pending count and fields in step (7a) when the paused re-check stays paused', async () => {
    getGrammarReview.mockResolvedValue(PAUSED)
    renderPanel()
    await waitFor(() => expect(screen.getByTestId('pending').textContent).toBe('1'))
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    await screen.findByText(/still paused/)
    expect(screen.getByTestId('pending').textContent).toBe('1')
    expect(screen.getByTestId('fields').textContent).toBe('what_text')
  })

  // 3d-2 (c): the resume day comes from the server reply (pausedUntil, the 1st of the next PHT month — proven in
  // lib/ai-grammar/__tests__/review.paused.test.ts); the panel only renders it, with no clock read.
  describe('names the resume day', () => {
    const UNTIL = { pausedUntil: '2026-12-01' }
    // MUTATION: drop the pausedUntil branch in AiGrammarPanel's `limited` (always the dateless text) -> red.
    it('paused + a resume day: "Paused until December 1, 2026 — monthly AI budget reached." beside Check again, as a <time>, never clean', async () => {
      getGrammarReview.mockResolvedValue({ ...PAUSED_EMPTY, ...UNTIL })
      renderPanel()
      const line = await screen.findByText(/Paused until/)
      expect(line.textContent).toContain('Paused until December 1, 2026 — monthly AI budget reached.')
      expect(line.querySelector('time')?.getAttribute('datetime')).toBe('2026-12-01')
      expect(screen.getByRole('button', { name: /Check again/ })).toBeTruthy()
      noClean()
    })
    // MUTATION: format the date locally from a Date (UTC/Date.now) instead of the string -> a year-end value shifts / red.
    it('year end: a resume day of 1 January renders as 1 January of the new year', async () => {
      getGrammarReview.mockResolvedValue({ ...PAUSED, pausedUntil: '2027-01-01' })
      renderPanel()
      expect((await screen.findByText(/Paused until/)).textContent).toContain('Paused until January 1, 2027')
      await screen.findByText(/1 of 1 fields have suggestions/)
    })
    // MUTATION: show the date line whenever pausedUntil is present, regardless of paused -> the not-paused case is red.
    it('not paused: no "Paused until" line even if a stray resume day came with the reply', async () => {
      getGrammarReview.mockResolvedValue({ ...READY, ...UNTIL })
      renderPanel()
      await screen.findByText(/2 of 2 fields have suggestions/)
      expect(screen.queryByText(/Paused/)).toBeNull()
    })
    // MUTATION: make the date mandatory (render "Paused until Invalid Date") -> red.
    it('an older reply without a resume day keeps the dateless text', async () => {
      getGrammarReview.mockResolvedValue(PAUSED_EMPTY)
      renderPanel()
      await screen.findByText(/Paused — monthly AI budget reached/)
      expect(screen.queryByText(/Paused until/)).toBeNull()
    })
    // MUTATION: replace a still-paused reply's view with the pre-check one (keep the old date) -> red.
    it('Check again that comes back still paused shows the date from the NEW reply and makes no extra request', async () => {
      getGrammarReview.mockResolvedValueOnce({ ...PAUSED_EMPTY, ...UNTIL })
      renderPanel()
      expect((await screen.findByText(/Paused until/)).textContent).toContain('Paused until December 1, 2026')
      getGrammarReview.mockResolvedValueOnce({ ...PAUSED_EMPTY, pausedUntil: '2027-01-01' })
      fireEvent.click(screen.getByRole('button', { name: /Check again/ }))
      expect(await screen.findByText(/Checked just now — still paused/)).toBeTruthy()
      expect(getGrammarReview).toHaveBeenCalledTimes(2)
      expect(screen.getByText(/Paused until/).textContent).toContain('Paused until January 1, 2027')
      noClean()
    })
  })
})

// PR A: every AI check the panel runs shows an indeterminate bar + an elapsed counter (progress.tsx). The counter and the "taking longer" line
// live OUTSIDE every aria-live region; one persistent sr-only announcer says "slow" / "finished" / "failed" once.
describe('progress indication (PR A)', () => {
  const SLOW = 'Taking longer than usual — still working'
  const FINISHED = 'Grammar review finished.'
  const FAILED = 'Grammar review failed.'
  const announcer = (c: HTMLElement) => c.querySelector('[data-ai-grammar-announcer]')?.textContent
  const elapsed = (c: HTMLElement) => c.querySelector('[data-ai-elapsed]')?.textContent
  const bars = () => document.querySelectorAll('[data-ai-checking-bar]')
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  /** The next review request hangs until the returned function answers it. */
  const deferred = () => {
    let resolve: (v: unknown) => void = () => {}
    let reject: (e: unknown) => void = () => {}
    getGrammarReview.mockImplementationOnce(() => new Promise((res, rej) => { resolve = res; reject = rej }))
    return { resolve: (v: unknown) => resolve(v), reject: (e: unknown) => reject(e) }
  }
  const UNCHECKED = { ...READY, uncheckedFields: 1 }   // offers the plain Check again
  beforeEach(() => {   // earlier once-queues must not leak in
    getGrammarReview.mockReset(); getGrammarReview.mockResolvedValue(READY)
    rejectGrammar.mockReset(); applyGrammar.mockReset()
    vi.useFakeTimers({ shouldAdvanceTime: true })
  })

  it('(a) load: the bar + "Checking grammar…" in a status region, the counter outside any live region, slow line at 20 s, "finished" when the reply lands', async () => {
    const reply = deferred()
    const { container } = renderPanel()
    expect(await screen.findByRole('progressbar')).toBeTruthy()
    expect(screen.getByText('Checking grammar…').closest('[role="status"]')).not.toBeNull()
    expect(announcer(container)).toBe('')
    await advance(3000)
    expect(elapsed(container)).toBe('3s')
    expect(container.querySelector('[data-ai-elapsed]')!.closest('[aria-live], [role="status"]')).toBeNull()
    await advance(17000)
    expect(elapsed(container)).toBe('20s')
    const slowLine = screen.getAllByText(SLOW).find((el) => !el.hasAttribute('data-ai-grammar-announcer'))!
    expect(slowLine.closest('[aria-live], [role="status"]')).toBeNull()
    expect(announcer(container)).toBe(SLOW)
    await act(async () => { reply.resolve(READY) })
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(bars()).toHaveLength(0)
    expect(elapsed(container)).toBeUndefined()
    expect(announcer(container)).toBe(FINISHED)
  })
  it('(a) load that rejects: Try again, the bar is gone, and the announcer says it failed', async () => {
    const reply = deferred()
    const { container } = renderPanel()
    await screen.findByRole('progressbar')
    await act(async () => { reply.reject(new Error('net')) })
    expect(await screen.findByRole('button', { name: /Try again/ })).toBeTruthy()
    expect(bars()).toHaveLength(0)
    expect(announcer(container)).toBe(FAILED)
  })
  it('the live region does not change every second: identical at 2 s and 10 s', async () => {
    deferred()
    const { container } = renderPanel()
    await screen.findByRole('progressbar')
    await advance(2000)
    const at2 = announcer(container)
    await advance(8000)
    expect(announcer(container)).toBe(at2)
    expect(at2).toBe('')
    expect(elapsed(container)).toBe('10s')
  })
  it('(b) Check again on a ready view keeps the list, shows the bar + "Checking grammar…" in the header, disables the button, and the reply replaces the list', async () => {
    getGrammarReview.mockResolvedValue(UNCHECKED)
    const { container } = renderPanel()
    const check = await screen.findByRole('button', { name: /Check again/ }) as HTMLButtonElement
    const reply = deferred()
    fireEvent.click(check)
    expect(await screen.findByRole('progressbar')).toBeTruthy()
    expect(screen.getByText('Checking grammar…')).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /^Approve$/ })).toHaveLength(2)          // the list is still there
    expect(screen.getByText(/2 of 2 fields have suggestions/)).toBeTruthy()
    expect((screen.getByRole('button', { name: /Check again/ }) as HTMLButtonElement).disabled).toBe(true)
    await advance(2000)
    expect(elapsed(container)).toBe('2s')
    await act(async () => { reply.resolve({ ...READY, items: [item(K1, 'what_text')], checkedFields: 1, uncheckedFields: 0 }) })
    await screen.findByText(/1 of 1 fields have suggestions/)
    expect(bars()).toHaveLength(0)
    expect(screen.queryByText('Checking grammar…')).toBeNull()
    expect(announcer(container)).toBe(FINISHED)
  })
  it('supersession: a check A pending, the page moves to a new key (check B); A settles late — B\'s bar and counter carry on', async () => {
    getGrammarReview.mockResolvedValue(UNCHECKED)
    const { rerender, container } = render(<Host status="resolved" />)
    const check = await screen.findByRole('button', { name: /Check again/ })
    const a = deferred()
    fireEvent.click(check)                                   // A: a forced check on the resolved key, list kept
    await screen.findByRole('progressbar')
    await advance(4000)
    expect(elapsed(container)).toBe('4s')
    const b = deferred()
    rerender(<Host status="reopened" />)                     // B: a new key loads (its own bar)
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(3))
    await screen.findByText('Checking grammar…')
    expect(elapsed(container)).toBeUndefined()               // restarted
    await advance(2000)
    expect(elapsed(container)).toBe('2s')
    await act(async () => { a.resolve(UNCHECKED) })          // A settles late
    expect(bars()).toHaveLength(1)
    await advance(2000)
    expect(elapsed(container)).toBe('4s')
    expect(screen.getByText('Checking grammar…')).toBeTruthy()
    await act(async () => { b.resolve({ ...READY, items: [item(K1, 'what_text')], checkedFields: 1 }) })
    await screen.findByText(/1 of 1 fields have suggestions/)
    expect(bars()).toHaveLength(0)
  })
  it('Edit → Cancel (remount) while loading joins the ONE request: the bar shows, the counter restarts, no second request, no poll', async () => {
    const reply = deferred()
    const { rerender, container } = render(<Host />)
    await screen.findByRole('progressbar')
    await advance(4000)
    expect(elapsed(container)).toBe('4s')
    rerender(<Host show={false} />)
    rerender(<Host />)
    expect(await screen.findByRole('progressbar')).toBeTruthy()
    expect(elapsed(container)).toBeUndefined()               // counted from the remount
    await advance(2000)
    expect(elapsed(container)).toBe('2s')
    await advance(CHECKING_POLL_MS)
    expect(getGrammarReview).toHaveBeenCalledTimes(1)
    await act(async () => { reply.resolve(READY) })
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(bars()).toHaveLength(0)
  })
  it('a key change mid-load restarts the counter; the OLD key\'s late reply never stops the new bar', async () => {
    const a = deferred()
    const { rerender, container } = render(<Host status="resolved" />)
    await screen.findByRole('progressbar')
    await advance(5000)
    expect(elapsed(container)).toBe('5s')
    const b = deferred()
    rerender(<Host status="reopened" />)
    await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
    expect(elapsed(container)).toBeUndefined()
    await advance(2000)
    expect(elapsed(container)).toBe('2s')
    await act(async () => { a.resolve(READY) })               // the old key answers late
    expect(bars()).toHaveLength(1)
    expect(screen.queryByText(/fields have suggestions/)).toBeNull()
    await advance(1000)
    expect(elapsed(container)).toBe('3s')
    await act(async () => { b.resolve(READY) })
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(bars()).toHaveLength(0)
  })
  describe('(c) the automatic re-check after an apply / conflict', () => {
    const CONFLICT_VIEW = { ...READY, rev: 7, current: { what_text: 'someone else wrote this' }, items: [item(K1, 'what_text'), item(K2, 'how_text')], checkedFields: 1, uncheckedFields: 1 }
    const FRESH = { ...CONFLICT_VIEW, uncheckedFields: 0, checkedFields: 2 }
    it('list visible + bar while the re-check is pending; gone when it resolves', async () => {
      applyGrammar.mockResolvedValueOnce({ error: CONFLICT, view: CONFLICT_VIEW })
      const { container } = renderPanel()
      const approve = (await screen.findAllByRole('button', { name: /^Approve$/ }))[0]
      const reply = deferred()
      fireEvent.click(approve)
      await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
      expect(await screen.findByRole('progressbar')).toBeTruthy()
      expect(screen.getByText('Checking grammar…')).toBeTruthy()
      expect(screen.getByText(/1 field not checked yet/)).toBeTruthy()
      expect(screen.getAllByRole('button', { name: /^Approve$/ }).length).toBeGreaterThan(0)
      await advance(3000)
      expect(elapsed(container)).toBe('3s')
      await act(async () => { reply.resolve(FRESH) })
      await waitFor(() => expect(bars()).toHaveLength(0))
      expect(screen.queryByText(/not checked yet/)).toBeNull()
      expect(announcer(container)).toBe(FINISHED)
    })
    it('a reply REFUSED by ordering (a newer mutation landed meanwhile) still clears the bar', async () => {
      applyGrammar.mockResolvedValueOnce({ error: CONFLICT, view: CONFLICT_VIEW })
      rejectGrammar.mockResolvedValueOnce({ ok: true, data: { view: { ...FRESH, items: [item(K2, 'how_text')] } } })
      renderPanel()
      const approve = (await screen.findAllByRole('button', { name: /^Approve$/ }))[0]
      const reply = deferred()
      fireEvent.click(approve)
      await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
      await screen.findByRole('progressbar')
      fireEvent.click(screen.getAllByRole('button', { name: /^Reject$/ })[0])   // a mutation reply arrives AFTER the re-check started
      await screen.findByText(/1 of 2 fields have suggestions/)
      await act(async () => { reply.resolve(CONFLICT_VIEW) })                    // the re-check's read pre-dates it: refused
      await waitFor(() => expect(bars()).toHaveLength(0))
      expect(screen.getByText(/1 of 2 fields have suggestions/)).toBeTruthy()
      expect(screen.getAllByRole('button', { name: /^Approve$/ })).toHaveLength(1)
    })
    it('R1-B2: the automatic re-check REJECTS — the bar goes and the announcer says it failed, never "finished"', async () => {
      applyGrammar.mockResolvedValueOnce({ error: CONFLICT, view: CONFLICT_VIEW })
      const { container } = renderPanel()
      const approve = (await screen.findAllByRole('button', { name: /^Approve$/ }))[0]
      const reply = deferred()
      fireEvent.click(approve)
      await waitFor(() => expect(getGrammarReview).toHaveBeenCalledTimes(2))
      await screen.findByRole('progressbar')
      expect(announcer(container)).toBe('')
      await act(async () => { reply.reject(new Error('net')) })
      await waitFor(() => expect(bars()).toHaveLength(0))
      expect(screen.getByText(/1 field not checked yet/)).toBeTruthy()            // the ready view is kept
      expect(announcer(container)).toBe(FAILED)
    })
    it('joining a prior review that has ALREADY settled makes no bar at all', async () => {
      rejectGrammar.mockResolvedValueOnce({ ok: true, data: { view: { ...READY, items: [], checkedFields: 1, uncheckedFields: 1 } } })
      renderPanel()
      const reject = (await screen.findAllByRole('button', { name: /^Reject$/ }))[0]
      let everShown = false   // a bar that flashes for one commit and clears itself must not pass either
      const watch = new MutationObserver(() => { if (bars().length > 0) everShown = true })
      watch.observe(document.body, { childList: true, subtree: true })
      fireEvent.click(reject)
      expect(await screen.findByText(/1 field not checked yet/)).toBeTruthy()
      await act(async () => { await Promise.resolve() })
      watch.disconnect()
      expect(everShown).toBe(false)
      expect(bars()).toHaveLength(0)
      expect(getGrammarReview).toHaveBeenCalledTimes(1)
    })
  })
  it('(d) paused Check again: "Checking…" + the bar; settling paused-again removes the bar and shows "Checked just now"', async () => {
    const PAUSED_EMPTY = { ...READY, items: [], checkedFields: 1, uncheckedFields: 1, paused: true }
    getGrammarReview.mockResolvedValue(PAUSED_EMPTY)
    const { container } = renderPanel()
    const btn = await screen.findByRole('button', { name: /Check again/ })
    const reply = deferred()
    fireEvent.click(btn)
    expect(await screen.findByText('Checking…')).toBeTruthy()
    expect(await screen.findByRole('progressbar')).toBeTruthy()
    expect(screen.getByText('Checking…').closest('[aria-live]')!.contains(document.querySelector('[data-ai-checking-bar]'))).toBe(false)
    await advance(2000)
    expect(elapsed(container)).toBe('2s')
    await act(async () => { reply.resolve(PAUSED_EMPTY) })
    expect(await screen.findByText(/Checked just now — still paused/)).toBeTruthy()
    expect(bars()).toHaveLength(0)
  })
  it('(e) denial-recovery Check again: "Checking…" + the bar; settling removes the bar', async () => {
    const { rerender, container } = render(<Host status="resolved" />)
    await screen.findByText(/2 of 2 fields have suggestions/)
    getGrammarReview.mockResolvedValueOnce({ status: 'hidden' })
    rerender(<Host status="email_sent" />)
    await screen.findByText("AI grammar check isn't available right now.")
    const reply = deferred()
    fireEvent.click(screen.getByRole('button', { name: /^Check again$/ }))
    expect(await screen.findByText('Checking…')).toBeTruthy()
    expect(await screen.findByRole('progressbar')).toBeTruthy()
    await advance(2000)
    expect(elapsed(container)).toBe('2s')
    await act(async () => { reply.resolve({ status: 'hidden' }) })
    await screen.findByText('Checked just now — still unavailable.')
    expect(bars()).toHaveLength(0)
  })
  it('(f) a server-side `checking` view shows a bar with its own label, no counter, no slow line; after CHECKING_MAX_POLLS the bar goes and Check again is offered', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, items: [], checkedFields: 0, uncheckedFields: 2, checking: true })
    const { container } = renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    expect(screen.getByRole('progressbar', { name: 'Waiting for another check of this report' })).toBeTruthy()
    await advance(5000)
    expect(elapsed(container)).toBeUndefined()
    expect(screen.queryByText(SLOW)).toBeNull()
    for (let i = 0; i < CHECKING_MAX_POLLS; i++) await advance(CHECKING_POLL_MS)
    expect(await screen.findByRole('button', { name: /Check again/ })).toBeTruthy()
    expect(bars()).toHaveLength(0)
    expect(screen.getByText(/Still being checked elsewhere/)).toBeTruthy()
  })
  it('R1-B1: Check again after an exhausted poll RESTARTS polling; the bar is not stuck and Check again returns after the limit', async () => {
    const CHECKING = { ...READY, items: [], checkedFields: 0, uncheckedFields: 2, checking: true }
    getGrammarReview.mockResolvedValue(CHECKING)
    renderPanel()
    await screen.findByText(/Another check of this report is still running/)
    for (let i = 0; i < CHECKING_MAX_POLLS; i++) await advance(CHECKING_POLL_MS)
    fireEvent.click(await screen.findByRole('button', { name: /Check again/ }))
    // The retry comes back `checking` again: the "updates by itself" line and the waiting bar are back, backed by a live poll.
    await screen.findByText(/Another check of this report is still running/)
    expect(screen.getByRole('progressbar', { name: 'Waiting for another check of this report' })).toBeTruthy()
    const afterRetry = getGrammarReview.mock.calls.length
    await advance(CHECKING_POLL_MS)
    expect(getGrammarReview.mock.calls.length).toBeGreaterThan(afterRetry)         // polling restarted
    for (let i = 0; i < CHECKING_MAX_POLLS; i++) await advance(CHECKING_POLL_MS)
    expect(await screen.findByRole('button', { name: /Check again/ })).toBeTruthy() // and gives up (offers the way back) again
    expect(bars()).toHaveLength(0)
    expect(screen.getByText(/Still being checked elsewhere/)).toBeTruthy()
  })
  it('R1-B2: a load that comes back `checking` is not "finished" — the server poll continues; the announcer stays silent', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, items: [], checkedFields: 0, uncheckedFields: 2, checking: true })
    const { container } = renderPanel()
    await screen.findByRole('progressbar', { name: 'Waiting for another check of this report' })
    expect(announcer(container)).toBe('')
  })
  it('R1-F1: Edit → Cancel on an already published ready view is not a check: no request, the announcer stays silent', async () => {
    const { rerender, container } = render(<Host />)
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(announcer(container)).toBe(FINISHED)                                    // the original load did finish
    rerender(<Host show={false} />)
    rerender(<Host />)
    expect(screen.getByText(/2 of 2 fields have suggestions/)).toBeTruthy()
    expect(announcer(container)).toBe('')
    expect(bars()).toHaveLength(0)
    expect(getGrammarReview).toHaveBeenCalledTimes(1)
  })
  it('R2-F1: a server-side `checking` view that the poll sees finish announces "finished" once the bar goes', async () => {
    const CHECKING = { ...READY, items: [], checkedFields: 0, uncheckedFields: 2, checking: true }
    getGrammarReview.mockResolvedValueOnce(CHECKING).mockResolvedValueOnce(CHECKING).mockResolvedValue(READY)
    const { container } = renderPanel()
    await screen.findByRole('progressbar', { name: 'Waiting for another check of this report' })
    expect(announcer(container)).toBe('')
    await advance(CHECKING_POLL_MS)
    expect(announcer(container)).toBe('')                                          // still checking: still silent
    await advance(CHECKING_POLL_MS)
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(bars()).toHaveLength(0)
    expect(announcer(container)).toBe(FINISHED)
  })
  it('R2-F1: a poll that runs out announces that the other check has not finished, and Check again is offered', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, items: [], checkedFields: 0, uncheckedFields: 2, checking: true })
    const { container } = renderPanel()
    await screen.findByRole('progressbar', { name: 'Waiting for another check of this report' })
    for (let i = 0; i < CHECKING_MAX_POLLS; i++) await advance(CHECKING_POLL_MS)
    expect(await screen.findByRole('button', { name: /Check again/ })).toBeTruthy()
    expect(bars()).toHaveLength(0)
    expect(announcer(container)).toBe("The other check hasn't finished yet.")
  })
  it('R2-F2: closing text from one key never survives a move to a key that is already published', async () => {
    const { rerender, container } = render(<Host />)
    await screen.findByText(/2 of 2 fields have suggestions/)                      // 'resolved' is now published
    getGrammarReview.mockRejectedValueOnce(new Error('net'))
    rerender(<Host status="closed" />)                                             // a new key: its request fails
    await screen.findByRole('button', { name: /Try again/ })
    expect(announcer(container)).toBe(FAILED)
    rerender(<Host status="resolved" />)                                           // back to the published key: a cache hit, no request
    await screen.findByText(/2 of 2 fields have suggestions/)
    expect(announcer(container)).toBe('')
  })
  it('R3-F1: a check reply carrying a NEWER rev keeps "finished" after the rev push moves the panel to the reply\'s key', async () => {
    getGrammarReview.mockResolvedValue({ ...READY, rev: 4, current: { what_text: 'The guard was seen sleeping.' } })
    const { container } = renderPanel()                                            // the page is at rev 3
    await screen.findByText(/2 of 2 fields have suggestions/)
    await waitFor(() => expect(screen.getByTestId('rev').textContent).toBe('4'))   // the view effect pushed rev 4 into the provider
    await advance(0)                                                               // ...and the key change it caused has settled
    expect(announcer(container)).toBe(FINISHED)
    expect(getGrammarReview).toHaveBeenCalledTimes(1)
  })
  it('unmounting mid-check leaves no ticker behind', async () => {
    const before = vi.getTimerCount()
    deferred()
    const { unmount } = renderPanel()
    await screen.findByRole('progressbar')
    expect(vi.getTimerCount()).toBeGreaterThan(before)
    unmount()
    expect(vi.getTimerCount()).toBe(before)
  })
  it('reduced motion: the bar\'s inner element carries motion-reduce:animate-none (jsdom cannot evaluate the media query; the class is the contract)', async () => {
    deferred()
    renderPanel()
    await screen.findByRole('progressbar')
    expect(document.querySelector('[data-ai-checking-bar] > div')!.className).toContain('motion-reduce:animate-none')
  })
  it('compact: a compact panel renders the thin h-1 bar, the default the h-1.5 one', async () => {
    deferred()
    const { unmount } = render(
      <ReportTextProvider initialRev={3} initialValues={{ what_text: 'guard seen sleep' }}>
        <AiGrammarPanel kind="ci" reportId="r1" eligibilityKey="resolved" compact />
      </ReportTextProvider>,
    )
    await screen.findByRole('progressbar')
    expect(document.querySelector('[data-ai-checking-bar]')!.classList.contains('h-1')).toBe(true)
    unmount()
    deferred()
    renderPanel()
    await screen.findByRole('progressbar')
    expect(document.querySelector('[data-ai-checking-bar]')!.classList.contains('h-1.5')).toBe(true)
  })
})
