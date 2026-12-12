// uir/__tests__/UirDecisionBar.nudge.test.tsx
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

const approveUirAction = vi.hoisted(() => vi.fn())
const reviseUirAction = vi.hoisted(() => vi.fn())
const rejectUirAction = vi.hoisted(() => vi.fn())
const refresh = vi.hoisted(() => vi.fn())
vi.mock('../actions', () => ({ approveUirAction, reviseUirAction, rejectUirAction }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

import UirDecisionBar from '../UirDecisionBar'
import type { NarrativeField } from '@/lib/reports/narrative-fields'
import { ReportTextProvider, useReportText } from '@/components/reports/ai-grammar/ReportTextProvider'

function SetCount({ n }: { n: number }) {
  const t = useReportText()
  return <button type="button" onClick={() => t?.setPendingCount(n)}>set count {n}</button>
}
function SetFields({ fields }: { fields: NarrativeField[] }) {
  const t = useReportText()
  return <button type="button" onClick={() => t?.setPendingFields(fields)}>set fields {fields.join(',')}</button>
}
function Clear() {
  const t = useReportText()
  return <button type="button" onClick={() => t?.setPendingCount(0)}>clear count</button>
}
type Status = 'pending' | 'for_revision'
const tree = (hint: boolean, n: number, status: Status = 'pending') => (
  <ReportTextProvider initialRev={1} initialValues={{}}>
    <div id="ai-grammar-panel" />
    <SetCount n={n} />
    <SetFields fields={['what_text', 'actions_taken']} />
    <SetFields fields={['why_text', 'how_text']} />
    <Clear />
    <UirDecisionBar uirId="u1" reviewStatus={status} canEdit aiReviewHint={hint} />
  </ReportTextProvider>
)
const mount = (hint: boolean, n: number) => {
  const view = render(tree(hint, n))
  fireEvent.click(screen.getByText(`set count ${n}`))
  return view
}
beforeEach(() => {
  vi.clearAllMocks()
  for (const a of [approveUirAction, reviseUirAction, rejectUirAction]) a.mockResolvedValue({})
  Element.prototype.scrollIntoView = vi.fn()
})

describe('UirDecisionBar — unreviewed AI suggestions nudge', () => {
  it('Approve with 2 undecided suggestions asks first and does NOT approve; Continue anyway approves once', async () => {
    mount(true, 2)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("2 AI grammar suggestions on this report haven't been reviewed — continue anyway?")
    expect(approveUirAction).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' }))
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    expect(approveUirAction.mock.calls[0][0]).toBe('u1')
  })
  // MUTATION: render the old unnamed sentence in the bar -> red.
  it('with the provider fields set, the nudge NAMES them; a changed field list with the SAME count changes the copy', () => {
    mount(true, 2)
    fireEvent.click(screen.getByText('set fields what_text,actions_taken'))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(screen.getByRole('alert')).toHaveTextContent("2 AI grammar suggestions on WHAT and Actions Taken haven't been reviewed — continue anyway?")
    fireEvent.click(screen.getByText('set fields why_text,how_text'))        // same count (2), different fields
    expect(screen.getByRole('alert')).toHaveTextContent("2 AI grammar suggestions on WHY and HOW haven't been reviewed — continue anyway?")
  })
  it('a count with EMPTY fields keeps the old wording', () => {
    mount(true, 2)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(screen.getByRole('alert')).toHaveTextContent("2 AI grammar suggestions on this report haven't been reviewed — continue anyway?")
  })
  it('hint off ⇒ fields are ignored too (never nudges)', async () => {
    mount(false, 2)
    fireEvent.click(screen.getByText('set fields what_text,actions_taken'))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
  })
  // MUTATION: remove the .focus() call from the Review suggestions handler -> red.
  it('Review suggestions moves FOCUS to the panel container (tabIndex -1) in the same frame as the scroll', async () => {
    const view = render(tree(true, 1))
    const panel = view.container.querySelector('#ai-grammar-panel') as HTMLElement
    panel.tabIndex = -1                                      // the page gives the wrapper this; the test host mirrors it
    fireEvent.click(screen.getByText('set count 1'))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    const frames: FrameRequestCallback[] = []
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { frames.push(cb); return frames.length })
    const focus = vi.spyOn(panel, 'focus')
    fireEvent.click(screen.getByRole('button', { name: 'Review suggestions' }))
    expect(document.activeElement?.id).not.toBe('ai-grammar-panel')   // nothing happens before the frame
    await act(async () => { frames.splice(0).forEach((cb) => cb(0)) })
    raf.mockRestore()
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(document.activeElement?.id).toBe('ai-grammar-panel')
  })
  it('Review suggestions scrolls to the panel and acts on nothing', async () => {
    mount(true, 1)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    // Frames are queued so the test decides when "the next frame" happens; the spy records whether the alert was still up.
    const frames: FrameRequestCallback[] = []
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => { frames.push(cb); return frames.length })
    const alertUpAtScroll: boolean[] = []
    Element.prototype.scrollIntoView = vi.fn(() => { alertUpAtScroll.push(screen.queryByRole('alert') !== null) })
    fireEvent.click(screen.getByRole('button', { name: 'Review suggestions' }))
    await act(async () => { frames.splice(0).forEach((cb) => cb(0)) })
    raf.mockRestore()
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1)
    expect(alertUpAtScroll).toEqual([false])   // the page is measured with the alert already gone
    expect(approveUirAction).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
  })
  it('no undecided suggestions ⇒ Approve acts at once', async () => {
    mount(true, 0)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
  })
  it('hint off ⇒ never nudges, whatever the provider count says', async () => {
    mount(false, 3)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
  })
  it('Send for Revision: nudged at the CONFIRM step, the typed note survives, Continue sends THAT note', async () => {
    mount(true, 2)
    fireEvent.click(screen.getByRole('button', { name: 'Send for Revision' }))
    fireEvent.change(screen.getByPlaceholderText('What needs to be revised?'), { target: { value: 'fix the time' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Send for Revision' })[0])
    await screen.findByRole('alert')
    expect(reviseUirAction).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' }))
    await waitFor(() => expect(reviseUirAction).toHaveBeenCalledTimes(1))
    expect((reviseUirAction.mock.calls[0][2] as FormData).get('reviewer_notes')).toBe('fix the time')
  })
  it('Reject: nudged at confirm; Continue sends the reason', async () => {
    mount(true, 1)
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.change(screen.getByPlaceholderText('Explain why this UIR is rejected…'), { target: { value: 'duplicate' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }))
    await screen.findByRole('alert')
    expect(rejectUirAction).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' }))
    await waitFor(() => expect(rejectUirAction).toHaveBeenCalledTimes(1))
    expect((rejectUirAction.mock.calls[0][2] as FormData).get('rejection_reason')).toBe('duplicate')
  })
  it('the acknowledgement is single-use: after a failed approve the next click asks again', async () => {
    approveUirAction.mockResolvedValueOnce({ error: 'nope' })
    mount(true, 2)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Continue anyway' }))
    await screen.findByText('nope')
    // the error paints before the transition settles: until then the button reads "Working…" (and is disabled), so wait for it
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
  })

  // ---- finding 2: Continue must execute ONLY the decision the nudge was raised for ----
  it('Approve → nudge → switch to Reject: the nudge is dropped, Continue can never approve, and rejecting nudges for ITS OWN decision', async () => {
    mount(true, 2)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))           // mode change
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.change(screen.getByPlaceholderText('Explain why this UIR is rejected…'), { target: { value: 'duplicate' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' }))
    await waitFor(() => expect(rejectUirAction).toHaveBeenCalledTimes(1))
    expect(approveUirAction).not.toHaveBeenCalled()
  })
  it('Reject → nudge → Cancel → Approve: the abandoned rejection is not executed by the approve nudge', async () => {
    mount(true, 1)
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    fireEvent.change(screen.getByPlaceholderText('Explain why this UIR is rejected…'), { target: { value: 'dup' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Continue anyway' }))
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    expect(rejectUirAction).not.toHaveBeenCalled()
  })
  it('editing the reason while nudged drops the nudge; Continue never sends the OLD reason', async () => {
    mount(true, 1)
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    const box = screen.getByPlaceholderText('Explain why this UIR is rejected…')
    fireEvent.change(box, { target: { value: 'dup' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }))
    await screen.findByRole('alert')
    fireEvent.change(box, { target: { value: 'duplicate report' } })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Continue anyway' }))
    await waitFor(() => expect(rejectUirAction).toHaveBeenCalledTimes(1))
    expect((rejectUirAction.mock.calls[0][2] as FormData).get('rejection_reason')).toBe('duplicate report')
  })
  it('clearing the reason to blank drops the nudge (nothing left to confirm)', async () => {
    mount(true, 1)
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    const box = screen.getByPlaceholderText('Explain why this UIR is rejected…')
    fireEvent.change(box, { target: { value: 'dup' } })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm rejection' }))
    await screen.findByRole('alert')
    fireEvent.change(box, { target: { value: '   ' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: 'Confirm rejection' })).toBeDisabled()
  })

  // ---- finding 3: the nudge follows eligibility (pending), not just the audience hint ----
  it('pending → for_revision → pending WITHOUT remounting the provider: no stale count, no stale nudge', async () => {
    const { rerender } = mount(true, 2)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await screen.findByRole('alert')
    rerender(tree(true, 2, 'for_revision'))                                   // sent back for revision: the panel is gone
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))          // the bar is still actionable for for_revision
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))    // acts at once: the count was reset
    expect(screen.queryByRole('alert')).toBeNull()
    rerender(tree(true, 2, 'pending'))                                        // back to pending, SAME provider instance
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(2))    // still no phantom count from before
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByText('set count 2'))                          // the re-mounted panel reports again
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByRole('alert')).toBeTruthy()
  })
  it('the count reaching 0 while nudged (every suggestion decided) drops the nudge, and a later non-zero count does NOT resurrect the old decision', async () => {
    mount(true, 2)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await screen.findByRole('alert')
    fireEvent.click(screen.getByText('clear count'))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Continue anyway' })).toBeNull()
    fireEvent.click(screen.getByText('set count 2'))       // suggestions reappear (a re-check)
    expect(screen.queryByRole('alert')).toBeNull()          // the abandoned approve is gone; only a fresh click asks again
    expect(approveUirAction).not.toHaveBeenCalled()
  })
})
