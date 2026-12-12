import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

// The status dropdown is one-time useState; after a restore or reassign the page refreshes and the
// saved status arrives as a NEW prop. The dropdown must follow it, or the next Save (say a notes-only
// edit) sees "dropdown != saved status" and starts an unintended transition back to the old status.

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn(), message: vi.fn(), dismiss: vi.fn() },
}))

const mocks = vi.hoisted(() => ({
  updateMovementReport: vi.fn(),
  updateMovementTypedFields: vi.fn(),
  dispatchMovementTransition: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  updateMovementReport: mocks.updateMovementReport,
  updateMovementTypedFields: mocks.updateMovementTypedFields,
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/transition-dispatch', () => ({
  dispatchMovementTransition: mocks.dispatchMovementTransition,
}))

import AdminEditPanel from '../AdminEditPanel'

const audit = {
  submittedAt: '2026-10-01T00:00:00Z', submittedByName: 'Sup', submittedByIsAdmin: false,
  reviewedAt: null, reviewedByName: null, reviewedByIsAdmin: false,
  editedAt: null, editedByName: null, editedByIsAdmin: false,
}

function panel(review_status: string) {
  return (
    <AdminEditPanel userId="u1"
      id="m1"
      initial={{
        movement_type: 'on_educational_leave', detachment_id: 'd1', effective_date: '2026-10-01', expected_return: null,
        notes: null, reviewer_notes: null, review_status, applied_to_status: false,
      }}
      detachments={[{ id: 'd1', name: 'Det 1' }]}
      guardMeta={{ full_name: 'G One', guard_code: 'G1', position: 'SG', status: 'on_duty' }}
      supervisorName="Sup"
      createdAt="2026-10-01T00:00:00Z"
      audit={audit}
    />
  )
}

const statusSelect = () =>
  screen.getAllByRole('combobox').find((s) => s.querySelector('option[value="acknowledged"]')) as HTMLSelectElement
const notesBox = (container: HTMLElement) => container.querySelector('textarea[rows="4"]') as HTMLTextAreaElement
const saveBtn = () => screen.getByRole('button', { name: /Save Changes|Saving/ }) as HTMLButtonElement
async function clickSave() {
  await waitFor(() => expect(saveBtn().disabled).toBe(false))
  await act(async () => { fireEvent.click(saveBtn()) })
}

beforeEach(() => {
  stubPing()
  refresh.mockReset()
  mocks.updateMovementReport.mockReset().mockResolvedValue({ ok: true })
  mocks.updateMovementTypedFields.mockReset().mockResolvedValue({ ok: true })
  mocks.dispatchMovementTransition.mockReset().mockResolvedValue({ ok: true })
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
})

describe('AdminEditPanel status dropdown follows the saved status', () => {
  it('a refresh that delivers a new saved status moves the dropdown; a notes-only Save then starts no status change', async () => {
    const { container, rerender } = render(panel('flagged'))
    expect(statusSelect().value).toBe('flagged')

    // The restore / reassign succeeded server-side and the page refreshed.
    rerender(panel('pending'))
    expect(statusSelect().value).toBe('pending')

    fireEvent.change(notesBox(container), { target: { value: 'only the notes changed' } })
    await clickSave()
    await waitFor(() => expect(mocks.updateMovementReport).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(saveBtn().disabled).toBe(false))
    expect(mocks.dispatchMovementTransition).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a refresh with the SAME saved status keeps the admin\'s pending dropdown pick and other edits', () => {
    const { container, rerender } = render(panel('pending'))
    fireEvent.change(statusSelect(), { target: { value: 'acknowledged' } })
    fireEvent.change(notesBox(container), { target: { value: 'half-typed' } })

    rerender(panel('pending'))
    expect(statusSelect().value).toBe('acknowledged')
    expect(notesBox(container).value).toBe('half-typed')
  })
})
