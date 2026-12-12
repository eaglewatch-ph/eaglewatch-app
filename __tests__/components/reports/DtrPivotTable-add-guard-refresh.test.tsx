import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Parent wiring for the add-guard modal and the remove button. The pivot router.refresh()es
// itself (the actions no longer revalidatePath), so: modal onClose = close only (refresh x0),
// modal onChanged = refresh x1, remove success = refresh x1, remove error = refresh x0.

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  removeAddedGuard: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mocks.refresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/dmc',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/dmc-add-guard', () => ({ removeAddedGuard: mocks.removeAddedGuard }))
vi.mock('@/components/reports/AddGuardToDmcModal', () => ({
  default: (p: { onClose: () => void; onChanged: () => void; onNotice?: (m: string) => void }) => (
    <div data-testid="add-guard-modal">
      <button type="button" onClick={p.onClose}>stub-close</button>
      <button type="button" onClick={p.onChanged}>stub-changed</button>
      <button type="button" onClick={() => p.onNotice?.('Juan is already on this DMC.')}>stub-notice</button>
    </div>
  ),
}))
vi.mock('@/components/reports/dmc/SoundoffCellCard', () => ({ default: () => null }))
vi.mock('@/components/reports/dmc/EditCellModal', () => ({ default: () => null }))

import DtrPivotTable from '@/components/reports/dmc/DtrPivotTable'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const props = {
  detachmentBlocks: [{
    detachmentId: 'det-1',
    detachmentName: 'Branch A',
    guards: [{ guardId: 'g-1', guardName: 'Maria Santos', days: {}, totalHours: 0, manuallyAdded: true, dmcAddedGuardId: 'added-1' }],
    totalHours: 0,
    authByDate: {},
    primarySa: null,
    clientGuardPool: [{ id: 'g-2', fullName: 'Pedro Cruz', guardCode: null, detachmentId: 'det-1', detachmentName: 'Branch A', addability: 'on_duty' as const, outTag: null }],
  }],
  dates: ['2026-06-01', '2026-06-02'],
  periodStart: '2026-06-01',
  periodEnd: '2026-06-15',
  payrollPeriods: [],
  stats: { totalGuards: 1, totalConfirmed: 0, totalExtensions: 0, unconfirmedCount: 0, needsAttentionCount: 0, editedCount: 0 },
  confirmedDetachmentIds: [],
  saOptions: [],
  currentSaFilter: null,
  isAdmin: true,
  currentStatusFilter: '',
  currentSearch: '',
  revalidatePath: '/dashboard/reports/dmc',
  viewer: { userId: 'u1', isAdmin: true, saDetachmentIds: [] },
  soundoffSurface: 'reports-sa' as const,
  rosterEditableDetachmentIds: ['det-1'],
  canResolveConflicts: true,
}

describe('DtrPivotTable — add-guard modal + remove button refresh wiring', () => {
  beforeEach(() => {
    stubPing()
    mocks.refresh.mockClear()
    mocks.removeAddedGuard.mockReset()
    window.confirm = vi.fn(() => true)
  })
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetSafeRefresh() })

  it('modal onClose only closes the modal — no refresh', async () => {
    const user = userEvent.setup()
    render(<DtrPivotTable {...props} />)
    await user.click(screen.getByRole('button', { name: '+ Add Guard' }))
    expect(screen.getByTestId('add-guard-modal')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'stub-close' }))
    expect(screen.queryByTestId('add-guard-modal')).toBeNull()
    await settleProbes()
    expect(mocks.refresh).toHaveBeenCalledTimes(0)
  })

  it('modal onChanged refreshes exactly once', async () => {
    const user = userEvent.setup()
    render(<DtrPivotTable {...props} />)
    await user.click(screen.getByRole('button', { name: '+ Add Guard' }))
    await user.click(screen.getByRole('button', { name: 'stub-changed' }))
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    // onChanged alone does not close the modal (a partial free-text add stays open).
    expect(screen.getByTestId('add-guard-modal')).toBeTruthy()
  })

  it('modal onNotice shows the message in a polite status pill, with no refresh of its own', async () => {
    const user = userEvent.setup()
    render(<DtrPivotTable {...props} />)
    await user.click(screen.getByRole('button', { name: '+ Add Guard' }))
    await user.click(screen.getByRole('button', { name: 'stub-notice' }))
    const pill = screen.getByRole('status')
    expect(pill.textContent).toBe('Juan is already on this DMC.')
    expect(pill.getAttribute('aria-live')).toBe('polite')
    await settleProbes()
    expect(mocks.refresh).toHaveBeenCalledTimes(0)
  })

  it('opening the Add Guard modal again clears a stale notice', async () => {
    const user = userEvent.setup()
    render(<DtrPivotTable {...props} />)
    await user.click(screen.getByRole('button', { name: '+ Add Guard' }))
    await user.click(screen.getByRole('button', { name: 'stub-notice' }))
    await user.click(screen.getByRole('button', { name: 'stub-close' }))
    expect(screen.getByRole('status').textContent).toBe('Juan is already on this DMC.')
    await user.click(screen.getByRole('button', { name: '+ Add Guard' }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('remove success refreshes once and passes the action exactly one argument', async () => {
    mocks.removeAddedGuard.mockResolvedValue({ success: true })
    const user = userEvent.setup()
    render(<DtrPivotTable {...props} />)
    await user.click(screen.getByTitle('Remove from DMC'))
    await user.click(await dialogBtn('Remove'))
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1))
    expect(mocks.removeAddedGuard).toHaveBeenCalledTimes(1)
    expect(mocks.removeAddedGuard.mock.calls[0]).toEqual(['added-1'])
  })

  it('remove error shows the message and does not refresh', async () => {
    mocks.removeAddedGuard.mockResolvedValue({ error: 'Payroll period is closed — cannot remove a guard from a locked DMC.' })
    const user = userEvent.setup()
    render(<DtrPivotTable {...props} />)
    await user.click(screen.getByTitle('Remove from DMC'))
    await user.click(await dialogBtn('Remove'))
    await waitFor(() => expect(mocks.removeAddedGuard).toHaveBeenCalledTimes(1))
    expect(await screen.findByText(/Payroll period is closed/)).toBeTruthy()
    await settleProbes()
    expect(mocks.refresh).toHaveBeenCalledTimes(0)
  })

  it('cancelling the confirm does nothing', async () => {
    const user = userEvent.setup()
    render(<DtrPivotTable {...props} />)
    await user.click(screen.getByTitle('Remove from DMC'))
    await user.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(window.confirm).not.toHaveBeenCalled()
    expect(mocks.removeAddedGuard).not.toHaveBeenCalled()
    await settleProbes()
    expect(mocks.refresh).not.toHaveBeenCalled()
  })

  it('the pivot no longer hands the modal a revalidatePath prop (source guard)', () => {
    const src = readFileSync(join(process.cwd(), 'components/reports/dmc/DtrPivotTable.tsx'), 'utf8')
    const mount = src.slice(src.indexOf('<AddGuardToDmcModal'), src.indexOf('/>', src.indexOf('<AddGuardToDmcModal')))
    expect(mount).not.toMatch(/revalidatePath/)
    expect(mount).toMatch(/onChanged=/)
  })
})
