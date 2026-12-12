// The DTR/DMC grids ship only sound-off ids; SoundoffCellCard loads the details for the clicked
// cell (loadDtrCellSoundoffs). The Duty Monitor still passes summaries and must never call it.
import type { ComponentProps } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { deferred } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/dtr-actions', () => ({
  confirmDtrEntry: vi.fn(), unconfirmDtrEntry: vi.fn(), deleteDtrEntry: vi.fn(),
}))
const editGuardSoundoffWithReason = vi.fn()
vi.mock('@/app/dashboard/reports/guard/soundoff/actions', () => ({
  editGuardSoundoffWithReason: (...a: unknown[]) => editGuardSoundoffWithReason(...a),
  createGuardSoundoffAsSA: vi.fn(), deleteGuardSoundoffSilent: vi.fn(),
}))
const loadDtrCellSoundoffs = vi.fn()
vi.mock('@/lib/dmc/soundoff-summary-action', () => ({
  loadDtrCellSoundoffs: (...a: unknown[]) => loadDtrCellSoundoffs(...a),
}))
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))

import SoundoffCellCard, { type SoundoffSummary } from '../SoundoffCellCard'

const onClose = vi.fn()
const PATH = '/dashboard/reports/dmc'
const so = (id: string, type: 'start' | 'end', over: Partial<SoundoffSummary> = {}): SoundoffSummary => ({
  id, type, shift: 'DS', hoursRendered: type === 'end' ? 12 : null, photoUrl: null, photoSource: null,
  latitude: null, longitude: null, submittedAt: '2026-10-03T04:00:00Z', updatedAt: null,
  submittedById: 'u1', submittedByName: 'Guard One', lastEditedById: null, lastEditedByName: null,
  editReasonCode: null, editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null,
  ...over,
})
const BASE = {
  guardName: 'Maria Santos', workDate: '2026-10-03', detachmentName: 'Branch A', flagType: null,
  guardId: 'g1', detachmentId: 'd1', entryId: 'e1', confirmed: false, manuallyEdited: true, dtrStatus: 'present',
}
type CardTarget = ComponentProps<typeof SoundoffCellCard>['target']
const idTarget = (over: Partial<Extract<CardTarget, { soundoffIds: unknown }>> = {}): CardTarget => ({
  ...BASE, surface: 'reports-sa', soundoffIds: { start: 's-start', end: 's-end', dayOff: null }, ...over,
})
const ID_TARGET = idTarget()
const ok = (...list: SoundoffSummary[]) => ({ ok: true as const, data: { summaries: Object.fromEntries(list.map((s) => [s.id, s])) } })
const RETRY_TEXT = 'Loading the sound-off details failed — check your connection and try again.'

const renderIds = (target: CardTarget = ID_TARGET) =>
  render(<SoundoffCellCard target={target} revalidatePath={PATH} onClose={onClose} />)

beforeEach(() => { loadDtrCellSoundoffs.mockReset(); editGuardSoundoffWithReason.mockReset() })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('SoundoffCellCard in id mode', () => {
  it('asks the action for exactly the cell\'s ids / surface / detachment / date, shows an accessible loading state, then the details', async () => {
    const d = deferred<ReturnType<typeof ok>>()
    loadDtrCellSoundoffs.mockReturnValue(d.promise)
    renderIds()

    const loading = screen.getByRole('status')
    expect(loading).toHaveTextContent('Loading sound-off details')
    expect(loading).toHaveAttribute('aria-busy', 'true')
    expect(screen.queryByText(/Submitted by/)).toBeNull()
    // No false "missing sound-off" flags while the details are unknown.
    expect(screen.queryByText(/Missing start sound-off/)).toBeNull()
    expect(loadDtrCellSoundoffs).toHaveBeenCalledTimes(1)
    expect(loadDtrCellSoundoffs).toHaveBeenCalledWith({
      surface: 'reports-sa', detachmentId: 'd1', workDate: '2026-10-03', soundoffIds: ['s-start', 's-end'],
    })

    await act(async () => { d.resolve(ok(so('s-start', 'start', { submittedByName: 'Loaded Guard' }), so('s-end', 'end'))) })
    expect(await screen.findByText('Loaded Guard')).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows the flags the details feed (end sound-off extension) once loaded', async () => {
    loadDtrCellSoundoffs.mockResolvedValue(ok(
      so('s-start', 'start'),
      so('s-end', 'end', { extensionDetail: { prescribed: 12, actual: 14, extensionHours: 2 } }),
    ))
    renderIds(idTarget({ isExtension: true }))
    expect(await screen.findByText(/Over authorized hours \(14\/12\)/)).toBeInTheDocument()
  })

  it('a day-off-only cell loads just that id and renders the day-off card', async () => {
    loadDtrCellSoundoffs.mockResolvedValue({
      ok: true, data: { summaries: { 's-off': { ...so('s-off', 'start'), type: 'day_off', submittedByName: 'Off Guard' } } },
    })
    renderIds(idTarget({ surface: 'supervisor-dmc', soundoffIds: { start: null, end: null, dayOff: 's-off' } }))
    expect(await screen.findByText('Off Guard')).toBeInTheDocument()
    expect(loadDtrCellSoundoffs).toHaveBeenCalledWith({
      surface: 'supervisor-dmc', detachmentId: 'd1', workDate: '2026-10-03', soundoffIds: ['s-off'],
    })
    expect(screen.queryByRole('button', { name: /Start of Duty/ })).toBeNull()
  })

  it('a rejected call shows fixed retry text (never the error text), leaves an action.rejected breadcrumb, and Retry refetches', async () => {
    loadDtrCellSoundoffs.mockRejectedValueOnce(new Error('boom: secret internals'))
    renderIds()

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(RETRY_TEXT)
    expect(screen.queryByText(/secret internals/)).toBeNull()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'dmc:load-cell-soundoffs')

    loadDtrCellSoundoffs.mockResolvedValueOnce(ok(so('s-start', 'start', { submittedByName: 'Back Again' }), so('s-end', 'end')))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Back Again')).toBeInTheDocument()
    expect(loadDtrCellSoundoffs).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('an { error } answer shows the same fixed text, not the action\'s message', async () => {
    loadDtrCellSoundoffs.mockResolvedValue({ error: "You don't have access to these sound-offs." })
    renderIds()
    expect(await screen.findByRole('alert')).toHaveTextContent(RETRY_TEXT)
    expect(screen.queryByText(/don't have access/)).toBeNull()
  })

  it('closing after a failed load asks the grid to repaint (a deleted sound-off cannot be cured by Retry)', async () => {
    loadDtrCellSoundoffs.mockResolvedValue({ error: 'x' })
    renderIds()
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledWith(true)
  })

  it('a response that lands after the card was pointed at another cell is ignored', async () => {
    const first = deferred<ReturnType<typeof ok>>()
    const second = deferred<ReturnType<typeof ok>>()
    loadDtrCellSoundoffs.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const { rerender } = renderIds()

    const other = idTarget({ workDate: '2026-10-04', soundoffIds: { start: 't-start', end: null, dayOff: null } })
    rerender(<SoundoffCellCard target={other} revalidatePath={PATH} onClose={onClose} />)
    expect(loadDtrCellSoundoffs).toHaveBeenCalledTimes(2)

    // The OLD cell's answer arrives last-but-one: it must not paint over the new cell.
    await act(async () => { first.resolve(ok(so('s-start', 'start', { submittedByName: 'Stale Guard' }), so('s-end', 'end'))) })
    expect(screen.queryByText('Stale Guard')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Loading sound-off details')

    await act(async () => { second.resolve(ok(so('t-start', 'start', { submittedByName: 'Fresh Guard' }))) })
    expect(await screen.findByText('Fresh Guard')).toBeInTheDocument()
    expect(screen.queryByText('Stale Guard')).toBeNull()
  })

  it('an answer that lands after the card closed (unmount) does not throw or update', async () => {
    const d = deferred<ReturnType<typeof ok>>()
    loadDtrCellSoundoffs.mockReturnValue(d.promise)
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { unmount } = renderIds()
    unmount()
    await act(async () => { d.resolve(ok(so('s-start', 'start'), so('s-end', 'end'))) })
    expect(errSpy).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it('an edit that saves with a warning keeps the card open and refetches, so the saved values show', async () => {
    loadDtrCellSoundoffs.mockResolvedValueOnce(ok(so('s-start', 'start'), so('s-end', 'end', { hoursRendered: 12 })))
    editGuardSoundoffWithReason.mockResolvedValue({ ok: true, warning: 'Saved, but the DTR cell did not follow.' })
    renderIds()
    await screen.findAllByText('Guard One')

    fireEvent.click(screen.getByRole('button', { name: /End of Duty/ }))
    fireEvent.click(screen.getByRole('button', { name: /Edit/ }))
    loadDtrCellSoundoffs.mockResolvedValueOnce(ok(so('s-start', 'start'), so('s-end', 'end', { hoursRendered: 9, submittedByName: 'After Edit' })))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Saved, but the DTR cell did not follow.')).toBeInTheDocument()
    await waitFor(() => expect(loadDtrCellSoundoffs).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('After Edit')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a pending side (no id) shows its create prompt without waiting for the details', () => {
    loadDtrCellSoundoffs.mockReturnValue(new Promise(() => {}))
    renderIds(idTarget({ soundoffIds: { start: 's-start', end: null, dayOff: null } }))
    fireEvent.click(screen.getByRole('button', { name: /End of Duty/ }))
    expect(screen.queryByText('Loading sound-off details…')).toBeNull()
  })
})

describe('SoundoffCellCard in summary mode (Duty Monitor)', () => {
  it('renders the supplied summaries and never calls the action', async () => {
    render(
      <SoundoffCellCard
        target={{ ...BASE, startSoundoff: so('s-start', 'start', { submittedByName: 'Supplied Guard' }), endSoundoff: null, dayOffSoundoff: null }}
        revalidatePath={PATH}
        onClose={onClose}
        hideDtrFooter
      />,
    )
    expect(screen.getByText('Supplied Guard')).toBeInTheDocument()
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByText(/Missing end sound-off/)).toBeInTheDocument()
    await Promise.resolve()
    expect(loadDtrCellSoundoffs).not.toHaveBeenCalled()
  })
})

describe('SoundoffCellCard in id mode with no ids (a DAR-owned cell that has no sound-offs)', () => {
  it('does not call the action and shows the pending tabs at once', () => {
    renderIds(idTarget({ soundoffIds: { start: null, end: null, dayOff: null } }))
    expect(loadDtrCellSoundoffs).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByText(/Missing start sound-off/)).toBeInTheDocument()
  })
})
