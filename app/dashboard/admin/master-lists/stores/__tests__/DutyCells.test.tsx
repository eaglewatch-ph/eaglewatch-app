// The Manpower duty cells. A Save / Clear whose server-action call rejects must say so and re-read once (h34): the write
// may have landed with only the response lost.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const h = vi.hoisted(() => ({ save: vi.fn(), match: vi.fn(), refresh: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh }) }))
vi.mock('../duty-actions', () => ({ saveDutyShift: (...a: unknown[]) => h.save(...a) }))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/idofs/actions', () => ({ matchIdofHours: (...a: unknown[]) => h.match(...a) }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2027-01-15' }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.breadcrumb(...a) }))

import { DutyDsCell, DutyHoursDisplay, type ResolveContext } from '../DutyCells'

beforeEach(() => { h.save.mockReset(); h.match.mockReset(); h.refresh.mockReset(); h.breadcrumb.mockReset(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const inRow = (el: React.ReactNode) => <table><tbody><tr>{el}</tr></tbody></table>
const cell = (start: string | null, end: string | null, canEdit = true) =>
  inRow(<DutyDsCell detachmentId="d1" shift="ds" start={start} end={end} derivedLabel="—" canEdit={canEdit} />)
const openEditor = () => fireEvent.click(screen.getByText('6AM - 6PM'))
const clearButton = () => screen.queryByRole('button', { name: 'Clear' })
const CLEAR_REJECTED = 'Clear failed — check your connection and try again. It may already be cleared.'

describe('duty shift editor: a rejected Clear', () => {
  it('shows the fixed sentence, records it and re-reads once', async () => {
    h.save.mockRejectedValueOnce(new Error('network'))
    render(cell('06:00', '18:00'))
    openEditor()
    fireEvent.click(clearButton()!)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(CLEAR_REJECTED))
    expect(h.save).toHaveBeenCalledWith('d1', 'ds', null, null)
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'duty-cells:clear')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(clearButton()).toBeEnabled())
  })

  it('that did land closes itself once the re-read shows no window, so no retry prompt or old times stay', async () => {
    h.save.mockRejectedValueOnce(new Error('network'))
    const { rerender } = render(cell('06:00', '18:00'))
    openEditor()
    fireEvent.click(clearButton()!)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    rerender(cell(null, null))
    await waitFor(() => expect(clearButton()).toBeNull())
  })

  it('a signed-out rejection says to sign in and does not re-read (a session-less GET would leave the page)', async () => {
    h.save.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    render(cell('06:00', '18:00'))
    openEditor()
    fireEvent.click(clearButton()!)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(SIGNED_OUT_NOTE))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
  })
})

// A drifted hours cell the viewer may resolve: 12 h duty window against 8 h of authorized IDOF.
const resolve: ResolveContext = {
  detachmentId: 'd1', detachmentName: 'Demo Branch', shift: 'ds', windowStart: '06:00', windowHours: 12,
  idofHours: 8, idofRates: [8], idofRows: [{ id: 'i1', idofNumber: '1', currentHours: 8, hours: 8, startDate: '2026-01-01', endDate: null, bothShifts: false }],
}
const hoursCell = (over: Partial<React.ComponentProps<typeof DutyHoursDisplay>> = {}) => inRow(
  <DutyHoursDisplay hours={12} idofRates={[8]} source="explicit" resolve={resolve} canEditWindow canMatchIdof {...over} />,
)

describe('duty cells: keyboard', () => {
  it('the shift cell is a button named for the shift and its times; Enter opens the editor', async () => {
    const user = userEvent.setup()
    render(cell('06:00', '18:00'))
    await user.tab()
    expect(screen.getByRole('button', { name: /Day shift.*6AM - 6PM/ })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('button', { name: 'Clear' })).toBeTruthy()
  })

  it('a drifted hours cell the viewer may resolve is a button; Enter opens the choices', async () => {
    const user = userEvent.setup()
    render(hoursCell())
    await user.tab()
    expect(screen.getByRole('button', { name: /Resolve day shift hours.*12/ })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('button', { name: 'Confirm' })).toBeTruthy()
  })

  it('a viewer who may not edit master lists gets no button on a drifted hours cell', () => {
    render(hoursCell({ canEditMasterLists: false }))
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('duty cells: pop-ups', () => {
  it('the shift editor opens outside the table (nothing can cut or paint over it); Escape gives the focus back', async () => {
    const { container } = render(cell('06:00', '18:00'))
    const box = screen.getByRole('button', { name: /Day shift/ })
    box.focus()
    fireEvent.click(box)
    const dialog = screen.getByRole('dialog', { name: 'Day shift' })
    expect(container.contains(dialog)).toBe(false)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(box).toHaveFocus())
  })

  it('an open shift editor goes away when the page turns read-only (its portal escapes the disabled fieldset)', () => {
    const gated = (canEdit: boolean) => <fieldset disabled={!canEdit}>{cell('06:00', '18:00', canEdit)}</fieldset>
    const { rerender } = render(gated(true))
    openEditor()
    expect(clearButton()).toBeEnabled()
    rerender(gated(false))
    expect(clearButton()).toBeNull()
  })

  it('a drifted hours cell: Cancel closes the choices (its click must not reopen them through the cell)', () => {
    render(hoursCell())
    fireEvent.click(screen.getByRole('button', { name: /Resolve day shift hours/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull()
  })

  it('a drifted hours cell: the choices take the focus (a keyboard can reach them) and Escape gives it back', async () => {
    const user = userEvent.setup()
    render(hoursCell())
    await user.tab()
    const box = screen.getByRole('button', { name: /Resolve day shift hours/ })
    await user.keyboard('{Enter}')
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(box).toHaveFocus())
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('duty cells: Set IDOF', () => {
  it('cannot be confirmed without the date the new hours start on; then sends the ticked lines and that date', async () => {
    h.match.mockResolvedValue({ ok: true, undo: { changedAt: 'x', lines: [] } })
    render(hoursCell({ canEditWindow: false }))
    fireEvent.click(screen.getByRole('button', { name: /Resolve day shift hours/ }))
    const confirm = screen.getByRole('button', { name: 'Confirm' })
    const date = screen.getByLabelText('New hours start on')
    expect(date).toHaveValue('')
    expect(confirm).toBeDisabled()
    expect(screen.getByText('Pick the date the new hours start on to save.')).toBeTruthy()
    fireEvent.change(date, { target: { value: '2027-01-16' } }) // typed past the field's max
    expect(confirm).toBeDisabled()
    fireEvent.change(date, { target: { value: '2027-01-01' } })
    fireEvent.click(confirm)
    await waitFor(() => expect(h.match).toHaveBeenCalledWith(expect.objectContaining({
      fromDate: '2027-01-01', newHours: 12, lines: [{ id: 'i1', hours: 8, start_date: '2026-01-01', end_date: null }],
    })))
  })
})
