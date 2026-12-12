import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup, act } from '@testing-library/react'
import type { ReactNode } from 'react'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { deferred } from '@/__tests__/helpers/confirm-dialog'
import { isoToPhtLocal } from '@/lib/datetime/pht'

const m = vi.hoisted(() => ({ preview: vi.fn(), refresh: vi.fn(), approve: vi.fn(), reject: vi.fn(), breadcrumb: vi.fn() }))
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('next/link', () => ({ default: ({ href, children, ...p }: { href: string; children: ReactNode }) => <a href={href} {...p}>{children}</a> }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.breadcrumb }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/correction-actions', () => ({
  previewWaitingCorrection: m.preview, refreshCorrectionsLists: m.refresh, previewRevertCorrection: vi.fn(), revertSoundoffCorrection: vi.fn(),
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/correction-review-actions', () => ({
  approveCorrectionRequest: m.approve, rejectCorrectionRequest: m.reject,
}))

import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import CorrectionRequests, { DECISION_SAVED, DECISION_SAVED_NOT_SENT, REFRESH_HINT, PREVIEW_DEBOUNCE_MS, CHECKING_TIME } from '../CorrectionRequests'
import type { CorrectionListItem, RequestCard } from '@/lib/sa-payroll/corrections/history'
import { REQUEST_ERRORS, REVIEW_ERRORS } from '@/lib/sa-payroll/corrections/request-messages'

// 07:00 PM PHT on 5 May = 11:00 UTC (a UTC render would print 11:00 AM); requested 09:00 AM PHT on 9 May = 01:00 UTC
const PROPOSED = '2026-05-05T11:00:00.000Z'
const REQUESTED = '2026-05-09T01:00:00.000Z'
const pht = (iso: string) => formatPhtDateTime(iso, 'medium')

const item = (id: string, o: Partial<CorrectionListItem> = {}): CorrectionListItem => ({
  id, saId: 'sa1', saName: 'Maria Cruz', soundoffId: `so-${id}`, kind: 'add_end', status: 'requested', reason: 'forgot to sound off',
  requestedAt: REQUESTED, proposedAt: PROPOSED, decidedAt: null, decisionNote: null, reviewerProposedAt: null, decidedByName: null, revertedAt: null, revertedByName: null, revertReason: null,
  fromAt: null, toAt: null, targetInTrash: false, createdInTrash: false, isLatestForRows: true, blockedByCorrectionId: null, requestedByOwnLogin: true, ownLoginUnknown: false,
  targetAt: '2026-05-05T00:00:00.000Z', targetType: 'start', targetSnapshot: {}, ...o,
})
const okP = (fp: string, cells?: unknown[]) => ({
  ok: true as const,
  preview: {
    fingerprint: fp, saId: 'sa1', saName: 'Maria Cruz', kind: 'add_end' as const, proposedAt: PROPOSED,
    target: { id: 't1', submittedAt: '2026-05-05T00:00:00.000Z', type: 'start' as const, shift: 'DS' as const },
    cells: (cells ?? [{ periodStart: '2026-05-01', periodEnd: '2026-05-15', periodCode: '0926', openBefore: 2, openAfter: 0, workedMinsBefore: 0, workedMinsAfter: 690 }]) as never,
  },
})
const card = (id: string, preview: RequestCard['preview'] = okP(`fp-${id}`), o: Partial<RequestCard> = {}): RequestCard => ({ item: item(id), preview, controls: true, ...o })

const setup = (cards: RequestCard[], extra: Partial<React.ComponentProps<typeof CorrectionRequests>> = {}) => render(<CorrectionRequests cards={cards} {...extra} />)
const approveBtn = (id = 'Maria Cruz') => screen.getByRole('button', { name: new RegExp(`^Approve — ${id}`) })

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })
beforeEach(() => {
  cleanup()
  ping = stubPing()
  toast.error.mockClear()
  for (const f of Object.values(m)) f.mockReset()
  router.refresh.mockReset(); router.push.mockReset()
  m.refresh.mockResolvedValue({ ok: true })
})

describe('what a Requested card shows', () => {
  it('the SA, when it was asked (PHT), the fix in words with the proposed time (PHT), the reason, and one line per affected cell', () => {
    setup([card('c1', okP('fp', [
      { periodStart: '2026-05-01', periodEnd: '2026-05-15', periodCode: '0926', openBefore: 2, openAfter: 0, workedMinsBefore: 0, workedMinsAfter: 690 },
      { periodStart: '2026-05-16', periodEnd: '2026-05-31', periodCode: null, openBefore: 1, openAfter: 1, workedMinsBefore: 600, workedMinsAfter: 540 },
    ]))])
    expect(screen.getByRole('link', { name: 'Maria Cruz' }).getAttribute('href')).toBe('/dashboard/reports/admin/sa-payroll/corrections?sa=sa1')
    const li = screen.getByTestId('request-line').closest('li') as HTMLElement
    expect(li.textContent).toContain(`asked ${pht(REQUESTED)}`)
    expect(screen.getByTestId('request-line').textContent).toBe(`Add an End at ${pht(PROPOSED)} — forgot to sound off`)
    expect(screen.getByText('0926: 2 → 0 open duties, worked +11.5 h')).toBeInTheDocument()
    expect(screen.getByText('2026-05-16 to 2026-05-31: 1 → 1 open duties, worked -1.0 h')).toBeInTheDocument()
  })

  it('a card has the anchor id and a ring only when highlighted', () => {
    setup([card('c1')], { highlightId: 'c1' })
    expect(document.getElementById('correction-c1')?.className).toMatch(/ring-2/)
    cleanup()
    setup([card('c1')])
    expect(document.getElementById('correction-c1')?.className).not.toMatch(/ring-2/)
  })

  it('a failed preview shows its message (role=alert) with Approve disabled; Reject stays available', () => {
    setup([card('c1', { ok: false, code: 'would_worsen', message: 'That would leave more open duties.' })])
    expect(screen.getByRole('alert').textContent).toBe('That would leave more open duties.')
    expect(approveBtn()).toBeDisabled()
    expect(screen.getByRole('button', { name: /^Reject — / })).toBeEnabled()
  })

  it('NO CONTROLS (view-only admin, own record): the card and preview show, no Approve / Reject / Preview effect', () => {
    setup([card('c1', okP('fp'), { controls: false }), card('c2', { ok: 'pending' }, { controls: false })])
    expect(screen.getByText('0926: 2 → 0 open duties, worked +11.5 h')).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('unique accessible names per card: "Approve — <SA> <fix>" (and Reject / Preview effect the same way)', () => {
    setup([card('c1'), { item: item('c2', { kind: 'trash', proposedAt: null }), preview: { ok: 'pending' }, controls: true }])
    const label = (re: RegExp) => screen.getAllByRole('button', { name: re }).map((b) => b.getAttribute('aria-label'))
    expect(label(/^Approve — /)).toEqual([`Approve — Maria Cruz Add an End at ${pht(PROPOSED)}`, 'Approve — Maria Cruz Move to Trash'])
    expect(label(/^Reject — /)).toEqual([`Reject — Maria Cruz Add an End at ${pht(PROPOSED)}`, 'Reject — Maria Cruz Move to Trash'])
    expect(label(/^Preview effect — /)).toEqual(['Preview effect — Maria Cruz Move to Trash'])
  })
})

describe('the two odd states', () => {
  it('"no longer an open duty" (not_open): REVIEW_ERRORS.noLonger, Approve hidden, Reject opens pre-filled "fixed another way"', () => {
    setup([card('c1', { ok: false, code: 'not_open', message: 'raw server text' })])
    expect(screen.getByRole('alert').textContent).toBe(REVIEW_ERRORS.noLonger)
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Reject — / }))
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(REVIEW_ERRORS.rejectPrefillFixedElsewhere)
  })

  it('"out of date" (stored snapshot differs): REVIEW_ERRORS.requestOutOfDate, ONLY Reject, pre-filled with the sound-off-changed note', () => {
    setup([card('c1', { ok: 'out_of_date' })])
    expect(screen.getByText(REVIEW_ERRORS.requestOutOfDate)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Reject — / }))
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe(REVIEW_ERRORS.requestOutOfDateRejectNote)
    expect(screen.getByRole('button', { name: 'Send rejection' })).toBeEnabled()
  })

  it('an Approve that comes back stale_snapshot flips the card to "out of date" (Approve gone, form closed)', async () => {
    m.approve.mockResolvedValue({ error: REVIEW_ERRORS.requestOutOfDate, code: 'stale_snapshot' })
    setup([card('c1')])
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(screen.getByText(REVIEW_ERRORS.requestOutOfDate)).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull()
    expect(screen.getByRole('button', { name: /^Reject — / })).toBeEnabled()
  })

  it('an Approve that comes back not_open flips the card to the no-longer-open state', async () => {
    m.approve.mockResolvedValue({ error: REVIEW_ERRORS.noLonger, code: 'not_open' })
    setup([card('c1')])
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(REVIEW_ERRORS.noLonger))
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull()
  })
})

describe('Approve', () => {
  it('is an inline form (not a dialog): an optional note with a 500 counter, then "Approve and apply"', () => {
    setup([card('c1')])
    fireEvent.click(approveBtn())
    expect(screen.queryByRole('dialog')).toBeNull()
    const note = screen.getByRole('textbox', { name: /Note for the SA \(optional\)/ }) as HTMLTextAreaElement
    expect(note.maxLength).toBe(500)
    expect(screen.getByText('0/500')).toBeInTheDocument()
    fireEvent.change(note, { target: { value: 'ok' } })
    expect(screen.getByText('2/500')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve and apply' })).toBeEnabled()
  })

  it('sends the fingerprint of the preview the card DISPLAYED, plus the trimmed note (null when blank)', async () => {
    m.approve.mockResolvedValue({ ok: true, windows: [], notified: true })
    setup([card('c1', okP('fp-shown')), card('c2', okP('fp-other'))])
    fireEvent.click(within(document.getElementById('correction-c1') as HTMLElement).getByRole('button', { name: /^Approve — / }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '  looks right  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(m.approve).toHaveBeenCalledTimes(1))
    expect(m.approve).toHaveBeenCalledWith({ correctionId: 'c1', expectedFingerprint: 'fp-shown', note: 'looks right' })
    cleanup(); m.approve.mockClear()
    setup([card('c1', okP('fp-shown'))])
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(m.approve).toHaveBeenCalledWith({ correctionId: 'c1', expectedFingerprint: 'fp-shown', note: null }))
  })

  it('success removes the card LOCALLY and says "Decision saved"; the page is not re-rendered by it (no router.refresh)', async () => {
    m.approve.mockResolvedValue({ ok: true, windows: [], notified: true })
    setup([card('c1'), card('c2')])
    fireEvent.click(within(document.getElementById('correction-c1') as HTMLElement).getByRole('button', { name: /^Approve — / }))
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(document.getElementById('correction-c1')).toBeNull())
    expect(document.getElementById('correction-c2')).not.toBeNull()
    expect(screen.getByRole('status').textContent).toBe(DECISION_SAVED)
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    expect(m.refresh).not.toHaveBeenCalled()   // c2 is still waiting: no end-of-flow refresh yet
  })

  it('notified === false: "Decision saved, but the SA could not be notified." (the card is still removed)', async () => {
    m.approve.mockResolvedValue({ ok: true, windows: [], notified: false })
    setup([card('c1')])
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(REVIEW_ERRORS.decidedButNotNotified))
    expect(document.getElementById('correction-c1')).toBeNull()
  })

  it.each(['opted_out', 'registry_disabled'])('notified false because the SA / the kind is switched off (%s): accurate copy, NOT "could not be notified"', async (skipped) => {
    m.approve.mockResolvedValue({ ok: true, windows: [], notified: false, skipped })
    setup([card('c1')])
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(DECISION_SAVED_NOT_SENT))
  })

  it('the end-of-flow refresh fires when the last DECIDABLE card is decided, even with a controls:false card still listed', async () => {
    m.approve.mockResolvedValue({ ok: true, windows: [], notified: true })
    setup([card('c1'), card('c2', okP('fp-c2'), { controls: false })])
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
  })

  it('a changedSinceLooked error re-runs the card preview ONCE, replaces the fingerprint, and the next Approve sends the new one', async () => {
    m.approve
      .mockResolvedValueOnce({ error: REVIEW_ERRORS.changedSinceLooked, code: 'stale' })
      .mockResolvedValueOnce({ ok: true, windows: [], notified: true })
    m.preview.mockResolvedValue({ ...okP('fp-new', [{ periodStart: '2026-05-01', periodEnd: '2026-05-15', periodCode: '0926', openBefore: 2, openAfter: 1, workedMinsBefore: 0, workedMinsAfter: 60 }]), stored: {} })
    setup([card('c1', okP('fp-old'))])
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(screen.getByText('0926: 2 → 1 open duties, worked +1.0 h')).toBeInTheDocument())
    expect(m.preview).toHaveBeenCalledTimes(1)
    expect(m.preview).toHaveBeenCalledWith({ correctionId: 'c1' })
    expect(screen.getByText(REVIEW_ERRORS.changedSinceLooked)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(m.approve).toHaveBeenCalledTimes(2))
    expect(m.approve.mock.calls[1][0]).toMatchObject({ expectedFingerprint: 'fp-new' })
  })

  it('the stale re-run comes back not_open: the card shows "no longer open" and can no longer be approved (the refusal code is not lost)', async () => {
    m.approve.mockResolvedValue({ error: REVIEW_ERRORS.changedSinceLooked, code: 'stale' })
    m.preview.mockResolvedValue({ error: 'server text that must not show', code: 'not_open', stored: {} })
    setup([card('c1', okP('fp-old'))])
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(screen.getByText(REVIEW_ERRORS.noLonger)).toBeInTheDocument())
    expect(document.body.textContent).not.toContain('server text that must not show')
    expect(screen.getByRole('button', { name: 'Approve and apply' })).toBeDisabled()   // no fingerprint to approve with
    expect(m.approve).toHaveBeenCalledTimes(1)
  })

  it('code handled: shows the message and drops the card', async () => {
    m.approve.mockResolvedValue({ error: REQUEST_ERRORS.alreadyHandled, code: 'handled' })
    setup([card('c1'), card('c2')])
    fireEvent.click(within(document.getElementById('correction-c1') as HTMLElement).getByRole('button', { name: /^Approve — / }))
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(document.getElementById('correction-c1')).toBeNull())
    expect(screen.getByRole('status').textContent).toBe(REQUEST_ERRORS.alreadyHandled)
  })

  it('any other refusal keeps the card and shows the server copy in role=alert', async () => {
    m.approve.mockResolvedValue({ error: 'You can only edit this with reports-admin access.' })
    setup([card('c1')])
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('You can only edit this with reports-admin access.'))
    expect(document.getElementById('correction-c1')).not.toBeNull()
  })

  it('Rule S: a REJECTED approve shows REQUEST_ERRORS.network (never the exception text), clears busy, leaves a breadcrumb and refreshes the page ONCE (the decision may have landed)', async () => {
    m.approve.mockRejectedValue(new Error('secret stack text'))
    setup([card('c1')])
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(REQUEST_ERRORS.network))
    expect(document.body.textContent).not.toContain('secret stack text')
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:correction-request-approve')
    expect(screen.getByRole('button', { name: 'Approve and apply' })).toBeEnabled()   // finally cleared busy
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
  })

  it('Rule S with the server unreachable (h34): the fixed copy stays, no router.refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    m.approve.mockRejectedValue(new Error('secret stack text'))
    setup([card('c1')])
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(REQUEST_ERRORS.network))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe(REQUEST_ERRORS.network)
  })

  it('Rule S: a REJECTED reject does the same (fixed copy, breadcrumb, one router.refresh)', async () => {
    m.reject.mockRejectedValue(new Error('secret stack text'))
    setup([card('c1')])
    fireEvent.click(screen.getByRole('button', { name: /^Reject — / }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Wrong day' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send rejection' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(REQUEST_ERRORS.network))
    expect(document.body.textContent).not.toContain('secret stack text')
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:correction-request-reject')
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
  })

  it('busy state is per card: while c1 is applying, c2 stays usable and a second click on c1 is ignored', async () => {
    const d = deferred<unknown>()
    m.approve.mockReturnValue(d.promise)
    setup([card('c1'), card('c2')])
    fireEvent.click(within(document.getElementById('correction-c1') as HTMLElement).getByRole('button', { name: /^Approve — / }))
    const submit = screen.getByRole('button', { name: 'Approve and apply' })
    fireEvent.click(submit)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Applying…' })).toBeDisabled())
    fireEvent.click(screen.getByRole('button', { name: 'Applying…' }))
    expect(m.approve).toHaveBeenCalledTimes(1)
    expect(within(document.getElementById('correction-c2') as HTMLElement).getByRole('button', { name: /^Approve — / })).toBeEnabled()
    d.resolve({ ok: true, windows: [], notified: true })
    await waitFor(() => expect(document.getElementById('correction-c1')).toBeNull())
  })
})

describe('Reject', () => {
  it('is an inline form: a textarea with a 500 counter and "Send rejection", disabled until there is a non-blank note', () => {
    setup([card('c1')])
    fireEvent.click(screen.getByRole('button', { name: /^Reject — / }))
    const send = screen.getByRole('button', { name: 'Send rejection' })
    expect(send).toBeDisabled()
    expect(screen.getByText('0/500')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '   ' } })
    expect(send).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Wrong day' } })
    expect(send).toBeEnabled()
  })

  it('calls rejectCorrectionRequest with the trimmed note; success removes the card and says "Decision saved"', async () => {
    m.reject.mockResolvedValue({ ok: true, notified: true })
    setup([card('c1'), card('c2')])
    fireEvent.click(within(document.getElementById('correction-c1') as HTMLElement).getByRole('button', { name: /^Reject — / }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '  Wrong day  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send rejection' }))
    await waitFor(() => expect(document.getElementById('correction-c1')).toBeNull())
    expect(m.reject).toHaveBeenCalledWith({ correctionId: 'c1', note: 'Wrong day' })
    expect(screen.getByRole('status').textContent).toBe(DECISION_SAVED)
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
  })

  it('notified === false adds the "could not be notified" line', async () => {
    m.reject.mockResolvedValue({ ok: true, notified: false })
    setup([card('c1')])
    fireEvent.click(screen.getByRole('button', { name: /^Reject — / }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'No' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send rejection' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(REVIEW_ERRORS.decidedButNotNotified))
  })

  it('Rule S: a REJECTED reject shows REQUEST_ERRORS.network, never e.message', async () => {
    m.reject.mockRejectedValue(new Error('db password in here'))
    setup([card('c1')])
    fireEvent.click(screen.getByRole('button', { name: /^Reject — / }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'No' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send rejection' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(REQUEST_ERRORS.network))
    expect(document.body.textContent).not.toContain('db password')
    expect(screen.getByRole('button', { name: 'Send rejection' })).toBeEnabled()
  })

  it('"Not now" closes the form without calling anything', () => {
    setup([card('c1')])
    fireEvent.click(screen.getByRole('button', { name: /^Reject — / }))
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(m.reject).not.toHaveBeenCalled()
  })
})

describe('refreshing the other lists (never the page the reviewer is standing on, per click)', () => {
  it('refreshCorrectionsLists is called ONCE when the LAST Requested card has been decided', async () => {
    m.approve.mockResolvedValue({ ok: true, windows: [], notified: true })
    setup([card('c1'), card('c2')])
    for (const id of ['c1', 'c2']) {
      fireEvent.click(within(document.getElementById(`correction-${id}`) as HTMLElement).getByRole('button', { name: /^Approve — / }))
      fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
      await waitFor(() => expect(document.getElementById(`correction-${id}`)).toBeNull())
    }
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
  })

  it('after the first decision a "Refresh lists" button appears with the hint; clicking it calls the action', async () => {
    m.reject.mockResolvedValue({ ok: true, notified: true })
    setup([card('c1'), card('c2')])
    expect(screen.queryByRole('button', { name: 'Refresh lists' })).toBeNull()
    fireEvent.click(within(document.getElementById('correction-c1') as HTMLElement).getByRole('button', { name: /^Reject — / }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'No' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send rejection' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh lists' })).toBeInTheDocument())
    expect(screen.getByText(REFRESH_HINT)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh lists' }))
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })

  it('a refresh that fails shows fixed words, never exception text', async () => {
    m.reject.mockResolvedValue({ ok: true, notified: true })
    m.refresh.mockRejectedValue(new Error('internal'))
    setup([card('c1')])
    fireEvent.click(screen.getByRole('button', { name: /^Reject — / }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'No' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send rejection' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(REQUEST_ERRORS.network))
    expect(document.body.textContent).not.toContain('internal')
  })
})

describe('a card beyond the first 20 (preview pending): "Preview effect"', () => {
  it('shows "Preview effect"; clicking makes exactly ONE previewWaitingCorrection call, stores its fingerprint, and Approve sends THAT one', async () => {
    m.preview.mockResolvedValue({ ...okP('fp-lazy'), stored: {} })
    m.approve.mockResolvedValue({ ok: true, windows: [], notified: true })
    setup([card('c21', { ok: 'pending' })])
    expect(screen.getByRole('button', { name: /^Approve — / })).toBeDisabled()   // nothing to approve against yet
    fireEvent.click(screen.getByRole('button', { name: /^Preview effect — / }))
    await waitFor(() => expect(screen.getByText('0926: 2 → 0 open duties, worked +11.5 h')).toBeInTheDocument())
    expect(m.preview).toHaveBeenCalledTimes(1)
    expect(m.preview).toHaveBeenCalledWith({ correctionId: 'c21' })
    fireEvent.click(approveBtn())
    fireEvent.click(screen.getByRole('button', { name: 'Approve and apply' }))
    await waitFor(() => expect(m.approve).toHaveBeenCalledWith({ correctionId: 'c21', expectedFingerprint: 'fp-lazy', note: null }))
    expect(m.preview).toHaveBeenCalledTimes(1)
  })

  it('a refused lazy preview shows the server copy and keeps Approve disabled', async () => {
    m.preview.mockResolvedValue({ error: 'That duty is no longer open, so there is nothing to fix.' })
    setup([card('c21', { ok: 'pending' })])
    fireEvent.click(screen.getByRole('button', { name: /^Preview effect — / }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('That duty is no longer open, so there is nothing to fix.'))
    expect(screen.getByRole('button', { name: /^Approve — / })).toBeDisabled()
  })

  it('a REJECTED lazy preview shows REQUEST_ERRORS.network and the button works again', async () => {
    m.preview.mockRejectedValue(new Error('boom'))
    setup([card('c21', { ok: 'pending' })])
    fireEvent.click(screen.getByRole('button', { name: /^Preview effect — / }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(REQUEST_ERRORS.network))
    expect(screen.getByRole('button', { name: /^Preview effect — / })).toBeEnabled()
  })
})

describe('approve with a different time', () => {
  const INITIAL = isoToPhtLocal(PROPOSED)                      // 2026-05-05T19:00 (PROPOSED is 11:00Z)
  const timeInput = () => screen.getByLabelText(/Time to apply/) as HTMLInputElement
  const setTime = (v: string) => fireEvent.change(timeInput(), { target: { value: v } })
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS + 10) })
  const openApprove = () => fireEvent.click(approveBtn())
  const submit = () => screen.getByRole('button', { name: /Approve and apply|Applying…/ })
  const note = () => screen.getByRole('textbox') as HTMLTextAreaElement
  const previewFor = (fp: string) => ({ preview: okP(fp).preview, stored: { kind: 'add_end', proposedLocal: INITIAL, reason: 'x' } })

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('the field is prefilled with the SA proposal in Manila time (not UTC) and exists only in the Approve form', () => {
    setup([card('c1')])
    expect(screen.queryByLabelText(/Time to apply/)).toBeNull()
    openApprove()
    expect(timeInput().value).toBe(INITIAL)
    expect(INITIAL).toBe('2026-05-05T19:00')
  })

  it('NO time field for a kind without a time (Move to Trash)', () => {
    setup([{ item: item('c2', { kind: 'trash', proposedAt: null }), preview: okP('fp-c2'), controls: true }])
    openApprove()
    expect(screen.queryByLabelText(/Time to apply/)).toBeNull()
  })

  it('an UNCHANGED time keeps today\'s behaviour: note optional, no reviewerProposedLocal, no extra preview call', async () => {
    m.approve.mockResolvedValue({ ok: true, windows: [], notified: true })
    setup([card('c1')])
    openApprove()
    expect(submit()).toBeEnabled()
    await act(async () => { fireEvent.click(submit()) })
    expect(m.approve).toHaveBeenCalledWith({ correctionId: 'c1', expectedFingerprint: 'fp-c1', note: null })
    expect(m.preview).not.toHaveBeenCalled()
  })

  it('changing the time disables Approve AT ONCE (the old preview is not the new time), then re-runs the preview once after the debounce, for the NEW value', async () => {
    m.preview.mockResolvedValue(previewFor('fp-new'))
    setup([card('c1')])
    openApprove()
    setTime('2026-05-05T19:30')
    expect(submit()).toBeDisabled()
    expect(screen.getByText(CHECKING_TIME)).toBeInTheDocument()
    expect(m.preview).not.toHaveBeenCalled()
    fireEvent.change(note(), { target: { value: 'Gate log' } })   // the note rule is met, so only the stale preview keeps Approve off
    expect(submit()).toBeDisabled()
    await settle()
    expect(m.preview).toHaveBeenCalledTimes(1)
    expect(m.preview).toHaveBeenCalledWith({ correctionId: 'c1', reviewerProposedLocal: '2026-05-05T19:30' })
    expect(screen.queryByText(CHECKING_TIME)).toBeNull()
    expect(submit()).toBeEnabled()
  })

  it('three quick edits make ONE call, for the LAST value (debounce)', async () => {
    m.preview.mockResolvedValue(previewFor('fp-new'))
    setup([card('c1')])
    openApprove()
    setTime('2026-05-05T19:10'); await act(async () => { await vi.advanceTimersByTimeAsync(300) })
    setTime('2026-05-05T19:20'); await act(async () => { await vi.advanceTimersByTimeAsync(300) })
    setTime('2026-05-05T19:30'); await settle()
    expect(m.preview).toHaveBeenCalledTimes(1)
    expect(m.preview).toHaveBeenCalledWith({ correctionId: 'c1', reviewerProposedLocal: '2026-05-05T19:30' })
  })

  it('a slow answer for an OLDER time can never overwrite a newer one: Approve sends the newest preview\'s fingerprint', async () => {
    const slow = deferred<unknown>()
    m.preview.mockImplementationOnce(() => slow.promise).mockResolvedValueOnce(previewFor('fp-B'))
    m.approve.mockResolvedValue({ ok: true, windows: [], notified: true })
    setup([card('c1')])
    openApprove()
    setTime('2026-05-05T19:30'); await settle()              // call 1 (never answers yet)
    setTime('2026-05-05T19:45'); await settle()              // call 2 -> fp-B
    await act(async () => { slow.resolve(previewFor('fp-A')) })   // the late answer for 19:30
    fireEvent.change(note(), { target: { value: 'logbook' } })
    await act(async () => { fireEvent.click(submit()) })
    expect(m.approve).toHaveBeenCalledWith({ correctionId: 'c1', expectedFingerprint: 'fp-B', note: 'logbook', reviewerProposedLocal: '2026-05-05T19:45' })
  })

  it('a CHANGED time needs a note: Approve stays disabled while it is blank, then sends the new fingerprint, the note and reviewerProposedLocal', async () => {
    m.preview.mockResolvedValue(previewFor('fp-new'))
    m.approve.mockResolvedValue({ ok: true, windows: [], notified: true })
    setup([card('c1')])
    openApprove()
    setTime('2026-05-05T19:30'); await settle()
    expect(screen.getByLabelText(/Why is the time different/)).toBeInTheDocument()
    expect(submit()).toBeDisabled()
    fireEvent.change(note(), { target: { value: '   ' } })
    expect(submit()).toBeDisabled()
    fireEvent.change(note(), { target: { value: ' Gate log says 19:30 ' } })
    expect(submit()).toBeEnabled()
    await act(async () => { fireEvent.click(submit()) })
    expect(m.approve).toHaveBeenCalledWith({ correctionId: 'c1', expectedFingerprint: 'fp-new', note: 'Gate log says 19:30', reviewerProposedLocal: '2026-05-05T19:30' })
  })

  it('typing the ORIGINAL time back re-previews WITHOUT reviewerProposedLocal and makes the note optional again', async () => {
    m.preview.mockResolvedValue(previewFor('fp-orig'))
    setup([card('c1')])
    openApprove()
    setTime('2026-05-05T19:30'); await settle()
    setTime(INITIAL); await settle()
    expect(m.preview).toHaveBeenLastCalledWith({ correctionId: 'c1' })
    expect(screen.getByLabelText(/Note for the SA \(optional\)/)).toBeInTheDocument()
    expect(submit()).toBeEnabled()
  })

  it('an empty / invalid time makes NO call, disables Approve and says so in fixed words', async () => {
    setup([card('c1')])
    openApprove()
    setTime(''); await settle()
    expect(m.preview).not.toHaveBeenCalled()
    expect(submit()).toBeDisabled()
    expect(screen.getByRole('alert').textContent).toBe('That date and time is not valid.')
  })

  it('a refused preview for the new time shows the server copy and keeps Approve disabled; fixing the time recovers', async () => {
    m.preview.mockResolvedValueOnce({ error: 'The time cannot be in the future.', code: 'time_in_future', stored: {} }).mockResolvedValueOnce(previewFor('fp-ok'))
    setup([card('c1')])
    openApprove()
    setTime('2027-01-01T10:00'); await settle()
    expect(screen.getByRole('alert').textContent).toBe('The time cannot be in the future.')
    expect(submit()).toBeDisabled()
    setTime('2026-05-05T19:30'); await settle()
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.change(note(), { target: { value: 'ok' } })
    expect(submit()).toBeEnabled()
  })

  it('Rule S: a REJECTED preview call shows REQUEST_ERRORS.network (never the exception text), leaves a breadcrumb and refreshes the page ONCE', async () => {
    m.preview.mockRejectedValue(new Error('Server Action not found: secret detail'))
    setup([card('c1')])
    openApprove()
    setTime('2026-05-05T19:30'); await settle()
    expect(screen.getByRole('alert').textContent).toBe(REQUEST_ERRORS.network)
    expect(document.body.textContent).not.toContain('secret detail')
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:correction-request-preview')
    await settle() // the recovery refresh lands after its probe (fake timers: waitFor cannot poll)
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })

  it('"Not now" after an edit restores the SA time and re-previews it, so the next Approve starts from a matching preview', async () => {
    m.preview.mockResolvedValue(previewFor('fp-back'))
    setup([card('c1')])
    openApprove()
    setTime('2026-05-05T19:30'); await settle()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Not now' })) })
    expect(m.preview).toHaveBeenLastCalledWith({ correctionId: 'c1' })
    openApprove()
    expect(timeInput().value).toBe(INITIAL)
  })

  it('the time field is locked while an Approve is in flight (a stale reply must not re-run a preview with an old time)', async () => {
    const d = deferred<unknown>()
    m.approve.mockImplementation(() => d.promise)
    setup([card('c1')])
    openApprove()
    expect(timeInput()).toBeEnabled()
    await act(async () => { fireEvent.click(submit()) })
    expect(timeInput()).toBeDisabled()
    await act(async () => { d.resolve({ ok: true, windows: [], notified: true }) })
  })

  it('"Not now" right after an edit cancels the pending preview: nothing is called once the debounce would have fired', async () => {
    setup([card('c1')])
    openApprove()
    setTime('2026-05-05T19:30')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Not now' })) })
    await act(async () => { await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS + 100) })
    expect(m.preview).not.toHaveBeenCalled()
  })

  it('unmounting with a preview timer pending makes no call', async () => {
    const { unmount } = setup([card('c1')])
    openApprove()
    setTime('2026-05-05T19:30')
    unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(PREVIEW_DEBOUNCE_MS + 100) })
    expect(m.preview).not.toHaveBeenCalled()
  })

  it('"Approve with a different time" is offered ONLY when the card\'s own preview cannot be approved (refused or pending), and opens the same form', () => {
    setup([card('c1', { ok: false, code: 'would_worsen', message: 'That would leave more open duties.' }), card('c2')])
    expect(screen.getAllByRole('button', { name: /^Approve with a different time — / })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: /^Approve with a different time — / }))
    expect(timeInput().value).toBe(INITIAL)
    expect(screen.getByRole('button', { name: /Approve and apply/ })).toBeDisabled()   // nothing approvable until a time is previewed
  })

  it('not offered when the duty is no longer open or the request is out of date (only Reject stays)', () => {
    setup([card('c1', { ok: false, code: 'not_open', message: 'x' }), card('c2', { ok: 'out_of_date' })])
    expect(screen.queryByRole('button', { name: /Approve with a different time/ })).toBeNull()
  })
})
