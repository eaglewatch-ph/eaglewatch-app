import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { HELD_CLEAR_FAILED_MESSAGE, HELD_CLEAR_UNCERTAIN_MESSAGE } from '@/lib/movements/held-movements'

// Failures caught: (1) a returned, definite refusal (rate limit, database refusal) closing the dialog and throwing away the required note;
// (2) an outcome-unknown reply leaving the dialog and the stale row in place instead of closing and re-reading the list.

const safeRefresh = vi.fn()
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh, noteServerReached: () => false }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
const clear = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/admin/deployment/guard-movement/held/actions', () => ({ clearHeldMovement: clear }))

import HeldMovementsList, { type HeldRow } from '@/app/dashboard/admin/deployment/guard-movement/held/HeldMovementsList'

const ROW: HeldRow = {
  movementId: 'm1', typeLabel: 'New guard', guardName: 'Juan Dela Cruz (G-1)', storeName: 'Store A',
  effectiveDate: '2026-12-11', updatedAt: '2026-12-11T01:00:00Z', listedAt: '2026-12-12T00:00:00Z', reason: 'cutover_shape_new_guard',
}

async function openAndConfirm() {
  render(<HeldMovementsList rows={[ROW]} />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Clear hold' })) })
  await dialog()
  fireEvent.change(await screen.findByLabelText(/Note \(required\)/), { target: { value: 'checked the paper record' } })
  await act(async () => { fireEvent.click(await dialogBtn('Clear hold')) })
}

beforeEach(() => {
  vi.clearAllMocks()
  clear.mockResolvedValue({ ok: true, data: { status: 'cleared' } })
})

describe('HeldMovementsList clear dialog', () => {
  it('shows the plain-English reason, not the stored code', () => {
    render(<HeldMovementsList rows={[ROW]} />)
    expect(screen.queryByText(/cutover_shape_new_guard/)).toBeNull()
    expect(screen.getByText(/Why: A new-guard movement/)).toBeInTheDocument()
  })

  it('a returned definite refusal keeps the dialog open with the note', async () => {
    clear.mockResolvedValue({ error: HELD_CLEAR_FAILED_MESSAGE })
    await openAndConfirm()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(HELD_CLEAR_FAILED_MESSAGE))
    await dialog()
    expect(screen.getByLabelText(/Note \(required\)/)).toHaveValue('checked the paper record')
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('an outcome-unknown reply closes the dialog and re-reads the list once', async () => {
    clear.mockResolvedValue({ error: HELD_CLEAR_UNCERTAIN_MESSAGE, uncertain: true })
    await openAndConfirm()
    await waitFor(() => expect(safeRefresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).toHaveBeenCalledWith(HELD_CLEAR_UNCERTAIN_MESSAGE)
  })

  it('a success closes the dialog', async () => {
    await openAndConfirm()
    await waitFor(() => expect(toast.success).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })
})
