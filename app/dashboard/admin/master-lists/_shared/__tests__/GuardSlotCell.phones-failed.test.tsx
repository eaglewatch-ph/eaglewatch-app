// While the gated phone read has failed, a slot ROW's phone is unknown: every save / clear / move would carry
// phone=null as its compare-and-swap expectation and be refused as 'stale'. The cell is therefore read-only (with a
// fixed notice) and a phone-only slot still shows as occupied, never as the empty "+".
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const { saveSlot, clearSlot, moveSlot } = vi.hoisted(() => ({ saveSlot: vi.fn(), clearSlot: vi.fn(), moveSlot: vi.fn() }))
vi.mock('../slot-actions', () => ({
  saveSlot: (...a: unknown[]) => saveSlot(...a),
  clearSlot: (...a: unknown[]) => clearSlot(...a),
  moveSlot: (...a: unknown[]) => moveSlot(...a),
  getRecentStarters: async () => [],
}))
vi.mock('../UndoRedoProvider', () => ({ useUndoRedo: () => ({ recordOp: vi.fn() }) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import GuardSlotCell, { PHONES_FAILED_EDIT_NOTICE } from '../GuardSlotCell'

afterEach(() => { cleanup(); vi.clearAllMocks() })

const cell = (over: Partial<React.ComponentProps<typeof GuardSlotCell>> = {}) => render(
  <GuardSlotCell
    detachmentId="det-1" slotNumber={2} guardName={null} guardPhone={null} employeeId={null}
    isReliever={false} guardOptions={[]} mode="tile" canEdit canMoveToReliever {...over}
  />,
)

describe('GuardSlotCell with the phone read failed', () => {
  it('a phone-only slot (name null, phone unreadable) shows as occupied, not as the empty +', () => {
    cell({ phonesFailed: true, slotExists: true })
    expect(screen.getByText('(no name)')).toBeTruthy()
    expect(screen.queryByText('+')).toBeNull()
  })

  it('clicking an occupied cell shows the fixed notice and opens no editor (no save / clear / move is reachable)', () => {
    cell({ phonesFailed: true, slotExists: true })
    fireEvent.click(screen.getByText('(no name)'))
    expect(toast.error).toHaveBeenCalledWith(PHONES_FAILED_EDIT_NOTICE)
    expect(PHONES_FAILED_EDIT_NOTICE).toBe('Phone numbers could not be loaded — refresh to edit')
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByText('Move to:')).toBeNull()
    expect(saveSlot).not.toHaveBeenCalled()
    expect(clearSlot).not.toHaveBeenCalled()
    expect(moveSlot).not.toHaveBeenCalled()
  })

  it('a named slot is locked too (its stored phone is unknown), and says why in its tooltip', () => {
    const { container } = cell({ phonesFailed: true, slotExists: true, guardName: 'Juan Cruz' })
    fireEvent.click(screen.getByText('Juan Cruz'))
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(container.querySelector('[aria-disabled="true"]')?.getAttribute('title')).toBe(PHONES_FAILED_EDIT_NOTICE)
  })

  it('an EMPTY slot (no row) stays editable while the phone read is down: it has no phone to protect', () => {
    cell({ phonesFailed: true, slotExists: false })
    fireEvent.click(screen.getByText('+'))
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('with the phones loaded, a phone-only slot is editable and Move is offered', () => {
    cell({ phonesFailed: false, slotExists: true, guardPhone: '09171234567' })
    fireEvent.click(screen.getByText('(no name)'))
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy()
    expect(screen.getByText('Move to:')).toBeTruthy()
  })

  it('with the phones loaded, a slot ROW with no readable name, phone or link is FILLED (its phone is hidden from this viewer, #2448), never the empty +', () => {
    cell({ phonesFailed: false, slotExists: true })
    expect(screen.getByText('(no name, number hidden)')).toBeTruthy()
    expect(screen.queryByText('+')).toBeNull()
  })
})
