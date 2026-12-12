import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

import { GuardMovedOnDialog } from '../GuardMovedOnDialog'

const MSG = 'Juan has moved on since this movement (now Suspended at Beta Plaza) — nothing was changed. Cancelling would have put them back to On Duty.'

afterEach(() => cleanup())

function open(over: Partial<React.ComponentProps<typeof GuardMovedOnDialog>> = {}) {
  const onConfirm = vi.fn()
  const onOpenChange = vi.fn()
  render(<GuardMovedOnDialog open onOpenChange={onOpenChange} message={MSG} canCancelRecordOnly onConfirm={onConfirm} {...over} />)
  return { onConfirm, onOpenChange }
}

// Failure caught (#1752): the admin is stopped with a bare error toast and has no way to cancel the record without moving the guard, or the
// dialog hides the server's sentence (guard name, where they are now, where the cancel would have put them) and the admin decides blind.
describe('GuardMovedOnDialog', () => {
  it('shows the title and the server sentence, with "Cancel the record only" and "Keep it" when the server offers the record-only cancel', async () => {
    open()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Guard has moved on')
    expect(dlg).toHaveTextContent(MSG)
    await dialogBtn('Cancel the record only')
    await dialogBtn('Keep it')
  })

  // Failure caught: a double click sends two record-only cancels; the second answers a confusing conflict.
  it('"Cancel the record only" calls onConfirm once and is disabled while busy', async () => {
    const { onConfirm } = open()
    fireEvent.click(await dialogBtn('Cancel the record only'))
    expect(onConfirm).toHaveBeenCalledTimes(1)
    cleanup()
    const busy = open({ pending: true })
    const dlg = await dialog()
    const btn = within(dlg).getByRole('button', { name: 'Cancelling…' })
    expect(btn).toBeDisabled()
    fireEvent.click(btn)
    expect(busy.onConfirm).not.toHaveBeenCalled()
  })

  // Failure caught: a supervisor (or a stop the server does not allow overriding) is offered a record-only cancel the server would refuse.
  it('without canCancelRecordOnly there is only OK: no record-only button, OK just closes', async () => {
    const { onConfirm, onOpenChange } = open({ canCancelRecordOnly: false })
    const dlg = await dialog()
    expect(screen.queryByRole('button', { name: 'Cancel the record only' })).toBeNull()
    // Failure caught: the shared dialog always rendered its dismiss button, so a supervisor saw "OK" next to a second "Close".
    expect(within(dlg).getAllByRole('button').map((b) => b.textContent)).toEqual(['OK'])
    fireEvent.click(await dialogBtn('OK'))
    expect(onConfirm).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  // Failure caught: Escape does not dismiss, so the admin is trapped, or Escape runs the record-only cancel.
  it('Escape and "Keep it" close without confirming', async () => {
    const { onConfirm, onOpenChange } = open()
    const dlg = await dialog()
    fireEvent.keyDown(dlg, { key: 'Escape' })
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    onOpenChange.mockClear()
    fireEvent.click(await dialogBtn('Keep it'))
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false))
    expect(onConfirm).not.toHaveBeenCalled()
  })
})
