import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { clickWhenEnabled, confirmBtn, deferred, dialog, dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

import ConfirmDeleteForm from '../ConfirmDeleteForm'

// The real message the one production caller (SA sound-off detail page) passes.
const SOUNDOFF_MESSAGE = 'Delete this sound-off? It moves to Trash — a super-admin can restore it.'

const action = vi.fn()
const trigger = () => screen.getByRole('button', { name: 'Delete Sound-off' })
const renderForm = (props: Partial<React.ComponentProps<typeof ConfirmDeleteForm>> = {}) =>
  render(<ConfirmDeleteForm action={action} label="Delete Sound-off" message={SOUNDOFF_MESSAGE} {...props} />)

beforeEach(() => {
  action.mockResolvedValue(undefined)
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('ConfirmDeleteForm confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does not run the action yet', async () => {
    renderForm()
    fireEvent.click(trigger())
    expect(await dialog()).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(action).not.toHaveBeenCalled()
  })

  it('splits the caller message at the first "?" into title and description', async () => {
    renderForm()
    fireEvent.click(trigger())
    const d = await dialog()
    expect(d).toHaveTextContent('Delete this sound-off?')
    expect(d).toHaveTextContent('It moves to Trash — a super-admin can restore it.')
    expect(screen.getByRole('heading', { name: 'Delete this sound-off?' })).toBeInTheDocument()
    expect(d).toHaveAccessibleDescription('It moves to Trash — a super-admin can restore it.')
  })

  it('the default message splits into "Are you sure?" and "This cannot be undone."', async () => {
    render(<ConfirmDeleteForm action={action} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    const d = await dialog()
    expect(screen.getByRole('heading', { name: 'Are you sure?' })).toBeInTheDocument()
    expect(d).toHaveTextContent('This cannot be undone.')
  })

  it('a message with no "?" becomes the title with nothing extra in the description', async () => {
    renderForm({ message: 'Remove this row' })
    fireEvent.click(trigger())
    await dialog()
    expect(screen.getByRole('heading', { name: 'Remove this row' })).toBeInTheDocument()
    expect(await dialog()).toHaveAccessibleDescription('')
  })

  it('Cancel runs nothing', async () => {
    renderForm()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(action).not.toHaveBeenCalled()
  })

  it('Confirm awaits the action once, then closes the dialog', async () => {
    renderForm()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(action).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, label switches, no second call', async () => {
    const d = deferred<void>()
    action.mockReturnValue(d.promise)
    renderForm()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(confirmBtn('Deleting…')()).toBeDisabled())
    expect(confirmBtn('Cancel')()).toBeDisabled()
    fireEvent.click(confirmBtn('Deleting…')())
    expect(action).toHaveBeenCalledTimes(1)
    d.resolve()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a rejected call toasts fixed wording (never the exception text), closes, and a retry opens a fresh dialog that can succeed', async () => {
    action.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderForm()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to fetch') // rule S: never the exception's own text
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(() => screen.getByRole('button', { name: /^(Delete Sound-off|Deleting…)$/ }))
    await dialog()
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a production-redacted server error (digest, boilerplate message) shows neutral copy, not the boilerplate', async () => {
    action.mockRejectedValueOnce(
      Object.assign(new Error('An error occurred in the Server Components render.'), { digest: '1234567' }),
    )
    renderForm()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not delete — reload and try again'))
  })

  it('a rejection with no message gets the same fixed wording', async () => {
    action.mockRejectedValueOnce(undefined)
    renderForm()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again.'))
  })

  it('a NEXT_REDIRECT rejection (successful delete) toasts nothing and leaves no unhandled rejection', async () => {
    action.mockRejectedValue(nextRedirect())
    renderForm()
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('keeps the public props: className and ariaLabel land on the trigger', () => {
    render(<ConfirmDeleteForm action={action} className="my-class" ariaLabel="Remove thing" label="×" />)
    const b = screen.getByRole('button', { name: 'Remove thing' })
    expect(b).toHaveClass('my-class')
    expect(b).toHaveAttribute('type', 'button')
  })
})
