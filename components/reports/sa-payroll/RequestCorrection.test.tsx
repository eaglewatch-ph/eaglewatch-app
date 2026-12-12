import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, act, cleanup } from '@testing-library/react'
import { useEffect } from 'react'
import type { ReactNode } from 'react'
import { deferred, dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { REQUEST_ERRORS } from '@/lib/sa-payroll/corrections/request-messages'
import type { SoundoffRequestState } from '@/lib/sa-payroll/corrections/request-state'

// PR 4b task 6: the SA's per-duty control + the day-marker chooser, all reading ONE provider map.
const m = vi.hoisted(() => ({ request: vi.fn(), cancel: vi.fn(), preview: vi.fn() }))
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const breadcrumb = vi.hoisted(() => vi.fn())
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/correction-request-actions', () => ({
  requestSoundoffCorrection: m.request,
  cancelCorrectionRequest: m.cancel,
  previewMyCorrection: m.preview,
}))
// the admin actions the dialog imports (never called in SA mode)
vi.mock('@/app/dashboard/reports/admin/sa-payroll/correction-actions', () => ({
  previewSoundoffCorrection: vi.fn(), applySoundoffCorrection: vi.fn(), previewWaitingCorrection: vi.fn(), applyWaitingCorrection: vi.fn(),
}))

import RequestCorrection, { RequestCorrectionLauncher, RequestStatesProvider, useRequestState, type RequestableDuty } from './RequestCorrection'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

// jsdom has no layout: useFocusTrap reads offsetParent === null as "not visible"
Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })

const START: RequestableDuty = { id: 'so-1', kind: 'unpaired_start', at: '2026-05-06T00:10:00.000Z', workDate: '2026-05-06' } // 8:10 AM PHT
const END: RequestableDuty = { id: 'so-2', kind: 'orphan_end', at: '2026-05-06T10:30:00.000Z', workDate: '2026-05-06' } // 6:30 PM PHT
// 17:00 UTC on 1 Oct = 01:00 on 2 Oct in Manila: UTC says the 1st, PHT says the 2nd
const REQUESTED_AT = '2026-10-01T17:00:00.000Z'
// the server render's clock: 30 minutes after START, so the dialog's "Add End" default (Start + 1 h) is clipped to it
const NOW_MS = Date.parse('2026-05-06T00:40:00.000Z')
const PENDING: SoundoffRequestState = { state: 'pending', correctionId: 'c-1', requestedAt: REQUESTED_AT, kind: 'add_end' }

type Flags = Partial<{ initial: Record<string, SoundoffRequestState>; requestsKnown: boolean; canRequest: boolean; ownKnown: boolean }>
function Probe({ id }: { id: string }) {
  const { state } = useRequestState(id)
  return <output data-testid={`probe-${id}`}>{JSON.stringify(state)}</output>
}
const wrap = (children: ReactNode, f: Flags = {}) => (
  <RequestStatesProvider initial={f.initial ?? {}} requestsKnown={f.requestsKnown ?? true} canRequest={f.canRequest ?? true} ownKnown={f.ownKnown ?? true} saName="Maria Cruz" nowMs={NOW_MS}>
    {children}
    <Probe id="so-1" />
    <Probe id="so-2" />
  </RequestStatesProvider>
)
const renderControl = (duty: RequestableDuty = START, f: Flags = {}) => render(wrap(<RequestCorrection duty={duty} />, f))
const probe = (id = 'so-1') => JSON.parse(screen.getByTestId(`probe-${id}`).textContent ?? 'null')

const requestBtn = () => screen.getByRole('button', { name: /^Request a correction/ })
const cancelBtn = () => screen.getByRole('button', { name: /^Cancel request/ })
const sendBtn = () => screen.getByRole('button', { name: /Send request|Sending…/ })
const typeReason = (v = 'forgot to sound off') => fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: v } })
async function sendRequest() {
  fireEvent.click(requestBtn())
  await screen.findByRole('dialog', { name: 'Request a correction' })
  typeReason()
  fireEvent.click(sendBtn())
}

beforeEach(() => { vi.resetAllMocks(); stubPing(); m.preview.mockResolvedValue({ ok: true, cells: [] }) })

describe('what the control shows', () => {
  it('canRequest false and nothing requested: renders nothing', () => {
    const { container } = renderControl(START, { canRequest: false })
    expect(container.querySelector('button')).toBeNull()
    expect(container.textContent).toBe(JSON.stringify({ state: 'none' }) + JSON.stringify({ state: 'none' }))
  })
  it('none + canRequest: a "Request a correction" button whose accessible name carries the kind and time', () => {
    renderControl()
    expect(requestBtn()).toHaveAccessibleName('Request a correction — Start with no End — 6 May 8:10 AM')
    expect(requestBtn().textContent).toBe('Request a correction')
  })
  it('two rows have distinguishable accessible names', () => {
    render(wrap(<><RequestCorrection duty={START} /><RequestCorrection duty={END} /></>))
    const names = screen.getAllByRole('button', { name: /^Request a correction/ }).map((b) => b.getAttribute('aria-label'))
    expect(names).toEqual(['Request a correction — Start with no End — 6 May 8:10 AM', 'Request a correction — End with no Start — 6 May 6:30 PM'])
  })
  it('declined: shows the reviewer note and the PHT date, and offers Request again', () => {
    // 17:30 UTC on 2 Oct is 01:30 on 3 Oct in Manila
    renderControl(START, { initial: { 'so-1': { state: 'declined', decidedAt: '2026-10-02T17:30:00.000Z', note: 'Fixed another way.' } } })
    expect(screen.getByText('Declined 3 Oct: Fixed another way.')).toBeTruthy()
    expect(requestBtn()).toBeTruthy()
  })
  it('pending: "Correction requested 2 Oct — waiting for review" (PHT day, not the UTC day) and a Cancel button, and no declined note', () => {
    renderControl(START, { initial: { 'so-1': PENDING } })
    expect(screen.getByText('Correction requested 2 Oct — waiting for review')).toBeTruthy()
    expect(cancelBtn()).toBeTruthy()
    expect(screen.queryByText(/Declined/)).toBeNull()
    expect(screen.queryByRole('button', { name: /^Request a correction/ })).toBeNull()
  })
  it('an admin viewing (canRequest false) sees the pending text but no Cancel button', () => {
    renderControl(START, { canRequest: false, initial: { 'so-1': PENDING } })
    expect(screen.getByText('Correction requested 2 Oct — waiting for review')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })
  it('a duty without an id renders nothing', () => {
    const { container } = renderControl({ ...START, id: '' })
    expect(container.querySelector('button')).toBeNull()
    expect(screen.queryByText(/Correction requested/)).toBeNull()
  })
})

describe('a viewer who is not the SA (own lookup succeeded, canRequest false)', () => {
  it('sees NO control at all - not even a disabled one - when the requests read failed too', () => {
    const { container } = renderControl(START, { canRequest: false, ownKnown: true, requestsKnown: false })
    expect(container.querySelector('button')).toBeNull()
    expect(container.textContent).not.toContain('Request a correction')
  })
  it('a declined request is shown read-only: the note and date, no Request button', () => {
    renderControl(START, { canRequest: false, initial: { 'so-1': { state: 'declined', decidedAt: '2026-10-02T17:30:00.000Z', note: 'Fixed another way.' } } })
    expect(screen.getByText('Declined 3 Oct: Fixed another way.')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })
  it('declined with neither date nor note reads just "Declined"; with a note but no date, "Declined: <note>"', () => {
    const { unmount } = renderControl(START, { canRequest: false, initial: { 'so-1': { state: 'declined', decidedAt: null, note: null } } })
    expect(screen.getByText('Declined')).toBeTruthy()
    unmount()
    renderControl(START, { canRequest: false, initial: { 'so-1': { state: 'declined', decidedAt: null, note: 'Not needed.' } } })
    expect(screen.getByText('Declined: Not needed.')).toBeTruthy()
  })
  it('a pending line is shown without Cancel', () => {
    renderControl(START, { canRequest: false, initial: { 'so-1': PENDING } })
    expect(screen.getByText('Correction requested 2 Oct — waiting for review')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })
  it('the launcher lists the duties read-only: no Request buttons', () => {
    render(wrap(<RequestCorrectionLauncher duties={[START, END]} onClose={vi.fn()} />, { canRequest: false }))
    expect(screen.queryByRole('button', { name: /^Request a correction/ })).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('disabled states (the lookups failed)', () => {
  it('own lookup failed + pending: Cancel is shown DISABLED with the reload title, even though canRequest is false', () => {
    renderControl(START, { ownKnown: false, canRequest: false, initial: { 'so-1': PENDING } })
    expect(cancelBtn()).toBeDisabled()
    expect(cancelBtn()).toHaveAttribute('title', "Couldn't confirm this is your record — reload")
  })
  it('own-record lookup failed: Request is disabled with the reload title', () => {
    renderControl(START, { ownKnown: false })
    expect(requestBtn()).toBeDisabled()
    expect(requestBtn()).toHaveAttribute('title', "Couldn't confirm this is your record — reload")
  })
  it('own-record lookup failed shows the disabled button even when canRequest is false', () => {
    renderControl(START, { ownKnown: false, canRequest: false })
    expect(requestBtn()).toBeDisabled()
  })
  it('request read failed: Request is disabled with its own title', () => {
    renderControl(START, { requestsKnown: false })
    expect(requestBtn()).toBeDisabled()
    expect(requestBtn()).toHaveAttribute('title', "Couldn't check your requests — reload")
  })
  it('both failed: the own-record title wins', () => {
    renderControl(START, { requestsKnown: false, ownKnown: false })
    expect(requestBtn()).toHaveAttribute('title', "Couldn't confirm this is your record — reload")
  })
  it('useRequestState exposes ownKnown', () => {
    function Show() { const { ownKnown } = useRequestState('x'); return <i>{String(ownKnown)}</i> }
    render(<RequestStatesProvider initial={{}} requestsKnown canRequest ownKnown={false} saName="A" nowMs={NOW_MS}><Show /></RequestStatesProvider>)
    expect(screen.getByText('false')).toBeTruthy()
  })
})

describe('sending a request', () => {
  it('success: the provider holds pending built from the action return, and every control for that sound-off shows it', async () => {
    m.request.mockResolvedValue({ ok: true, correctionId: 'c-9', requestedAt: REQUESTED_AT })
    render(wrap(<><RequestCorrection duty={START} /><RequestCorrection duty={START} /></>))
    fireEvent.click(screen.getAllByRole('button', { name: /^Request a correction/ })[0]!)
    await screen.findByRole('dialog', { name: 'Request a correction' })
    typeReason()
    fireEvent.click(sendBtn())
    await waitFor(() => expect(probe()).toEqual({ state: 'pending', correctionId: 'c-9', requestedAt: REQUESTED_AT, kind: 'add_end' }))
    expect(m.request).toHaveBeenCalledWith({ soundoffId: 'so-1', kind: 'add_end', proposedLocal: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/), reason: 'forgot to sound off' })
    expect(screen.getAllByText('Correction requested 2 Oct — waiting for review')).toHaveLength(2)
    expect(screen.queryByRole('dialog')).toBeNull()
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
  })
  it('too_many: the tooMany text shows in a role=alert and the form stays open', async () => {
    m.request.mockResolvedValue({ error: REQUEST_ERRORS.tooMany, code: 'too_many' })
    renderControl()
    await sendRequest()
    expect((await screen.findByRole('alert')).textContent).toContain(REQUEST_ERRORS.tooMany)
    expect(screen.getByRole('dialog', { name: 'Request a correction' })).toBeTruthy()
    expect(sendBtn()).not.toBeDisabled()
    expect(probe()).toEqual({ state: 'none' })
  })
  it('already_waiting (double click, two tabs): the control switches to the stale state with a Reload link, and says a request is WAITING (not decided)', async () => {
    m.request.mockResolvedValue({ error: REQUEST_ERRORS.alreadyWaiting, code: 'already_waiting' })
    renderControl()
    await sendRequest()
    await waitFor(() => expect(probe()).toEqual({ state: 'stale', why: 'waiting' }))
    expect(screen.getByRole('alert').textContent).toContain('A request is already waiting for this sound-off — reload the page.')
    expect(screen.getByRole('alert').textContent).not.toContain('already decided')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: /^Request a correction/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Cancel request/ })).toBeNull()
  })
  it('a REJECTED requestSoundoffCorrection shows the fixed network text (never e.message), leaves a breadcrumb, repaints ONCE from the server, and the button works again', async () => {
    m.request.mockRejectedValue(new Error('secret internals'))
    renderControl()
    await sendRequest()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(REQUEST_ERRORS.network)
    expect(alert.textContent).not.toContain('secret internals')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:correction-request')
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(sendBtn()).not.toBeDisabled())
    expect(sendBtn()).toHaveAttribute('aria-busy', 'false')
    expect(probe()).toEqual({ state: 'none' })
  })
  it('a REJECTED requestSoundoffCorrection with the server unreachable (h34): fixed network text stays, no router.refresh, the connection toast shows', async () => {
    stubPing({ reachable: false })
    m.request.mockRejectedValue(new Error('secret internals'))
    renderControl()
    await sendRequest()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(REQUEST_ERRORS.network)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain(REQUEST_ERRORS.network)
    expect(screen.getByRole('alert').textContent).not.toContain('secret internals')
  })
  it('a REJECTED request does not refresh on the other outcomes: a refusal or a success never repaints from the server', async () => {
    m.request.mockResolvedValue({ error: REQUEST_ERRORS.tooMany, code: 'too_many' })
    renderControl()
    await sendRequest()
    await screen.findByRole('alert')
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})

describe('the provider adopts new server data (no remount)', () => {
  const prov = (initial: Record<string, SoundoffRequestState>, child: ReactNode) => (
    <RequestStatesProvider initial={initial} requestsKnown canRequest ownKnown saName="Maria Cruz" nowMs={NOW_MS}>{child}<Probe id="so-1" /></RequestStatesProvider>
  )
  it('a changed `initial` replaces the local copy while the children keep their identity; the same content changes nothing', () => {
    let mounts = 0
    function Mount() { useEffect(() => { mounts += 1 }, []); return null }
    const { rerender } = render(prov({}, <Mount />))
    expect(probe()).toEqual({ state: 'none' })
    rerender(prov({ 'so-1': PENDING }, <Mount />))
    expect(probe()).toEqual(PENDING)
    expect(mounts).toBe(1)
    rerender(prov({ 'so-1': { ...PENDING } }, <Mount />))   // a new object with the same content
    expect(probe()).toEqual(PENDING)
    rerender(prov({}, <Mount />))                            // cancelled elsewhere: the server no longer lists it
    expect(probe()).toEqual({ state: 'none' })
    expect(mounts).toBe(1)
  })
  it('local changes survive a re-render whose data did not change', async () => {
    const { rerender } = render(prov({ 'so-1': PENDING }, <RequestCorrection duty={START} />))
    m.cancel.mockResolvedValue({ ok: true })
    fireEvent.click(cancelBtn())
    fireEvent.click(await dialogBtn('Yes, cancel it'))
    await waitFor(() => expect(probe()).toEqual({ state: 'none' }))
    rerender(prov({ 'so-1': PENDING }, <RequestCorrection duty={START} />))
    expect(probe()).toEqual({ state: 'none' })
  })
})

describe('focus after sending', () => {
  it('a dialog closed WITHOUT sending does not leave a focus claim: a request that arrives later from elsewhere does not steal focus', async () => {
    m.request.mockResolvedValue({ ok: true, correctionId: 'c-7', requestedAt: REQUESTED_AT })
    // same tree shape both times (a Fragment with a slot for the launcher), so the control is NOT remounted by the rerender
    const tree = (withLauncher: boolean) => wrap(<><RequestCorrection duty={START} />{withLauncher && <RequestCorrectionLauncher duties={[START]} onClose={vi.fn()} />}</>)
    const { rerender } = render(tree(false))
    fireEvent.click(requestBtn())
    await screen.findByRole('dialog', { name: 'Request a correction' })
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    // the request now arrives through the day-marker launcher, a different entry point that never claims focus for the control
    rerender(tree(true))
    await screen.findByRole('dialog', { name: 'Request a correction' })
    typeReason()
    fireEvent.click(sendBtn())
    await waitFor(() => expect(probe()).toMatchObject({ state: 'pending' }))
    const lines = screen.getAllByText('Correction requested 2 Oct — waiting for review')
    expect(lines.length).toBeGreaterThanOrEqual(1)
    for (const line of lines) expect(document.activeElement).not.toBe(line)
  })
  it('sending focuses the waiting line (the Request button is gone)', async () => {
    m.request.mockResolvedValue({ ok: true, correctionId: 'c-8', requestedAt: REQUESTED_AT })
    renderControl()
    await sendRequest()
    const line = await screen.findByText('Correction requested 2 Oct — waiting for review')
    await waitFor(() => expect(document.activeElement).toBe(line))
  })
})

describe('the dialog clock', () => {
  it("the Add End default is clipped to the provider's nowMs (the server render's clock), not the browser clock", async () => {
    renderControl()
    fireEvent.click(requestBtn())
    await screen.findByRole('dialog', { name: 'Request a correction' })
    // START 00:10Z (8:10 AM PHT) + 1 h would be 9:10 AM; NOW_MS is 00:40Z = 8:40 AM PHT
    expect((screen.getByLabelText(/^Time/) as HTMLInputElement).value).toBe('08:40')
  })
})

describe('the SA effect preview', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  it('opening the dialog asks the server what the seeded fix would change, after the debounce, for THIS duty', async () => {
    renderControl()
    fireEvent.click(requestBtn())
    expect(screen.getByRole('dialog', { name: 'Request a correction' })).toBeTruthy()
    expect(m.preview).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(m.preview).toHaveBeenCalledTimes(1)
    expect(m.preview).toHaveBeenCalledWith({ soundoffId: 'so-1', kind: 'add_end', proposedLocal: '2026-05-06T08:40' })
  })
})

describe('cancelling a request', () => {
  it('confirm dialog "Cancel this request?"; confirming calls the action and the provider state becomes none', async () => {
    m.cancel.mockResolvedValue({ ok: true })
    renderControl(START, { initial: { 'so-1': PENDING } })
    fireEvent.click(cancelBtn())
    const d = await dialog()
    expect(within(d).getByText('Cancel this request?')).toBeTruthy()
    fireEvent.click(await dialogBtn('Yes, cancel it'))
    await waitFor(() => expect(probe()).toEqual({ state: 'none' }))
    expect(m.cancel).toHaveBeenCalledWith({ correctionId: 'c-1' })
    expect(await screen.findByRole('button', { name: /^Request a correction/ })).toBeTruthy()
    expect(screen.queryByText(/Correction requested/)).toBeNull()
  })
  it('the Cancel button is aria-busy while the action runs (per-button, not shared)', async () => {
    const d = deferred<{ ok: true }>()
    m.cancel.mockReturnValue(d.promise)
    render(wrap(<><RequestCorrection duty={START} /><RequestCorrection duty={END} /></>, { initial: { 'so-1': PENDING, 'so-2': { ...PENDING, correctionId: 'c-2' } } }))
    fireEvent.click(screen.getAllByRole('button', { name: /^Cancel request/ })[0]!)
    fireEvent.click(await dialogBtn('Yes, cancel it'))
    // the confirm dialog is still open over the page, so the page's buttons are aria-hidden: query with hidden
    const rowBtns = () => screen.getAllByRole('button', { name: /^Cancel request/, hidden: true })
    await waitFor(() => expect(rowBtns()[0]).toHaveAttribute('aria-busy', 'true'))
    expect(rowBtns()[1]).toHaveAttribute('aria-busy', 'false')
    expect(rowBtns()[1]).not.toBeDisabled()
    d.resolve({ ok: true })
    await waitFor(() => expect(probe()).toEqual({ state: 'none' }))
  })
  it('an error shows in a role=alert and keeps the pending line', async () => {
    m.cancel.mockResolvedValue({ error: REQUEST_ERRORS.couldNotCancel, code: 'other' })
    renderControl(START, { initial: { 'so-1': PENDING } })
    fireEvent.click(cancelBtn())
    fireEvent.click(await dialogBtn('Yes, cancel it'))
    expect((await screen.findByRole('alert')).textContent).toContain(REQUEST_ERRORS.couldNotCancel)
    expect(screen.getByText('Correction requested 2 Oct — waiting for review')).toBeTruthy()
    expect(probe()).toEqual(PENDING)
  })
  it("code 'handled' (the reviewer decided meanwhile): the state becomes stale, the line is replaced by the reload text and nothing can be clicked again", async () => {
    m.cancel.mockResolvedValue({ error: REQUEST_ERRORS.alreadyHandled, code: 'handled' })
    renderControl(START, { initial: { 'so-1': PENDING } })
    fireEvent.click(cancelBtn())
    fireEvent.click(await dialogBtn('Yes, cancel it'))
    await waitFor(() => expect(probe()).toEqual({ state: 'stale', why: 'decided' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(REQUEST_ERRORS.alreadyDecidedReload)
    // href="" is the document's own URL (query included); testing-library does not give an empty-href anchor the link role
    const reload = alert.querySelector('a')
    expect(reload?.textContent).toBe('Reload')
    expect(reload).toHaveAttribute('href', '')
    expect(screen.queryByText(/waiting for review/)).toBeNull()
    expect(screen.queryByRole('button', { name: /^Cancel request/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Request a correction/ })).toBeNull()
    expect(screen.getAllByRole('alert')).toHaveLength(1) // the error is not repeated
    expect(m.cancel).toHaveBeenCalledTimes(1)
  })
  // These actions revalidate the admin surfaces, not the SA payroll page, so a returned result (ok, 'handled' or an error) cannot stand in for the refresh
  // a rejected earlier action left owed: the retry that clears the connection toast must run it (h34).
  it("a cancel that committed with its response lost: the retry returns 'handled', and the owed repaint still runs once", async () => {
    const ping = stubPing({ reachable: false })
    m.cancel.mockRejectedValueOnce(new Error('fetch failed'))
    renderControl(START, { initial: { 'so-1': PENDING } })
    fireEvent.click(cancelBtn())
    fireEvent.click(await dialogBtn('Yes, cancel it'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(router.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    m.cancel.mockResolvedValue({ error: REQUEST_ERRORS.alreadyHandled, code: 'handled' })
    fireEvent.click(cancelBtn())
    fireEvent.click(await dialogBtn('Yes, cancel it'))
    await waitFor(() => expect(probe()).toEqual({ state: 'stale', why: 'decided' }))
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })
  it('a cancel that succeeds while a repaint is owed also runs it once', async () => {
    const ping = stubPing({ reachable: false })
    m.cancel.mockRejectedValueOnce(new Error('fetch failed'))
    renderControl(START, { initial: { 'so-1': PENDING } })
    fireEvent.click(cancelBtn())
    fireEvent.click(await dialogBtn('Yes, cancel it'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    ping.setReachable(true)
    m.cancel.mockResolvedValue({ ok: true })
    fireEvent.click(cancelBtn())
    fireEvent.click(await dialogBtn('Yes, cancel it'))
    await waitFor(() => expect(probe()).toEqual({ state: 'none' }))
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })
  it('a request that succeeds while a repaint is owed (an earlier send was rejected) also runs it once', async () => {
    const ping = stubPing({ reachable: false })
    m.request.mockRejectedValueOnce(new Error('fetch failed'))
    renderControl()
    await sendRequest()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(router.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    m.request.mockResolvedValue({ ok: true, correctionId: 'c-9', requestedAt: REQUESTED_AT })
    await waitFor(() => expect(sendBtn()).not.toBeDisabled())
    fireEvent.click(sendBtn())
    await waitFor(() => expect(probe()).toEqual({ state: 'pending', correctionId: 'c-9', requestedAt: REQUESTED_AT, kind: 'add_end' }))
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })
  it('a REJECTED cancelCorrectionRequest shows the fixed network text (never e.message), leaves a breadcrumb, repaints ONCE, and the Cancel button is clickable again', async () => {
    m.cancel.mockRejectedValue(new Error('secret internals'))
    renderControl(START, { initial: { 'so-1': PENDING } })
    fireEvent.click(cancelBtn())
    fireEvent.click(await dialogBtn('Yes, cancel it'))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain(REQUEST_ERRORS.network)
    expect(alert.textContent).not.toContain('secret internals')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:correction-cancel')
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(cancelBtn()).not.toBeDisabled())
    expect(cancelBtn()).toHaveAttribute('aria-busy', 'false')
    expect(screen.getByText('Correction requested 2 Oct — waiting for review')).toBeTruthy()
  })
  it('Cancel is disabled with the reload title when the lookups failed', () => {
    renderControl(START, { ownKnown: false, initial: { 'so-1': PENDING } })
    expect(cancelBtn()).toBeDisabled()
    expect(cancelBtn()).toHaveAttribute('title', "Couldn't confirm this is your record — reload")
  })
})

describe('the launcher (day-marker chooser)', () => {
  it('one duty: opens the dialog directly', () => {
    const onClose = vi.fn()
    render(wrap(<RequestCorrectionLauncher duties={[START]} onClose={onClose} />))
    expect(screen.getByRole('dialog', { name: 'Request a correction' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
  it('two duties on one day: a chooser listing each first; choosing one opens its dialog', async () => {
    const onClose = vi.fn()
    render(wrap(<RequestCorrectionLauncher duties={[START, END]} onClose={onClose} />))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText('Start with no End — 6 May 8:10 AM')).toBeTruthy()
    expect(screen.getByText('End with no Start — 6 May 6:30 PM')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: /^Request a correction/ })[1]!)
    expect(await screen.findByRole('dialog', { name: 'Request a correction' })).toBeTruthy()
    expect(screen.getByLabelText('This End was filed by mistake')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
  it('the chooser takes focus and scrolls into view when it opens (it sits below the whole grid)', () => {
    const scroll = vi.fn()
    HTMLElement.prototype.scrollIntoView = scroll
    try {
      render(wrap(<RequestCorrectionLauncher duties={[START, END]} onClose={vi.fn()} />))
      expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Choose which sound-off to ask about' }))
      expect(scroll).toHaveBeenCalledTimes(1)
    } finally {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
  })
  it('a day whose duties are all pending: the chooser shows the pending lines instead of Request buttons', () => {
    render(wrap(<RequestCorrectionLauncher duties={[START, END]} onClose={vi.fn()} />, { initial: { 'so-1': PENDING, 'so-2': { ...PENDING, correctionId: 'c-2' } } }))
    expect(screen.getAllByText('Correction requested 2 Oct — waiting for review')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /^Request a correction/ })).toBeNull()
  })
  it('a single duty that is already pending shows its line, not the dialog', () => {
    render(wrap(<RequestCorrectionLauncher duties={[START]} onClose={vi.fn()} />, { initial: { 'so-1': PENDING } }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText('Correction requested 2 Oct — waiting for review')).toBeTruthy()
  })
  it('the single-duty dialog sends, the provider holds pending, and the launcher closes', async () => {
    m.request.mockResolvedValue({ ok: true, correctionId: 'c-3', requestedAt: REQUESTED_AT })
    const onClose = vi.fn()
    render(wrap(<RequestCorrectionLauncher duties={[START]} onClose={onClose} />))
    typeReason()
    fireEvent.click(sendBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(probe()).toMatchObject({ state: 'pending', correctionId: 'c-3' })
  })
  it('the lookups failed: even one duty shows the chooser with a disabled Request button, not the dialog', () => {
    render(wrap(<RequestCorrectionLauncher duties={[START]} onClose={vi.fn()} />, { requestsKnown: false }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(requestBtn()).toBeDisabled()
  })
})

afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })
