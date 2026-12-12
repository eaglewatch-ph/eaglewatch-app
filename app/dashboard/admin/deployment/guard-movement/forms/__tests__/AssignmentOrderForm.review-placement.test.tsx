// @vitest-environment jsdom
// Review-placement mode (#1907): the destination starts blank, a hint says so, and a submit without a choice is refused.
// An ordinary Assignment Order keeps the guard's current detachment as the default.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const h = vi.hoisted(() => ({ createAO: vi.fn() }))
vi.mock('../../actions', () => ({ createAOLikeMovement: (...a: unknown[]) => h.createAO(...a) }))
vi.mock('./../shared/DetachmentField', () => ({
  default: ({ value }: { value: string }) => <div data-testid="det" data-value={value} />,
}))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-11-14' }))
vi.mock('@/lib/forms/use-controlled-draft', () => ({ useControlledDraft: () => ({ restored: null, restoredAt: null, clear: vi.fn() }) }))
vi.mock('@/components/forms/RestoredDraftBanner', () => ({ default: () => null }))
// The duplicate check's debounced lookup builds a real browser client (no env here); keep its timer out of the test, as the sibling form tests do.
vi.mock('@/lib/movements/DuplicateMovementWarning', () => ({ default: () => null }))
vi.mock('@/components/awol/RehireFlagWarning', () => ({ default: () => null }))
vi.mock('@/components/training/TrainingEligibilityWarning', () => ({ default: () => null }))

import AssignmentOrderForm from '../AssignmentOrderForm'

const GUARD = { id: 'g1', full_name: 'Guard One', guard_code: 'G-1', guard_position: 'SG', detachment_id: 'd-current' }
const HINT = 'Choose where the guard should be posted now'

function draw(initial: Record<string, unknown> | null) {
  return render(
    <AssignmentOrderForm
      guard={GUARD} detachments={[{ id: 'd-current', name: 'Current' }]} audience="admin" onClose={vi.fn()}
      onSubmit={vi.fn(async () => ({ ok: true }))} movementType="assignment_order" initial={initial} userId="u1"
    />,
  )
}

afterEach(() => { cleanup(); h.createAO.mockReset() })

describe('AssignmentOrderForm review placement', () => {
  it('starts with a blank destination and the hint, and refuses to submit until one is chosen', async () => {
    draw({ review_placement: true })
    expect(screen.getByTestId('det').getAttribute('data-value')).toBe('')
    expect(screen.getByText(HINT)).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })) })
    expect(h.createAO).not.toHaveBeenCalled()
    expect(screen.getAllByText(HINT).length).toBeGreaterThan(0)
  })

  it('an ordinary Assignment Order still defaults to the guard’s current detachment, with no hint', () => {
    draw(null)
    expect(screen.getByTestId('det').getAttribute('data-value')).toBe('d-current')
    expect(screen.queryByText(HINT)).toBeNull()
  })
})
