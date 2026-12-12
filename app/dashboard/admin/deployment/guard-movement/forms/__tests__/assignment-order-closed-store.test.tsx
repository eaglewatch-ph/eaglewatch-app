import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

// Closed-store checks (3b-1 X3): editing a PENDING Assignment Order whose store has since closed shows a "Closed" chip with the
// closing day beside the store field; an open store, a non-pending order, or a new filing shows none; picking another store clears it.

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() } }))
vi.mock('../../actions', () => ({ createAOLikeMovement: vi.fn() }))
vi.mock('@/lib/movements/DuplicateMovementWarning', () => ({ default: () => null }))
vi.mock('@/components/awol/RehireFlagWarning', () => ({ default: () => null }))
vi.mock('@/components/training/TrainingEligibilityWarning', () => ({ default: () => null }))
// The real picker hits server actions; this stand-in shows the current label and lets a test pick another store.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ defaultLabel, onChange }: { defaultLabel?: string; onChange?: (d: { id: string } | null) => void }) => (
    <div>
      <span data-testid="picker-label">{defaultLabel}</span>
      <button type="button" onClick={() => onChange?.({ id: 'd-open' })}>pick open store</button>
    </div>
  ),
}))

import AssignmentOrderForm from '../AssignmentOrderForm'
import { TodayProvider } from '@/lib/datetime/today-context'
import { fireEvent } from '@testing-library/react'

const GUARD = { id: 'g1', full_name: 'Test Guard', guard_code: 'G-1', guard_position: 'SG', detachment_id: 'd-open' }
const DETS = [
  { id: 'd-open', name: 'Open Store', status: 'operational', end_date: null },
  { id: 'd-closed', name: 'Closed Store', status: 'terminated', end_date: '2026-10-03' },
]

function view(over: { reviewStatus?: string; detachmentId?: string; editing?: boolean } = {}) {
  const editing = over.editing ?? true
  return render(
    <TodayProvider today="2026-10-05" nowMs={0}>
      <AssignmentOrderForm
        guard={GUARD}
        detachments={DETS}
        audience="admin"
        onClose={vi.fn()}
        onSubmit={vi.fn(async () => ({ ok: true }))}
        movementType="assignment_order"
        userId="u1"
        initial={editing ? { detachment_id: over.detachmentId ?? 'd-closed', review_status: over.reviewStatus ?? 'pending' } : null}
        editingId={editing ? 'm1' : undefined}
      />
    </TodayProvider>,
  )
}

afterEach(cleanup)

describe('AssignmentOrderForm: closed store chip (X3)', () => {
  it('pending order on a closed store: the Closed chip with the closing day', () => {
    view()
    expect(screen.getByText('Closed')).toBeTruthy()
    expect(document.querySelector('time')?.getAttribute('datetime')).toBe('2026-10-03')
  })

  it('pending order on an open store: no chip', () => {
    view({ detachmentId: 'd-open' })
    expect(screen.queryByText('Closed')).toBeNull()
  })

  it('an acknowledged order on a closed store: no chip (history, not a live target)', () => {
    view({ reviewStatus: 'acknowledged' })
    expect(screen.queryByText('Closed')).toBeNull()
  })

  it('a new filing (no initial row): no chip', () => {
    view({ editing: false })
    expect(screen.queryByText('Closed')).toBeNull()
  })

  it('picking an open store clears the chip', () => {
    view()
    expect(screen.getByText('Closed')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'pick open store' }))
    expect(screen.queryByText('Closed')).toBeNull()
  })
})
