// app/dashboard/admin/clients/detachments/[id]/idofs/IdofRowActions.test.tsx
//
// The delete now confirms in an in-app dialog (see __tests__/IdofRowActions.confirm.test.tsx for the
// dialog's own cases); these tests drive it through the dialog's Delete button.
//
// Code-review fix: onDelete's `await deleteIdof(...)` used to run inside a
// fire-and-forget async IIFE (`void (async () => { ... })()`), so a rejection
// — the gate throwing `Error(gate.error)` when the section is read-only for
// this admin's classification — was an unhandled rejection: no toast, no
// console signal a user could act on, just a silent no-op click. Surfaced as a toast with
// a FIXED sentence (house rule S — the caught text never reaches the user).
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import IdofRowActions from './IdofRowActions'
import { idofLine } from '@/lib/post-proposals/test-fixtures'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const actions = vi.hoisted(() => ({
  updateIdof: vi.fn(), deleteIdof: vi.fn(), duplicateIdof: vi.fn(), flagIdof: vi.fn(), unflagIdof: vi.fn(),
}))
vi.mock('./actions', () => actions)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const PATHNAME = '/dashboard/admin/clients/detachments/site/idofs'
const nav = vi.hoisted(() => ({ searchParams: new URLSearchParams() }))
const DELETE_REJECTED = 'Delete failed — check your connection and try again. It may already be deleted.'
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => nav.searchParams,
  usePathname: () => '/dashboard/admin/clients/detachments/site/idofs',
}))

beforeAll(() => {
  // Radix DropdownMenu's open/close interactions need these in jsdom.
  if (!Element.prototype.hasPointerCapture) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element.prototype as any).hasPointerCapture = () => false
  }
  if (!Element.prototype.scrollIntoView) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (Element.prototype as any).scrollIntoView = () => {}
  }
})

beforeEach(() => {
  vi.resetAllMocks()
  nav.searchParams = new URLSearchParams()
  window.history.pushState({}, '', PATHNAME)
  // A leftover native confirm must not be what lets the delete through.
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const entry = idofLine({ ds: 1 })

// Radix DropdownMenu opens on pointerdown, not a synthetic `click` event —
// `fireEvent.click` never opens it in jsdom. userEvent fires the full
// pointer/mouse sequence, which is what Radix actually listens for.
async function openMenuAndClickDelete() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: /^IDOF .+ from \d{4}-\d{2}-\d{2} actions$/ }))
  const deleteItem = await screen.findByText('Delete')
  await user.click(deleteItem)
  // The prompt is the in-app dialog: nothing runs until its Delete button is clicked.
  expect(window.confirm).not.toHaveBeenCalled()
  fireEvent.click(await dialogBtn('Delete'))
}

describe('IdofRowActions — onDelete error surfacing', () => {
  it('surfaces a rejected deleteIdof (e.g. the read-only-classification gate) via a fixed toast.error sentence', async () => {
    actions.deleteIdof.mockRejectedValue(new Error('Read-only access for your classification'))
    render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={entry} />)
    await openMenuAndClickDelete()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Read-only access'))
  })

  it('shows the same fixed sentence for a non-Error rejection', async () => {
    actions.deleteIdof.mockRejectedValue('boom')
    render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={entry} />)
    await openMenuAndClickDelete()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(DELETE_REJECTED))
  })

  it('a successful delete tags idofSaved via a shallow write and does not toast an error', async () => {
    actions.deleteIdof.mockResolvedValue({ deleted: true })
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={entry} />)
    await openMenuAndClickDelete()
    await waitFor(() => expect(replaceSpy).toHaveBeenCalled())
    const [, , urlArg] = replaceSpy.mock.calls[0]
    const url = new URL(String(urlArg), window.location.origin)
    expect(url.searchParams.get('idofSaved')).toBe('site')
    expect(toast.error).not.toHaveBeenCalled()
  })

  // { deleted: false } is a resolved, non-error outcome (row already gone,
  // or the augmentation-owned early return) — onDelete only tags idofSaved
  // `if (result.deleted)`, so this must write nothing to the URL; nothing
  // failed, but nothing was deleted either, so it is an info toast (not a success).
  it('a { deleted: false } result writes no idofSaved param and shows an info toast, not an error or success', async () => {
    actions.deleteIdof.mockResolvedValue({ deleted: false })
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={entry} />)
    await openMenuAndClickDelete()
    await waitFor(() => expect(actions.deleteIdof).toHaveBeenCalled())
    await waitFor(() => expect(toast.info).toHaveBeenCalledTimes(1))
    expect(replaceSpy).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})
