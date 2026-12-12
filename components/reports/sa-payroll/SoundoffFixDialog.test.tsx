import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, act, cleanup } from '@testing-library/react'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { deferred } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'

// The dialog's contract (PR 4a task 10): options per open kind, a Manila date+time pair sent EXACTLY as typed, a mandatory reason,
// Preview before Apply (any input change drops the preview), the fingerprint echoed back, Escape/backdrop blocked while a request
// runs, resume mode for a stranded request, and Rule S when an action PROMISE rejects.
const m = vi.hoisted(() => ({
  preview: vi.fn(), apply: vi.fn(), previewWaiting: vi.fn(), applyWaiting: vi.fn(), breadcrumb: vi.fn(),
}))
// a STABLE router object, like Next's own (an unstable one would re-run the resume effect on every render)
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.breadcrumb }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/correction-actions', () => ({
  previewSoundoffCorrection: m.preview,
  applySoundoffCorrection: m.apply,
  previewWaitingCorrection: m.previewWaiting,
  applyWaitingCorrection: m.applyWaiting,
}))

import SoundoffFixDialog, { type FixTarget } from './SoundoffFixDialog'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const H = 3_600_000
const START_AT = '2026-10-04T00:00:00.000Z' // 08:00 PHT
const NOW = Date.parse(START_AT) + 5 * H
const START: FixTarget = { soundoffId: 'so-1', saName: 'Maria Cruz', kind: 'unpaired_start', at: START_AT, onDutyNow: false }
const END: FixTarget = { soundoffId: 'so-2', saName: 'Maria Cruz', kind: 'orphan_end', at: START_AT, onDutyNow: false }

const cell = (o: Partial<Record<string, unknown>> = {}) => ({
  periodStart: '2026-09-26', periodEnd: '2026-10-10', periodCode: '0926', openBefore: 2, openAfter: 0, workedMinsBefore: 100, workedMinsAfter: 790, ...o,
})
const PREVIEW = (o: Record<string, unknown> = {}) => ({
  fingerprint: 'fp-1', saId: 'sa-9', saName: 'Maria Cruz', kind: 'add_end',
  target: { id: 'so-1', submittedAt: START_AT, type: 'start', shift: 'DS' }, proposedAt: '2026-10-04T09:00:00.000Z', cells: [cell()], ...o,
})
const STORED = { kind: 'add_end', proposedLocal: '2026-10-04T17:00', reason: 'forgot to sound off' }

const radios = () => screen.getAllByRole('radio').map((r) => (r.closest('label') as HTMLElement).textContent)
const previewBtn = () => screen.getByRole('button', { name: /Preview effect|Checking…/ })
const applyBtn = () => screen.getByRole('button', { name: /Apply fix|Applying…/ })
const typeReason = (v = 'forgot to sound off') => fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: v } })
const renderDialog = (p: Partial<React.ComponentProps<typeof SoundoffFixDialog>> = {}) => {
  const onClose = vi.fn(); const onApplied = vi.fn()
  render(<SoundoffFixDialog target={START} nowMs={NOW} onClose={onClose} onApplied={onApplied} {...p} />)
  return { onClose, onApplied }
}
async function toPreview(p: Partial<React.ComponentProps<typeof SoundoffFixDialog>> = {}) {
  m.preview.mockResolvedValue({ preview: PREVIEW() })
  const h = renderDialog(p)
  typeReason()
  fireEvent.click(previewBtn())
  await screen.findByText(/0926: 2 → 0 open duties/)
  // The dialog moves focus to the effect block in a passive effect AFTER the preview paints, and consumes a one-shot flag
  // doing so. Settle that before the test acts again: a following Apply sets the flag for ITS result, and a still-pending
  // preview effect would eat it (focus ended on <body> under load), leaving the alert unfocused.
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('status')))
  return h
}

// jsdom has no layout: offsetParent is always null, which useFocusTrap reads as "not visible". Report every element as laid out.
Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })

beforeEach(() => { stubPing(); vi.resetAllMocks() })

describe('options (spec table) and the on-duty-now note', () => {
  it('Start with no End: Add End, Correct Start time, Mark as day off, Trash', () => {
    renderDialog()
    expect(radios()).toEqual(['Add End', 'Correct Start time', 'Mark as day off', 'Trash (duplicate / mistake)'])
  })
  it('End with no Start: Add Start, Correct End time, Trash', () => {
    renderDialog({ target: END })
    expect(radios()).toEqual(['Add Start', 'Correct End time', 'Trash (duplicate / mistake)'])
  })
  it('on duty now: no Add End, and the not-an-error note with the age', () => {
    renderDialog({ target: { ...START, onDutyNow: true } })
    expect(radios()).toEqual(['Correct Start time', 'Mark as day off', 'Trash (duplicate / mistake)'])
    expect(screen.getByText('Started 5h ago — if the SA is still on shift this is not an error.')).toBeTruthy()
  })
  it('no note when not on duty now', () => {
    renderDialog()
    expect(screen.queryByText(/if the SA is still on shift/)).toBeNull()
  })
})

describe('time pair and reason', () => {
  it('Add End seeds Start + 1 h when that is in the past', () => {
    renderDialog()
    expect((screen.getByLabelText(/^Date/) as HTMLInputElement).value).toBe('2026-10-04')
    expect((screen.getByLabelText(/^Time/) as HTMLInputElement).value).toBe('09:00')
  })
  it('Add End seed is clipped to now (the server-provided nowMs)', () => {
    renderDialog({ nowMs: Date.parse(START_AT) + 30 * 60_000 })
    expect((screen.getByLabelText(/^Time/) as HTMLInputElement).value).toBe('08:30')
  })
  it('Add Start seeds End - 1 h; Correct seeds the row\'s own time', () => {
    renderDialog({ target: END })
    expect((screen.getByLabelText(/^Time/) as HTMLInputElement).value).toBe('07:00')
    fireEvent.click(screen.getByRole('radio', { name: 'Correct End time' }))
    expect((screen.getByLabelText(/^Time/) as HTMLInputElement).value).toBe('08:00')
  })
  it('non-time kinds show no date/time inputs', () => {
    renderDialog()
    fireEvent.click(screen.getByRole('radio', { name: 'Mark as day off' }))
    expect(screen.queryByLabelText(/^Date/)).toBeNull()
    expect(screen.queryByLabelText(/^Time/)).toBeNull()
  })
  it('Preview stays disabled until the reason has a non-space character; the counter reads n/500', () => {
    renderDialog()
    expect(previewBtn()).toBeDisabled()
    expect(screen.getByText('0/500')).toBeTruthy()
    typeReason('   ')
    expect(previewBtn()).toBeDisabled()
    typeReason('ok')
    expect(previewBtn()).not.toBeDisabled()
    expect(screen.getByText('2/500')).toBeTruthy()
    expect((screen.getByLabelText(/Reason/) as HTMLTextAreaElement).maxLength).toBe(500)
  })
})

describe('Preview effect', () => {
  it('sends proposedLocal exactly as typed (Manila local, no conversion) and lists one line per cell', async () => {
    m.preview.mockResolvedValue({ preview: PREVIEW({ cells: [cell(), cell({ periodCode: '1010', openBefore: 1, openAfter: 1, workedMinsBefore: 600, workedMinsAfter: 540 })] }) })
    renderDialog()
    fireEvent.change(screen.getByLabelText(/^Date/), { target: { value: '2026-10-04' } })
    fireEvent.change(screen.getByLabelText(/^Time/), { target: { value: '17:30' } })
    typeReason('forgot to sound off')
    fireEvent.click(previewBtn())
    await screen.findByText('0926: 2 → 0 open duties, worked +11.5 h')
    expect(screen.getByText('1010: 1 → 1 open duties, worked −1.0 h')).toBeTruthy()
    expect(m.preview).toHaveBeenCalledWith({ soundoffId: 'so-1', kind: 'add_end', proposedLocal: '2026-10-04T17:30', reason: 'forgot to sound off' })
  })
  it('a non-time kind sends proposedLocal null', async () => {
    m.preview.mockResolvedValue({ preview: PREVIEW({ kind: 'mark_day_off', proposedAt: null }) })
    renderDialog()
    fireEvent.click(screen.getByRole('radio', { name: 'Mark as day off' }))
    typeReason()
    fireEvent.click(previewBtn())
    await waitFor(() => expect(m.preview).toHaveBeenCalledTimes(1))
    expect(m.preview.mock.calls[0][0]).toMatchObject({ kind: 'mark_day_off', proposedLocal: null })
  })
  it('a refused preview shows the server\'s words in role=alert and keeps the form editable', async () => {
    m.preview.mockResolvedValue({ error: 'That fix would leave more open duties in 0926 than there are now.' })
    renderDialog()
    typeReason()
    fireEvent.click(previewBtn())
    expect((await screen.findByRole('alert')).textContent).toBe('That fix would leave more open duties in 0926 than there are now.')
    expect(applyBtn()).toBeDisabled()
    expect(screen.getByLabelText(/Reason/)).not.toBeDisabled()
    expect(previewBtn()).not.toBeDisabled()
  })
})

describe('Apply fix', () => {
  it('is disabled until a preview exists; Apply sends the preview\'s fingerprint, then onApplied (with saId) before onClose', async () => {
    const order: string[] = []
    m.apply.mockResolvedValue({ ok: true, windows: [{ start: '2026-09-26', end: '2026-10-10' }] })
    m.preview.mockResolvedValue({ preview: PREVIEW() })
    const onApplied = vi.fn(() => order.push('applied')); const onClose = vi.fn(() => order.push('closed'))
    render(<SoundoffFixDialog target={START} nowMs={NOW} onClose={onClose} onApplied={onApplied} />)
    expect(applyBtn()).toBeDisabled()
    typeReason()
    expect(applyBtn()).toBeDisabled()
    fireEvent.click(previewBtn())
    await screen.findByText(/0926: 2 → 0/)
    expect(applyBtn()).not.toBeDisabled()
    fireEvent.click(applyBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(m.apply).toHaveBeenCalledWith({ soundoffId: 'so-1', kind: 'add_end', proposedLocal: '2026-10-04T09:00', reason: 'forgot to sound off', expectedFingerprint: 'fp-1' })
    expect(onApplied).toHaveBeenCalledWith({ windows: [{ start: '2026-09-26', end: '2026-10-10' }], kind: 'add_end', saId: 'sa-9', soundoffId: 'so-1' })
    expect(order).toEqual(['applied', 'closed'])
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled() // the action revalidates; no extra repaint on success
  })
  it.each([
    ['the reason', () => typeReason('a different reason')],
    ['the kind', () => fireEvent.click(screen.getByRole('radio', { name: 'Correct Start time' }))],
    ['the time', () => fireEvent.change(screen.getByLabelText(/^Time/), { target: { value: '10:15' } })],
    ['the date', () => fireEvent.change(screen.getByLabelText(/^Date/), { target: { value: '2026-10-03' } })],
  ])('changing %s after a preview clears it, so a stale fingerprint can never be applied', async (_n, change) => {
    await toPreview()
    change()
    expect(screen.queryByText(/0926: 2 → 0/)).toBeNull()
    expect(applyBtn()).toBeDisabled()
  })
  it('a conflict shows the server\'s message, drops the stale preview and re-enables Preview', async () => {
    m.apply.mockResolvedValue({ error: 'Sound-offs changed — re-check and try again.' })
    const { onClose, onApplied } = await toPreview()
    fireEvent.click(applyBtn())
    expect((await screen.findByRole('alert')).textContent).toBe('Sound-offs changed — re-check and try again.')
    expect(onClose).not.toHaveBeenCalled(); expect(onApplied).not.toHaveBeenCalled()
    expect(screen.queryByText(/0926: 2 → 0/)).toBeNull()
    expect(applyBtn()).toBeDisabled()
    expect(previewBtn()).not.toBeDisabled()
  })
  it('"already waiting" renders a link to that request on the Corrections page (correctionsHref), not just text', async () => {
    m.apply.mockResolvedValue({ error: 'A correction request is already waiting for this sound-off.', waitingCorrectionId: 'corr-7' })
    await toPreview()
    fireEvent.click(applyBtn())
    const alert = await screen.findByRole('alert')
    const link = within(alert).getByRole('link')
    expect(link.getAttribute('href')).toBe('/dashboard/reports/admin/sa-payroll/corrections?correction=corr-7')
    expect(alert.textContent).toContain('already waiting')
  })
})

describe('resume mode (Retry a stranded request)', () => {
  const resume = { correctionId: 'corr-1' }
  it('opens straight into the stored preview; fields are read-only and show the stored proposal; Apply sends the preview\'s fingerprint to applyWaitingCorrection', async () => {
    m.previewWaiting.mockResolvedValue({ preview: PREVIEW({ fingerprint: 'fp-r' }), stored: STORED })
    m.applyWaiting.mockResolvedValue({ ok: true, windows: [] })
    const { onClose, onApplied } = renderDialog({ resume })
    expect(applyBtn()).toBeDisabled() // before the preview lands
    await screen.findByText(/0926: 2 → 0 open duties/)
    expect(m.previewWaiting).toHaveBeenCalledWith({ correctionId: 'corr-1' })
    expect(m.preview).not.toHaveBeenCalled()
    screen.getAllByRole('radio').forEach((r) => expect(r).toBeDisabled())
    expect(screen.getByRole('radio', { name: 'Add End' })).toBeChecked()
    expect((screen.getByLabelText(/^Date/) as HTMLInputElement).readOnly).toBe(true)
    expect((screen.getByLabelText(/^Date/) as HTMLInputElement).value).toBe('2026-10-04')
    expect((screen.getByLabelText(/^Time/) as HTMLInputElement).value).toBe('17:00')
    expect((screen.getByLabelText(/Reason/) as HTMLTextAreaElement).value).toBe('forgot to sound off')
    expect((screen.getByLabelText(/Reason/) as HTMLTextAreaElement).readOnly).toBe(true)
    expect(screen.getByText(/Proposed time:/).querySelector('time')?.textContent).toBe(formatPhtDateTime('2026-10-04T09:00:00.000Z', 'medium'))
    fireEvent.click(applyBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(m.applyWaiting).toHaveBeenCalledWith({ correctionId: 'corr-1', expectedFingerprint: 'fp-r' })
    expect(m.apply).not.toHaveBeenCalled()
    expect(onApplied).toHaveBeenCalledWith(expect.objectContaining({ kind: 'add_end', saId: 'sa-9' }))
  })
  it('a "changed since you looked" refusal clears the preview and shows the NEW one', async () => {
    m.previewWaiting
      .mockResolvedValueOnce({ preview: PREVIEW({ fingerprint: 'fp-old' }), stored: STORED })
      .mockResolvedValueOnce({ preview: PREVIEW({ fingerprint: 'fp-new', cells: [cell({ periodCode: '1010' })] }), stored: STORED })
    m.applyWaiting.mockResolvedValue({ error: 'Sound-offs changed since you looked — open the preview again.' })
    renderDialog({ resume })
    await screen.findByText(/0926: 2 → 0/)
    fireEvent.click(applyBtn())
    await screen.findByText(/1010: 2 → 0/)
    expect(screen.queryByText(/0926: 2 → 0/)).toBeNull()
    expect(screen.getByRole('alert').textContent).toBe('Sound-offs changed since you looked — open the preview again.')
    m.applyWaiting.mockResolvedValue({ ok: true, windows: [] })
    fireEvent.click(applyBtn())
    await waitFor(() => expect(m.applyWaiting).toHaveBeenLastCalledWith({ correctionId: 'corr-1', expectedFingerprint: 'fp-new' }))
  })
  it('a refused preview still shows the stored kind / time / reason read-only, plus the error', async () => {
    m.previewWaiting.mockResolvedValue({ error: 'That sound-off is inside a payroll that was already submitted.', stored: STORED })
    renderDialog({ resume })
    expect((await screen.findByRole('alert')).textContent).toContain('already submitted')
    expect(screen.getByRole('radio', { name: 'Add End' })).toBeChecked()
    expect((screen.getByLabelText(/^Time/) as HTMLInputElement).value).toBe('17:00')
    expect((screen.getByLabelText(/Reason/) as HTMLTextAreaElement).value).toBe('forgot to sound off')
    expect(applyBtn()).toBeDisabled()
  })
})

describe('Escape, backdrop and focus', () => {
  it('Escape closes when idle', () => {
    const { onClose } = renderDialog()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
  it('Escape and the backdrop do nothing while a request is in flight', async () => {
    const d = deferred<unknown>()
    m.preview.mockReturnValue(d.promise)
    const { onClose } = renderDialog()
    typeReason()
    fireEvent.click(previewBtn())
    await waitFor(() => expect(previewBtn()).toHaveAttribute('aria-busy', 'true'))
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('dialog').parentElement as HTMLElement)
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => { d.resolve({ preview: PREVIEW() }) })
    await screen.findByText(/0926: 2 → 0/)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
  it('a backdrop click closes; a click inside the dialog does not', () => {
    const { onClose } = renderDialog()
    fireEvent.click(screen.getByRole('dialog'))
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('dialog').parentElement as HTMLElement)
    expect(onClose).toHaveBeenCalledTimes(1)
  })
  it('focus lands on the first radio and returns to the opener when the dialog closes', () => {
    const opener = document.createElement('button')
    document.body.appendChild(opener)
    opener.focus()
    const { unmount } = render(<SoundoffFixDialog target={START} nowMs={NOW} onClose={vi.fn()} />)
    expect(document.activeElement).toBe(screen.getAllByRole('radio')[0])
    unmount()
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })
})

describe('copy and times', () => {
  it('renders the filed time in PHT for a known UTC instant (and never via toLocale*)', () => {
    renderDialog({ target: { ...START, at: '2026-10-04T12:05:00.000Z' } })
    const t = document.querySelector('p time') as HTMLElement
    expect(t.getAttribute('datetime')).toBe('2026-10-04T12:05:00.000Z')
    expect(t.textContent).toBe(formatPhtDateTime('2026-10-04T12:05:00.000Z', 'medium'))
    expect(t.textContent).toMatch(/^Oct 4, 2026, 8:05\sPM$/)
  })
  it('Trash shows the Moves-to-Trash line; Mark as day off shows the one-day-off hint', () => {
    renderDialog()
    fireEvent.click(screen.getByRole('radio', { name: /^Trash/ }))
    expect(screen.getByText('Moves to Trash — a super-admin can restore it.')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: 'Mark as day off' }))
    expect(screen.queryByText(/Moves to Trash/)).toBeNull()
    expect(screen.getByText(/only one day off per day/)).toBeTruthy()
  })
})

describe('busy state is per button', () => {
  it('Preview busy marks only Preview aria-busy and disables the rest; nothing else is frozen after it settles', async () => {
    const d = deferred<unknown>()
    m.preview.mockReturnValue(d.promise)
    renderDialog()
    typeReason()
    fireEvent.click(previewBtn())
    await waitFor(() => expect(previewBtn()).toHaveAttribute('aria-busy', 'true'))
    expect(applyBtn()).toHaveAttribute('aria-busy', 'false')
    expect(previewBtn()).toBeDisabled()
    await act(async () => { d.resolve({ preview: PREVIEW() }) })
    await screen.findByText(/0926: 2 → 0/)
    expect(previewBtn()).toHaveAttribute('aria-busy', 'false')
    expect(previewBtn()).not.toBeDisabled()
    expect(screen.getByLabelText(/Reason/)).not.toBeDisabled()
  })
  it('Apply busy marks only Apply aria-busy', async () => {
    const d = deferred<unknown>()
    m.apply.mockReturnValue(d.promise)
    await toPreview()
    fireEvent.click(applyBtn())
    await waitFor(() => expect(applyBtn()).toHaveAttribute('aria-busy', 'true'))
    expect(previewBtn()).toHaveAttribute('aria-busy', 'false')
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await act(async () => { d.resolve({ error: 'Sound-offs changed — re-check and try again.' }) })
    await screen.findByRole('alert')
  })
})

describe('Rule S: a REJECTED action', () => {
  it('Preview rejects: fixed words, breadcrumb, one refresh; the exception text never shows; form stays usable', async () => {
    m.preview.mockRejectedValue(new Error('Server Action "abc" was not found on the server'))
    renderDialog()
    typeReason()
    fireEvent.click(previewBtn())
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Preview failed — check your connection and try again.')
    expect(document.body.textContent).not.toContain('was not found')
    expect(m.breadcrumb).toHaveBeenCalledTimes(1)
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:correction-preview')
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
    expect(previewBtn()).not.toBeDisabled()
  })
  it('Apply rejects: fixed words, breadcrumb, one refresh, preview dropped (outcome unknown), dialog stays open', async () => {
    m.apply.mockRejectedValue(new Error('network exploded'))
    const { onClose, onApplied } = await toPreview()
    fireEvent.click(applyBtn())
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Apply failed — check your connection and try again.')
    expect(document.body.textContent).not.toContain('network exploded')
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:correction-apply')
    expect(m.breadcrumb).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(/0926: 2 → 0/)).toBeNull()
    expect(applyBtn()).toBeDisabled()
    expect(onClose).not.toHaveBeenCalled(); expect(onApplied).not.toHaveBeenCalled()
  })
  it('Apply rejects with the server unreachable (h34): fixed words stay, router.refresh never runs, the connection toast shows', async () => {
    const { onClose, onApplied } = await toPreview()
    stubPing({ reachable: false })
    m.apply.mockRejectedValue(new Error('network exploded'))
    fireEvent.click(applyBtn())
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Apply failed — check your connection and try again.')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe('Apply failed — check your connection and try again.')
    expect(document.body.textContent).not.toContain('network exploded')
    expect(onClose).not.toHaveBeenCalled(); expect(onApplied).not.toHaveBeenCalled()
  })
  it('the resume preview rejecting on open is Rule S too', async () => {
    m.previewWaiting.mockRejectedValue(new Error('boom'))
    renderDialog({ resume: { correctionId: 'corr-1' } })
    expect((await screen.findByRole('alert')).textContent).toBe('Preview failed — check your connection and try again.')
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:correction-preview')
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })
})

describe('fix round 1', () => {
  it('admin wording: neutral time labels, never the SA-voice prompt', () => {
    renderDialog()
    expect(screen.getByText('End time (Manila)')).toBeTruthy()
    expect(screen.queryByText(/I forgot my/)).toBeNull()
    fireEvent.click(screen.getByRole('radio', { name: 'Correct Start time' }))
    expect(screen.getByText('Corrected time (Manila)')).toBeTruthy()
  })
  it('admin wording for an orphan End: "Start time (Manila)"', () => {
    renderDialog({ target: END })
    expect(screen.getByText('Start time (Manila)')).toBeTruthy()
  })
  it('sa wording keeps the "I forgot my …" prompt', () => {
    renderDialog({ wording: 'sa' })
    expect(screen.getByText('I forgot my End, it was at')).toBeTruthy()
    expect(screen.queryByText('End time (Manila)')).toBeNull()
  })

  it('the effect block is role=status and takes focus once the preview lands', async () => {
    await toPreview()
    const status = screen.getByRole('status')
    expect(status.textContent).toContain('0926: 2 → 0 open duties')
    await waitFor(() => expect(document.activeElement).toBe(status))
  })
  it('focus moves to the alert when a preview is refused', async () => {
    m.preview.mockResolvedValue({ error: 'Nope.' })
    renderDialog()
    typeReason()
    fireEvent.click(previewBtn())
    const alert = await screen.findByRole('alert')
    await waitFor(() => expect(document.activeElement).toBe(alert))
  })
  it('focus moves to the alert when an apply is refused', async () => {
    m.apply.mockResolvedValue({ error: 'Sound-offs changed — re-check and try again.' })
    await toPreview()
    fireEvent.click(applyBtn())
    const alert = await screen.findByRole('alert')
    await waitFor(() => expect(document.activeElement).toBe(alert))
  })

  it('hours sign is chosen after rounding: a tiny loss reads +0.0 h, never −0.0 h', async () => {
    m.preview.mockResolvedValue({ preview: PREVIEW({ cells: [cell({ workedMinsBefore: 100, workedMinsAfter: 98 }), cell({ periodCode: '1010', workedMinsBefore: 100, workedMinsAfter: 40 })] }) })
    renderDialog()
    typeReason()
    fireEvent.click(previewBtn())
    await screen.findByText('0926: 2 → 0 open duties, worked +0.0 h')
    expect(screen.getByText('1010: 2 → 0 open duties, worked −1.0 h')).toBeTruthy()
    expect(document.body.textContent).not.toContain('−0.0')
  })

  it.each([
    ['an empty date', '^Date', ''],
    ['an empty time', '^Time', ''],
  ])('Preview stays disabled with %s, even with a reason', (_n, label, value) => {
    renderDialog()
    typeReason()
    expect(previewBtn()).not.toBeDisabled()
    fireEvent.change(screen.getByLabelText(new RegExp(label)), { target: { value } })
    expect(previewBtn()).toBeDisabled()
  })

  it('resume mode: every input is readOnly and typing changes nothing', async () => {
    m.previewWaiting.mockResolvedValue({ preview: PREVIEW(), stored: STORED })
    renderDialog({ resume: { correctionId: 'corr-1' } })
    await screen.findByText(/0926: 2 → 0/)
    for (const el of [screen.getByLabelText(/^Date/), screen.getByLabelText(/^Time/), screen.getByLabelText(/Reason/)] as HTMLInputElement[]) {
      expect(el.readOnly).toBe(true)
    }
    screen.getAllByRole('radio').forEach((r) => expect(r).toBeDisabled())
    fireEvent.click(screen.getByRole('radio', { name: 'Trash (duplicate / mistake)' }))
    expect(screen.getByRole('radio', { name: 'Add End' })).toBeChecked()
    expect(screen.getByText(/0926: 2 → 0/)).toBeTruthy() // the preview survived the attempted edit
  })

  it.each([
    ['returns an error', () => m.previewWaiting.mockResolvedValueOnce({ error: 'That request was already handled.', stored: STORED })],
    ['rejects', () => m.previewWaiting.mockRejectedValueOnce(new Error('boom'))],
  ])('resume: a re-preview that %s after a refused apply keeps the original refusal and its Corrections link', async (_n, arrange) => {
    m.previewWaiting.mockResolvedValueOnce({ preview: PREVIEW(), stored: STORED })
    m.applyWaiting.mockResolvedValue({ error: 'A correction request is already waiting for this sound-off.', waitingCorrectionId: 'corr-1' })
    arrange()
    renderDialog({ resume: { correctionId: 'corr-1' } })
    await screen.findByText(/0926: 2 → 0/)
    fireEvent.click(applyBtn())
    await waitFor(() => expect(m.previewWaiting).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(applyBtn()).toHaveAttribute('aria-busy', 'false'))
    await waitFor(() => expect(previewBtn()).not.toBeDisabled())
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('already waiting for this sound-off')
    expect(within(alert).getByRole('link').getAttribute('href')).toBe('/dashboard/reports/admin/sa-payroll/corrections?correction=corr-1')
    expect(screen.queryByText(/0926: 2 → 0/)).toBeNull()
  })

  it('the Corrections link is a 44px tap target (TAP_ALWAYS), not a tap-ok exemption', async () => {
    m.apply.mockResolvedValue({ error: 'A correction request is already waiting for this sound-off.', waitingCorrectionId: 'corr-7' })
    await toPreview()
    fireEvent.click(applyBtn())
    const link = within(await screen.findByRole('alert')).getByRole('link')
    expect(link.className).toContain('min-h-[44px]')
  })
})

// PR 4b task 6: the SA mode (wording 'sa' + submitRequest): SA-worded options, no Preview, "Send request", the fixed note.
describe('SA mode (submitRequest)', () => {
  const saRadios = () => screen.getAllByRole('radio').map((r) => (r.closest('label') as HTMLElement).textContent)
  const sendBtn = () => screen.getByRole('button', { name: /Send request|Sending…/ })
  const renderSa = (p: Partial<React.ComponentProps<typeof SoundoffFixDialog>> = {}) => {
    const onClose = vi.fn(); const onRequested = vi.fn(); const submitRequest = vi.fn()
    render(<SoundoffFixDialog target={START} nowMs={NOW} wording="sa" submitRequest={submitRequest} onRequested={onRequested} onClose={onClose} {...p} />)
    return { onClose, onRequested, submitRequest }
  }

  it('titled "Request a correction", never the admin title', () => {
    renderSa()
    expect(screen.getByRole('dialog', { name: 'Request a correction' })).toBeTruthy()
    expect(screen.queryByText(/Fix open duty/)).toBeNull()
  })
  it('Start with no End offers exactly the four SA-worded options', () => {
    renderSa()
    expect(saRadios()).toEqual([
      'I forgot to file my End — it was at …',
      'My Start time was wrong — it should be …',
      "I wasn't on duty / it was my day off",
      'This Start was filed by mistake',
    ])
  })
  it('End with no Start offers exactly the three SA-worded options', () => {
    renderSa({ target: END })
    expect(saRadios()).toEqual(['I forgot to file my Start — it was at …', 'My End time was wrong — it should be …', 'This End was filed by mistake'])
  })
  it('there is no Preview button and no effect lines; the primary button is "Send request"', () => {
    renderSa()
    expect(screen.queryByRole('button', { name: /Preview/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Apply/ })).toBeNull()
    expect(screen.queryByLabelText('Effect of this fix')).toBeNull()
    expect(sendBtn()).toBeTruthy()
  })
  it('shows the reviewer note', () => {
    renderSa()
    expect(screen.getByText("A reviewer will check this before anything changes. You still can't submit this period until the sound-off is fixed.")).toBeTruthy()
  })
  it('the admin mode never shows the SA copy', () => {
    renderDialog()
    expect(screen.queryByText(/A reviewer will check this/)).toBeNull()
    expect(screen.queryByRole('button', { name: /Send request/ })).toBeNull()
    expect(screen.queryByRole('dialog', { name: 'Request a correction' })).toBeNull()
  })
  it('wording="sa" without submitRequest keeps the admin chrome (the explicit prop is what switches the mode)', () => {
    renderDialog({ wording: 'sa' })
    expect(screen.getByRole('button', { name: /Preview effect/ })).toBeTruthy()
    expect(radios()).toEqual(['Add End', 'Correct Start time', 'Mark as day off', 'Trash (duplicate / mistake)'])
  })
  it('Send is disabled until there is a non-blank reason', () => {
    renderSa()
    expect(sendBtn()).toBeDisabled()
    typeReason('   ')
    expect(sendBtn()).toBeDisabled()
    typeReason('I forgot')
    expect(sendBtn()).not.toBeDisabled()
  })
  it('sends the time exactly as typed (Manila local) and the reason; onRequested then onClose on success', async () => {
    const { submitRequest, onRequested, onClose } = renderSa()
    submitRequest.mockResolvedValue({ ok: true, correctionId: 'c-1', requestedAt: '2026-10-04T10:00:00.000Z' })
    fireEvent.change(screen.getByLabelText(/^Time/), { target: { value: '17:30' } })
    typeReason('forgot to sound off')
    fireEvent.click(sendBtn())
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    expect(submitRequest).toHaveBeenCalledWith({ kind: 'add_end', proposedLocal: '2026-10-04T17:30', reason: 'forgot to sound off' })
    expect(onRequested).toHaveBeenCalledWith({ correctionId: 'c-1', requestedAt: '2026-10-04T10:00:00.000Z', kind: 'add_end' })
    expect(onRequested.mock.invocationCallOrder[0]).toBeLessThan(onClose.mock.invocationCallOrder[0])
    expect(m.preview).not.toHaveBeenCalled()
    expect(m.apply).not.toHaveBeenCalled()
  })
  it('a non-time kind sends proposedLocal null', async () => {
    const { submitRequest } = renderSa()
    submitRequest.mockResolvedValue({ ok: true, correctionId: 'c-2', requestedAt: '2026-10-04T10:00:00.000Z' })
    fireEvent.click(screen.getByLabelText('This Start was filed by mistake'))
    typeReason('duplicate')
    fireEvent.click(sendBtn())
    await waitFor(() => expect(submitRequest).toHaveBeenCalled())
    expect(submitRequest).toHaveBeenCalledWith({ kind: 'trash', proposedLocal: null, reason: 'duplicate' })
  })
  it('an error string renders in a role=alert, the dialog stays open and editable', async () => {
    const { submitRequest, onClose, onRequested } = renderSa()
    submitRequest.mockResolvedValue({ error: 'Could not send the request — try again.', code: 'other' })
    typeReason()
    fireEvent.click(sendBtn())
    expect((await screen.findByRole('alert')).textContent).toContain('Could not send the request — try again.')
    expect(onClose).not.toHaveBeenCalled()
    expect(onRequested).not.toHaveBeenCalled()
    expect(sendBtn()).not.toBeDisabled()
    expect(screen.getByLabelText(/Reason/)).not.toBeDisabled()
  })
  it('a rejected submitRequest shows the fixed network text (never the exception text) and clears busy', async () => {
    const { submitRequest } = renderSa()
    submitRequest.mockRejectedValue(new Error('secret internals'))
    typeReason()
    fireEvent.click(sendBtn())
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Could not reach the server')
    expect(alert.textContent).not.toContain('secret internals')
    await waitFor(() => expect(sendBtn()).not.toBeDisabled())
  })
  it('Escape and the backdrop close when idle, not while sending', async () => {
    const send = deferred<{ ok: true; correctionId: string; requestedAt: string }>()
    const { submitRequest, onClose } = renderSa()
    submitRequest.mockReturnValue(send.promise)
    typeReason()
    fireEvent.click(sendBtn())
    await waitFor(() => expect(sendBtn()).toHaveAttribute('aria-busy', 'true'))
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('dialog').parentElement as HTMLElement)
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => { send.resolve({ ok: true, correctionId: 'c', requestedAt: '2026-10-04T10:00:00.000Z' }) })
    expect(onClose).toHaveBeenCalledTimes(1) // the success close, not the blocked Escape / backdrop
  })
  it('Escape closes when idle', () => {
    const { onClose } = renderSa()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })
  it('focus lands on the first radio and returns to the opener', () => {
    const opener = document.createElement('button'); document.body.appendChild(opener); opener.focus()
    const { unmount } = render(<SoundoffFixDialog target={START} nowMs={NOW} wording="sa" submitRequest={vi.fn()} onClose={vi.fn()} />)
    expect(document.activeElement).toBe(screen.getAllByRole('radio')[0])
    unmount()
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })
})

// B2: the SA's read-only effect preview
describe('SA mode: effect preview before Send', () => {
  const SA_CELL = { periodStart: '2026-09-26', periodEnd: '2026-10-10', periodCode: '0926', openBefore: 2, openAfter: 0, workedMinsBefore: 100, workedMinsAfter: 790 }
  const LINE = '0926: incomplete duties 2 → 0, hours +11.5 h'
  const setup = (p: Partial<React.ComponentProps<typeof SoundoffFixDialog>> = {}) => {
    const previewEffect = vi.fn()
    const submitRequest = vi.fn()
    const onClose = vi.fn()
    render(<SoundoffFixDialog target={START} nowMs={NOW} wording="sa" submitRequest={submitRequest} previewEffect={previewEffect} onClose={onClose} {...p} />)
    return { previewEffect, submitRequest, onClose }
  }
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('waits for the debounce, then previews the seeded time WITHOUT a reason and shows the lines', async () => {
    const { previewEffect } = setup()
    previewEffect.mockResolvedValue({ ok: true, cells: [SA_CELL] })
    await tick(499)
    expect(previewEffect).not.toHaveBeenCalled()
    await tick(1)
    expect(previewEffect).toHaveBeenCalledTimes(1)
    expect(previewEffect).toHaveBeenCalledWith({ kind: 'add_end', proposedLocal: '2026-10-04T09:00' })   // no `reason` key
    expect(screen.getByRole('status', { name: 'What this would change' }).textContent).toContain(LINE)
  })

  it('a burst of edits makes ONE call, for the last value', async () => {
    const { previewEffect } = setup()
    previewEffect.mockResolvedValue({ ok: true, cells: [SA_CELL] })
    const time = screen.getByLabelText(/Time/)
    fireEvent.change(time, { target: { value: '10:00' } })
    await tick(200)
    fireEvent.change(time, { target: { value: '11:15' } })
    await tick(500)
    expect(previewEffect).toHaveBeenCalledTimes(1)
    expect(previewEffect).toHaveBeenCalledWith({ kind: 'add_end', proposedLocal: '2026-10-04T11:15' })
  })

  it('a slow earlier answer cannot overwrite a newer one', async () => {
    const { previewEffect } = setup()
    const first = deferred<unknown>()
    previewEffect.mockReturnValueOnce(first.promise)
    await tick(500)                                            // call 1 in flight
    previewEffect.mockResolvedValueOnce({ ok: true, cells: [{ ...SA_CELL, openAfter: 1 }] })
    fireEvent.change(screen.getByLabelText(/Time/), { target: { value: '12:00' } })
    await tick(500)                                            // call 2 answers first
    await act(async () => { first.resolve({ ok: true, cells: [SA_CELL] }) })
    const text = screen.getByRole('status', { name: 'What this would change' }).textContent
    expect(text).toContain('incomplete duties 2 → 1')
    expect(text).not.toContain(LINE)
  })

  it('a fix with no time (Trash) previews with proposedLocal null', async () => {
    const { previewEffect } = setup()
    previewEffect.mockResolvedValue({ ok: true, cells: [SA_CELL] })
    fireEvent.click(screen.getByLabelText(/filed by mistake/))
    await tick(500)
    expect(previewEffect).toHaveBeenLastCalledWith({ kind: 'trash', proposedLocal: null })
  })

  it('no valid time yet -> no call', async () => {
    const { previewEffect } = setup()
    fireEvent.change(screen.getByLabelText(/Time/), { target: { value: '' } })
    await tick(1000)
    expect(previewEffect).not.toHaveBeenCalled()
  })

  it('a server refusal is shown as a note and does NOT block Send', async () => {
    const { previewEffect, submitRequest } = setup()
    previewEffect.mockResolvedValue({ error: 'This period is already submitted or decided — ask your reviewer.' })
    await tick(500)
    expect(screen.getByRole('status', { name: 'What this would change' }).textContent).toContain('already submitted or decided')
    submitRequest.mockResolvedValue({ ok: true, correctionId: 'c-1', requestedAt: '2026-10-04T10:00:00.000Z' })
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'phone died' } })
    expect(screen.getByRole('button', { name: 'Send request' })).not.toBeDisabled()
  })

  it('a REJECTED preview: fixed retry text, breadcrumb, ONE refresh, a Try again button, and Send still works', async () => {
    const { previewEffect, submitRequest } = setup()
    previewEffect.mockRejectedValue(new Error('secret internals'))
    await tick(500)
    const box = screen.getByRole('status', { name: 'What this would change' })
    expect(box.textContent).toContain('Preview failed — check your connection and try again.')
    expect(box.textContent).not.toContain('secret')
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:correction-sa-preview')
    await tick(0) // fake timers: waitFor cannot poll; the recovery refresh lands after its probe
    expect(router.refresh).toHaveBeenCalledTimes(1)
    // sending is unaffected
    submitRequest.mockResolvedValue({ ok: true, correctionId: 'c-2', requestedAt: '2026-10-04T10:00:00.000Z' })
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'phone died' } })
    const send = screen.getByRole('button', { name: 'Send request' })
    expect(send).not.toBeDisabled()
    // retry re-runs the preview
    previewEffect.mockResolvedValue({ ok: true, cells: [SA_CELL] })
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await tick(500)
    expect(previewEffect).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('status', { name: 'What this would change' }).textContent).toContain(LINE)
  })

  it('without the prop (or in admin mode) there is no effect block and no call', async () => {
    const { unmount } = render(<SoundoffFixDialog target={START} nowMs={NOW} wording="sa" submitRequest={vi.fn()} onClose={vi.fn()} />)
    await tick(1000)
    expect(screen.queryByRole('status', { name: 'What this would change' })).toBeNull()
    unmount()
    const previewEffect = vi.fn()
    render(<SoundoffFixDialog target={START} nowMs={NOW} previewEffect={previewEffect} onClose={vi.fn()} />)
    await tick(1000)
    expect(previewEffect).not.toHaveBeenCalled()
  })
})

afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })
