import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { deferred } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'

const m = vi.hoisted(() => ({ preview: vi.fn(), revert: vi.fn(), breadcrumb: vi.fn() }))
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: m.breadcrumb }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/correction-actions', () => ({
  previewRevertCorrection: m.preview,
  revertSoundoffCorrection: m.revert,
}))

import CorrectionHistory, { REVERT_REJECTED } from './CorrectionHistory'
import type { CorrectionListItem } from '@/lib/sa-payroll/corrections/history'
import { correctionsHref } from '@/lib/sa-payroll/corrections/links'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

// 08:10 AM PHT on 6 May = 00:10 UTC (a UTC render would print 12:10 AM); 07:00 PM PHT on 5 May = 11:00 UTC (a UTC render: 11:00 AM)
const FROM = '2026-05-06T00:10:00.000Z'
const TO = '2026-05-05T11:00:00.000Z'
const pht = (iso: string) => formatPhtDateTime(iso, 'medium')

const item = (o: Partial<CorrectionListItem> = {}): CorrectionListItem => ({
  id: 'c1', saId: 'sa1', saName: 'Maria Cruz', soundoffId: 'so1', kind: 'correct_time', status: 'applied', reason: 'wrong time typed',
  requestedAt: '2026-05-07T01:00:00.000Z', proposedAt: null, decisionNote: null, reviewerProposedAt: null, targetSnapshot: null, decidedAt: '2026-05-07T01:00:00.000Z', decidedByName: 'Ana Admin',
  revertedAt: null, revertedByName: null, revertReason: null, fromAt: FROM, toAt: TO, createdInTrash: false, ownLoginUnknown: false,
  targetInTrash: false, isLatestForRows: true, blockedByCorrectionId: null, requestedByOwnLogin: false, targetAt: FROM, targetType: 'start', ...o,
})
const reverted = (o: Partial<CorrectionListItem> = {}) => item({
  status: 'reverted', revertedAt: '2026-05-08T02:00:00.000Z', revertedByName: 'Ben Boss', revertReason: 'it was right after all', ...o,
})

const revertBtn = () => screen.queryByRole('button', { name: 'Revert' })
const typeReason = (v = 'wrong person') => fireEvent.change(screen.getByLabelText('Reason for reverting'), { target: { value: v } })
const confirmBtn = () => screen.getByRole('button', { name: /Confirm revert|Reverting…/ })
const renderHistory = (items: CorrectionListItem[], controls: Record<string, boolean> = { c1: true }, extra: Partial<React.ComponentProps<typeof CorrectionHistory>> = {}) =>
  render(<CorrectionHistory items={items} controls={controls} {...extra} />)

beforeEach(() => {
  stubPing()
  for (const f of [m.preview, m.revert, m.breadcrumb, router.refresh, router.push, toast.error]) f.mockReset()
  m.preview.mockResolvedValue({ warnings: [] })
})

describe('what a row says', () => {
  it('"Time corrected from <from> → <to> by <name> — <reason>", every time in PHT', () => {
    renderHistory([item()])
    const line = screen.getByTestId('correction-line').textContent
    expect(line).toBe(`Time corrected from ${pht(FROM)} → ${pht(TO)} by Ana Admin — wrong time typed`)
    expect(line).toContain('8:10 AM')
    expect(line).toContain('7:00 PM')
    expect(line).not.toContain('12:10 AM')
  })
  it.each([
    ['add_end', /^End added at /], ['add_start', /^Start added at /], ['mark_day_off', /^Marked as a day off by/], ['trash', /^Moved to Trash by/],
  ] as const)('%s', (kind, re) => {
    renderHistory([item({ kind })])
    expect(screen.getByTestId('correction-line').textContent).toMatch(re)
  })
  it('an "Added by correction" badge for a created row (add_end / add_start), none for other kinds', () => {
    const { unmount } = renderHistory([item({ kind: 'add_end' })])
    expect(screen.getByText('Added by correction')).toBeInTheDocument()
    unmount()
    renderHistory([item({ kind: 'trash' })])
    expect(screen.queryByText('Added by correction')).toBeNull()
  })
  it('a reverted item is struck through and says "Reverted by … — reason"', () => {
    renderHistory([reverted()], {})
    expect(screen.getByTestId('correction-line').className).toMatch(/line-through/)
    expect(screen.getByTestId('revert-line').textContent).toContain('Reverted by Ben Boss — it was right after all')
    expect(screen.getByText('Reverted')).toBeInTheDocument()
  })
  it('an item whose target is in Trash shows an "In Trash" tag', () => {
    renderHistory([item({ kind: 'trash', targetInTrash: true })])
    expect(screen.getByText('In Trash')).toBeInTheDocument()
  })
  it('a reverted add_end: "Added row in Trash" for the trashed created row, NO "In Trash" for the live target, and the target link stays', () => {
    renderHistory([reverted({ kind: 'add_end', createdInTrash: true, targetInTrash: false })], {}, { soundoffLinks: true })
    expect(screen.getByText('Added row in Trash')).toBeInTheDocument()
    expect(screen.queryByText('In Trash')).toBeNull()
    expect(screen.getByRole('link', { name: 'Open sound-off' }).getAttribute('href')).toBe('/dashboard/reports/securityassistant/soundoff/so1')
  })
  it('a trashed TARGET shows "In Trash" and no sound-off link', () => {
    renderHistory([item({ kind: 'trash', targetInTrash: true })], {}, { soundoffLinks: true })
    expect(screen.getByText('In Trash')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Open sound-off' })).toBeNull()
  })
  it('names a missing admin / SA gracefully (no "by null")', () => {
    renderHistory([item({ decidedByName: null, saName: null })], { c1: false }, { showSa: true })
    expect(screen.getByTestId('correction-line').textContent).not.toMatch(/null|undefined/)
    expect(screen.getByText('Security Assistant')).toBeInTheDocument()
  })
  it('the row is addressable and highlighted: id="correction-<id>" + a ring only for the highlighted one', () => {
    renderHistory([item(), item({ id: 'c2' })], {}, { highlightId: 'c2' })
    expect(document.getElementById('correction-c1')?.className).not.toMatch(/ring-2/)
    expect(document.getElementById('correction-c2')?.className).toMatch(/ring-2/)
  })
  it('an empty list says so', () => {
    renderHistory([], {}, { emptyText: 'No corrections match this filter.' })
    expect(screen.getByText('No corrections match this filter.')).toBeInTheDocument()
  })
})

describe('the Revert button is drawn only when allowed', () => {
  it('controls[id] + applied + isLatestForRows → a Revert button', () => {
    renderHistory([item()])
    expect(revertBtn()).not.toBeNull()
  })
  it('controls[id] false → the line renders but NO button (view-only admin, your own record, failed own lookup)', () => {
    renderHistory([item()], { c1: false })
    expect(screen.getByTestId('correction-line')).toBeInTheDocument()
    expect(revertBtn()).toBeNull()
  })
  it('a missing controls entry is false too', () => {
    renderHistory([item()], {})
    expect(revertBtn()).toBeNull()
  })
  it('a LATER correction on the same rows (isLatestForRows false) hides it', () => {
    renderHistory([item({ isLatestForRows: false })])
    expect(revertBtn()).toBeNull()
  })
  it('a reverted item never offers Revert', () => {
    renderHistory([reverted()])
    expect(revertBtn()).toBeNull()
  })
})

describe('a Revert that can only fail names the correction to revert first', () => {
  const later = (o: Partial<CorrectionListItem> = {}) => item({ id: 'c2', kind: 'add_end', requestedAt: '2026-05-09T01:00:00.000Z', decidedAt: '2026-05-09T01:00:00.000Z', ...o })
  it('blocked + controls → NO Revert button, a link "Revert the later added End first" to ?correction=<blocking id>', () => {
    renderHistory([item({ isLatestForRows: false, blockedByCorrectionId: 'c2' }), later()], { c1: true, c2: true })
    const link = screen.getByRole('link', { name: 'Revert the later added End first' })
    expect(link).toHaveAttribute('href', correctionsHref({ correction: 'c2' }))
    expect(screen.getAllByRole('button', { name: 'Revert' })).toHaveLength(1) // only the later one (c2) can be reverted
  })
  it('the blocker is not on this page → a generic "Revert the later correction first" link', () => {
    renderHistory([item({ isLatestForRows: false, blockedByCorrectionId: 'c9' })])
    expect(screen.getByRole('link', { name: 'Revert the later correction first' })).toHaveAttribute('href', correctionsHref({ correction: 'c9' }))
    expect(revertBtn()).toBeNull()
  })
  it('once the blocking correction is reverted the server reports no blocker and the Revert button returns', () => {
    const { rerender } = renderHistory([item({ isLatestForRows: false, blockedByCorrectionId: 'c2' }), later()], { c1: true })
    expect(revertBtn()).toBeNull()
    rerender(<CorrectionHistory items={[item(), later({ status: 'reverted', revertedAt: '2026-05-10T01:00:00.000Z', revertedByName: 'Ben Boss', revertReason: 'x' })]} controls={{ c1: true }} />)
    expect(screen.queryByRole('link', { name: /Revert the later/ })).toBeNull()
    expect(revertBtn()).not.toBeNull()
  })
  it('no controls (view-only admin, own record) → neither the button nor the hint', () => {
    renderHistory([item({ isLatestForRows: false, blockedByCorrectionId: 'c2' })], { c1: false })
    expect(revertBtn()).toBeNull()
    expect(screen.queryByRole('link', { name: /Revert the later/ })).toBeNull()
  })
  it('a reverted or declined item never shows the hint, whatever blockedByCorrectionId says', () => {
    renderHistory([reverted({ isLatestForRows: false, blockedByCorrectionId: 'c2' }), item({ id: 'r1', status: 'rejected', isLatestForRows: false, blockedByCorrectionId: 'c2' })], { c1: true, r1: true })
    expect(screen.queryByRole('link', { name: /Revert the later/ })).toBeNull()
  })
})

describe('Revert flow', () => {
  it('asks for a reason (>= 1 char), then calls revertSoundoffCorrection with it', async () => {
    m.revert.mockResolvedValue({ ok: true })
    renderHistory([item()])
    fireEvent.click(revertBtn()!)
    await waitFor(() => expect(m.preview).toHaveBeenCalledWith({ correctionId: 'c1' }))
    expect(confirmBtn()).toBeDisabled()
    typeReason('   ')
    expect(confirmBtn()).toBeDisabled()
    typeReason('wrong person')
    fireEvent.click(confirmBtn())
    await waitFor(() => expect(m.revert).toHaveBeenCalledWith({ correctionId: 'c1', reason: 'wrong person' }))
    await waitFor(() => expect(screen.queryByLabelText('Reason for reverting')).toBeNull())
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()   // the action revalidated the page: its own response carries the fresh list
  })

  describe('reverting from the page of the row the correction ADDED (currentSoundoffId is not the target)', () => {
    const revertFrom = async (it: CorrectionListItem, current: string | null) => {
      m.revert.mockResolvedValue({ ok: true })
      renderHistory([it], { c1: true }, { currentSoundoffId: current })
      fireEvent.click(revertBtn()!)
      typeReason()
      fireEvent.click(confirmBtn())
      await waitFor(() => expect(m.revert).toHaveBeenCalledWith({ correctionId: 'c1', reason: 'wrong person' }))
    }
    it('pushes to the TARGET\'s sound-off page (the added row is now in Trash and would 404), with no refresh', async () => {
      await revertFrom(item({ kind: 'add_end', soundoffId: 'so1' }), 'added-row')
      await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
      expect(router.push).toHaveBeenCalledWith('/dashboard/reports/securityassistant/soundoff/so1')
      await settleProbes()
      expect(router.refresh).not.toHaveBeenCalled()
    })
    it('when the target is itself in Trash, pushes to the Corrections page highlighting this correction', async () => {
      await revertFrom(item({ kind: 'add_start', soundoffId: 'so1', targetInTrash: true }), 'added-row')
      await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
      expect(router.push).toHaveBeenCalledWith(correctionsHref({ correction: 'c1' }))
      await settleProbes()
      expect(router.refresh).not.toHaveBeenCalled()
    })
    it('from the target\'s OWN page (or the Corrections page) there is no navigation at all', async () => {
      await revertFrom(item({ kind: 'add_end', soundoffId: 'so1' }), 'so1')
      await waitFor(() => expect(screen.queryByLabelText('Reason for reverting')).toBeNull())
      expect(router.push).not.toHaveBeenCalled()
      await settleProbes()
      expect(router.refresh).not.toHaveBeenCalled()
      cleanup()
      router.push.mockReset()
      await revertFrom(item({ kind: 'add_end', soundoffId: 'so1' }), null)
      await waitFor(() => expect(screen.queryByLabelText('Reason for reverting')).toBeNull())
      expect(router.push).not.toHaveBeenCalled()
    })
    it('a refused revert does not navigate', async () => {
      m.revert.mockResolvedValue({ error: 'A newer correction touches these sound-offs — revert that one first.' })
      renderHistory([item({ kind: 'add_end' })], { c1: true }, { currentSoundoffId: 'added-row' })
      fireEvent.click(revertBtn()!)
      typeReason()
      fireEvent.click(confirmBtn())
      await screen.findByRole('alert')
      expect(router.push).not.toHaveBeenCalled()
    })
  })

  it('renders the server\'s warnings as a non-blocking note (and the form still works)', async () => {
    m.preview.mockResolvedValue({ warnings: ['A live sound-off now sits at the restored time.'] })
    m.revert.mockResolvedValue({ ok: true })
    renderHistory([item()])
    fireEvent.click(revertBtn()!)
    expect((await screen.findByRole('status')).textContent).toContain('A live sound-off now sits at the restored time.')
    typeReason()
    expect(confirmBtn()).toBeEnabled()
  })

  it('no warnings → no note', async () => {
    renderHistory([item()])
    fireEvent.click(revertBtn()!)
    await waitFor(() => expect(m.preview).toHaveBeenCalled())
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('the server\'s error copy is shown in role="alert"', async () => {
    m.revert.mockResolvedValue({ error: 'A newer correction touches these sound-offs — revert that one first.' })
    renderHistory([item()])
    fireEvent.click(revertBtn()!)
    typeReason()
    fireEvent.click(confirmBtn())
    expect((await screen.findByRole('alert')).textContent).toBe('A newer correction touches these sound-offs — revert that one first.')
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Reason for reverting')).toBeInTheDocument()   // the prompt stays open so the reason is not lost
  })

  it('Rule S: a REJECTED revert shows fixed words (never the exception text), leaves a breadcrumb and refreshes once', async () => {
    m.revert.mockRejectedValue(new Error('Failed to find Server Action "abc123" SECRET-DETAIL'))
    renderHistory([item()])
    fireEvent.click(revertBtn()!)
    typeReason()
    fireEvent.click(confirmBtn())
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe(REVERT_REJECTED)
    expect(document.body.textContent).not.toContain('SECRET-DETAIL')
    expect(m.breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-payroll:correction-revert')
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1))
    expect(confirmBtn()).toBeEnabled()   // busy cleared
  })

  it('Rule S + h34: a REJECTED revert with the server unreachable keeps the fixed words, never calls router.refresh, and shows the connection toast', async () => {
    stubPing({ reachable: false })
    m.revert.mockRejectedValue(new Error('Failed to find Server Action "abc123" SECRET-DETAIL'))
    renderHistory([item()])
    fireEvent.click(revertBtn()!)
    typeReason()
    fireEvent.click(confirmBtn())
    expect((await screen.findByRole('alert')).textContent).toBe(REVERT_REJECTED)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe(REVERT_REJECTED)
    expect(document.body.textContent).not.toContain('SECRET-DETAIL')
  })

  it('a rejected WARNINGS preview is advice only: a muted note, the revert stays possible', async () => {
    m.preview.mockRejectedValue(new Error('boom SECRET'))
    renderHistory([item()])
    fireEvent.click(revertBtn()!)
    expect((await screen.findByRole('status')).textContent).toMatch(/Couldn't check for warnings/)
    expect(document.body.textContent).not.toContain('SECRET')
    await settleProbes()
    expect(router.refresh).not.toHaveBeenCalled()
    typeReason()
    expect(confirmBtn()).toBeEnabled()
  })

  it('busy state is per button: only the clicked row\'s confirm shows "Reverting…" and a second click is ignored', async () => {
    const d = deferred<{ ok: true }>()
    m.revert.mockReturnValue(d.promise)
    renderHistory([item(), item({ id: 'c2', soundoffId: 'so2' })], { c1: true, c2: true })
    fireEvent.click(screen.getAllByRole('button', { name: 'Revert' })[0])
    typeReason()
    fireEvent.click(confirmBtn())
    await waitFor(() => expect(confirmBtn()).toHaveAttribute('aria-busy', 'true'))
    fireEvent.click(confirmBtn())
    expect(m.revert).toHaveBeenCalledTimes(1)
    // the other row's Revert button is untouched
    expect(screen.getAllByRole('button', { name: 'Revert' })).toHaveLength(1)
    expect(within(document.getElementById('correction-c2')!).getByRole('button', { name: 'Revert' })).toBeEnabled()
    d.resolve({ ok: true })
    await waitFor(() => expect(screen.queryByLabelText('Reason for reverting')).toBeNull())
  })

  it('"Keep it" closes the prompt without calling the action', async () => {
    renderHistory([item()])
    fireEvent.click(revertBtn()!)
    fireEvent.click(await screen.findByRole('button', { name: 'Keep it' }))
    expect(screen.queryByLabelText('Reason for reverting')).toBeNull()
    expect(m.revert).not.toHaveBeenCalled()
  })

  it('the prompt for a Trash correction says it brings the sound-off back', async () => {
    renderHistory([item({ kind: 'trash', targetInTrash: true })])
    fireEvent.click(revertBtn()!)
    expect(await screen.findByText(/puts the sound-off back from Trash/)).toBeInTheDocument()
  })
})

describe('declined and withdrawn requests (4b)', () => {
  const rejected = (o: Partial<CorrectionListItem> = {}) => item({
    id: 'r1', status: 'rejected', decidedByName: 'Ben Boss', decisionNote: 'Please ask again with the right time', isLatestForRows: true, ...o,
  })
  const cancelled = (o: Partial<CorrectionListItem> = {}) => item({ id: 'x1', status: 'cancelled', decidedByName: null, decisionNote: null, ...o })

  it('a rejected item says "Declined by <name> — <note>" and offers NO Revert, even with controls and isLatestForRows', () => {
    render(<CorrectionHistory items={[rejected()]} controls={{ r1: true }} />)
    expect(screen.getByTestId('decline-line').textContent).toBe('Declined by Ben Boss — Please ask again with the right time')
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText('Declined')).toBeInTheDocument()
  })

  it('a rejected item without a note or a reviewer name never prints "null"', () => {
    render(<CorrectionHistory items={[rejected({ decidedByName: null, decisionNote: null })]} controls={{ r1: true }} />)
    expect(screen.getByTestId('decline-line').textContent).toBe('Declined')
  })

  it('a cancelled item says "Withdrawn or cancelled" and offers no control', () => {
    render(<CorrectionHistory items={[cancelled()]} controls={{ x1: true }} />)
    expect(screen.getByTestId('withdrawn-line').textContent).toBe('Withdrawn or cancelled')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('the request line reads as a request ("Asked: ..."), not as a done correction, and is not struck through', () => {
    render(<CorrectionHistory items={[rejected()]} controls={{}} />)
    const line = screen.getByTestId('correction-line')
    expect(line.textContent).toMatch(/^Asked: Time corrected from /)
    expect(line.textContent).not.toContain('by Ben Boss')
    expect(line.className).not.toMatch(/line-through/)
  })
})

describe('approved with a different time', () => {
  const ASKED = '2026-05-05T12:00:00.000Z'    // 20:00 Manila
  const SET = '2026-05-05T11:30:00.000Z'      // 19:30 Manila
  const changed = (o: Partial<CorrectionListItem> = {}) => item({ kind: 'add_end', proposedAt: ASKED, reviewerProposedAt: SET, decisionNote: 'Gate log says 19:30', ...o })

  it('an applied request shows the change line with the reviewer note, in Manila 24h', () => {
    renderHistory([changed()])
    expect(screen.getByTestId('reviewer-change-line').textContent).toBe('Approved with change: 19:30 (you asked 20:00) — Gate log says 19:30')
  })
  it('without a note the line is just the change', () => {
    renderHistory([changed({ decisionNote: null })])
    expect(screen.getByTestId('reviewer-change-line').textContent).toBe('Approved with change: 19:30 (you asked 20:00)')
  })
  it('applied as asked (no reviewer time) or the SAME instant: no line at all', () => {
    renderHistory([item({ proposedAt: ASKED, reviewerProposedAt: null })])
    expect(screen.queryByTestId('reviewer-change-line')).toBeNull()
    cleanup()
    renderHistory([changed({ reviewerProposedAt: '2026-05-05T20:00:00+08:00' })])
    expect(screen.queryByTestId('reviewer-change-line')).toBeNull()
  })
  it('a REVERTED adjusted correction still shows what had been approved, and the line is not struck through', () => {
    renderHistory([reverted({ kind: 'add_end', proposedAt: ASKED, reviewerProposedAt: SET, decisionNote: null })])
    const line = screen.getByTestId('reviewer-change-line')
    expect(line.textContent).toBe('Approved with change: 19:30 (you asked 20:00)')
    expect(line.className).not.toMatch(/line-through/)
  })
  it('a declined / withdrawn request never shows an approval line, even with stray data', () => {
    renderHistory([changed({ status: 'rejected', decidedByName: 'Ben Boss' }), changed({ id: 'x2', status: 'cancelled' })], { c1: true, x2: true })
    expect(screen.queryByTestId('reviewer-change-line')).toBeNull()
  })
})

afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })
