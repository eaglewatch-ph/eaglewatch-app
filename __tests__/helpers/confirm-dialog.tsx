// Shared scaffolding for ConfirmActionDialog tests (the F6 window.confirm → dialog conversion).
// Selectors, fixtures and cases stay local to each test file — only the plumbing lives here.
import { expect } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'

/** A promise you settle by hand — drives the "slow server" (dialog pending) cases. */
export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

/** What a server action that called redirect() rejects with on the client. */
export const nextRedirect = () =>
  Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;push;/x;307;' })

// ConfirmActionDialog code-splits its Radix body (components/ui/lazy-dialog.tsx): on a
// cold first open a modal "Loading…" shell with role=alertdialog and aria-busy="true"
// stands in until the chunk lands. A query that matched the shell would return an
// element that is then REMOVED (and has none of the dialog's controls), so every
// query below re-runs on each poll and only accepts an alertdialog that is not busy.
const realDialog = () => {
  const el = screen.getByRole('alertdialog')
  expect(el).not.toHaveAttribute('aria-busy', 'true')
  return el
}

/** The open confirm dialog (waits for the chunk to load and the dialog to mount). */
export const dialog = () => waitFor(realDialog)

/** A button inside the open confirm dialog, by accessible name (waits for it). */
export const dialogBtn = (name: string) =>
  waitFor(() => within(realDialog()).getByRole('button', { name }))

/**
 * Click a control once it is enabled. A retry must wait for the previous attempt's
 * transition to settle: the error toast and the dialog close land BEFORE `isPending`
 * clears, so the trigger is still `disabled` (click ignored) and the confirm button
 * still carries its "…ing…" label until then. `get` is re-queried on every poll.
 */
export const clickWhenEnabled = async (get: () => HTMLElement) => {
  // aria-disabled (a focusable, activation-blocked button, e.g. StoreClosedRevertDialog's settle window) is not enabled either.
  await waitFor(() => { expect(get()).toBeEnabled(); expect(get()).not.toHaveAttribute('aria-disabled', 'true') })
  fireEvent.click(get())
}

/** Re-queryable getter for a button inside the open confirm dialog, by accessible name. */
export const confirmBtn = (name: string) => () => within(realDialog()).getByRole('button', { name })
