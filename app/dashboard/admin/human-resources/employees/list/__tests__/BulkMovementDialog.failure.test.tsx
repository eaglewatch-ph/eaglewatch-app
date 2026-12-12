import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

// h34 / #1913: a failed bulk apply shows the server's FIXED text (or our own on a rejection), never exception text; one
// `action.rejected` breadcrumb and one `onRefused` (the parent's useSafeRefresh) on the RPC-failure and rejection paths.
// An ordinary validation failure is shown and nothing else happens.
const { breadcrumb, noteReached } = vi.hoisted(() => ({ breadcrumb: vi.fn(), noteReached: vi.fn(() => false) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
// After a RETURNED result the dialog acknowledges the server (lib/ui/safe-refresh.ts contract); a rejection does not.
vi.mock('@/lib/ui/safe-refresh', () => ({ noteServerReached: noteReached }))

import BulkMovementDialog from '../BulkMovementDialog'
import { BULK_APPLY_FAILED_MESSAGE } from '@/lib/employees/bulk-movements'
import type { BulkSelection } from '@/components/admin/queue-page/bulk-selection'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const sel: BulkSelection = { mode: 'ids', ids: ['a', 'b'] }

beforeEach(() => { vi.clearAllMocks(); noteReached.mockReturnValue(false) })

async function applyWith(onApply: () => Promise<unknown>) {
  const onRefused = vi.fn()
  const onResult = vi.fn()
  render(
    <BulkMovementDialog
      open selection={sel} capturedCount={2} filterSummary="all" filter={{}}
      recount={vi.fn(async () => 2)} detachments={[]}
      onApply={onApply as never} onResult={onResult} onRefused={onRefused} onCancel={vi.fn()}
    />,
  )
  fireEvent.change(screen.getByLabelText('Movement'), { target: { value: 'resigned' } })
  fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: 'because' } })
  const apply = screen.getByRole('button', { name: 'Apply movement' })
  await waitFor(() => expect(apply).toBeEnabled())
  fireEvent.click(apply)
  return { onRefused, onResult }
}

describe('BulkMovementDialog failure paths', () => {
  it('the fixed RPC-failure text: shown as is, breadcrumb x1, onRefused x1, onResult x0', async () => {
    const { onRefused, onResult } = await applyWith(async () => ({ ok: false, error: BULK_APPLY_FAILED_MESSAGE }))
    expect(await screen.findByText(BULK_APPLY_FAILED_MESSAGE)).toBeTruthy()
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'employees-bulk:apply')
    expect(onRefused).toHaveBeenCalledTimes(1)
    expect(onResult).not.toHaveBeenCalled()
  })

  it('a rejection: our own fixed text (no exception text), breadcrumb x1, onRefused x1', async () => {
    const { onRefused } = await applyWith(async () => { throw new Error('socket hang up') })
    expect(await screen.findByText(/Bulk apply failed — check your connection/)).toBeTruthy()
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(onRefused).toHaveBeenCalledTimes(1)
  })

  // #2066: signed out (the middleware's 401): the note, and no onRefused (the parent's refresh would redirect to /login and drop the form).
  it('a signed-out rejection: the signed-out note, breadcrumb x1, onRefused x0', async () => {
    const { onRefused } = await applyWith(async () => { throw new Error(SIGNED_OUT_BODY) })
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(onRefused).not.toHaveBeenCalled()
  })

  it('an ordinary validation failure is shown with no breadcrumb and no refresh', async () => {
    const { onRefused } = await applyWith(async () => ({ ok: false, error: 'End date must be on or after the effective date.' }))
    expect(await screen.findByText('End date must be on or after the effective date.')).toBeTruthy()
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(onRefused).not.toHaveBeenCalled()
  })

  it('a returned ok result: noteServerReached x1, onResult x1 (the parent refreshes), onRefused x0', async () => {
    const { onRefused, onResult } = await applyWith(async () => ({ ok: true, applied: 2 }))
    await waitFor(() => expect(onResult).toHaveBeenCalledTimes(1))
    expect(noteReached).toHaveBeenCalledTimes(1)
    expect(onRefused).not.toHaveBeenCalled()
  })

  it('a validation failure while a recovery refresh was owed: the owed refresh runs once (onRefused x1), no breadcrumb', async () => {
    noteReached.mockReturnValue(true)
    const { onRefused } = await applyWith(async () => ({ ok: false, error: 'End date must be on or after the effective date.' }))
    expect(await screen.findByText('End date must be on or after the effective date.')).toBeTruthy()
    expect(noteReached).toHaveBeenCalledTimes(1)
    expect(onRefused).toHaveBeenCalledTimes(1)
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('the fixed RPC-failure text while a refresh is also owed: onRefused x1 only', async () => {
    noteReached.mockReturnValue(true)
    const { onRefused } = await applyWith(async () => ({ ok: false, error: BULK_APPLY_FAILED_MESSAGE }))
    expect(await screen.findByText(BULK_APPLY_FAILED_MESSAGE)).toBeTruthy()
    expect(onRefused).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledTimes(1)
  })

  it('a rejection is not an answer: noteServerReached x0', async () => {
    await applyWith(async () => { throw new Error('socket hang up') })
    expect(await screen.findByText(/Bulk apply failed — check your connection/)).toBeTruthy()
    expect(noteReached).not.toHaveBeenCalled()
  })
})
