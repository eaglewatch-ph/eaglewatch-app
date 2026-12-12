// Shared by the ManagedCombobox / OptionListCombobox tests.
import { screen, waitFor } from '@testing-library/react'
import { expect } from 'vitest'

/**
 * Resolves once the picker's trigger is enabled again, i.e. its write (create / rename / delete) has finished.
 * The trigger is disabled while a write runs, and the success toast fires INSIDE that window, so a test that
 * acts on the toast or reopens the menu straight away would hit a disabled / ignored control.
 * `hidden: true` because an open dialog hides the trigger from the accessibility tree.
 */
export const writeDone = (name = 'City') =>
  waitFor(() => expect((screen.getByRole('button', { name, hidden: true }) as HTMLButtonElement).disabled).toBe(false))

/**
 * Clicks a mocked toast's Undo the way sonner does: the action's onClick gets a cancelable click event.
 * `options` is the second argument the picker passed to toast.success. Returns the event, so a test can see
 * whether the handler called preventDefault (which tells sonner to keep the toast).
 */
export function clickToastAction(options: unknown): MouseEvent {
  const action = (options as { action?: { onClick: (e: MouseEvent) => void } }).action
  expect(action).toBeTruthy()
  const event = new MouseEvent('click', { bubbles: true, cancelable: true })
  action!.onClick(event)
  return event
}
