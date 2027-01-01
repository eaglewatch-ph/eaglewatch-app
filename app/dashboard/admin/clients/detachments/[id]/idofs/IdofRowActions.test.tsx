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
  changeIdofHoursFromDate: vi.fn(),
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

describe('IdofRowActions — Hours changed on a date', () => {
  const ITEM = 'Hours changed on a date'
  const openMenu = async () => {
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /actions$/ }))
    return user
  }

  it('is not offered for a decrease line or without edit rights, and a report-owned line has no menu', async () => {
    for (const [line, canEdit] of [[idofLine({ ds: 1, requestType: 'decrease' }), true], [entry, false]] as const) {
      render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={line} canEdit={canEdit} />)
      await openMenu()
      expect(screen.getByRole('menuitem', { name: 'Duplicate' })).toBeTruthy()
      expect(screen.queryByRole('menuitem', { name: ITEM })).toBeNull()
      cleanup()
    }
    render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={{ ...entry, augmentation_report_id: 'r1' } as typeof entry} canEdit />)
    expect(screen.queryByRole('button', { name: /actions$/ })).toBeNull()
  })

  it('saves nothing until something would change, sends the typed values, and keeps them when refused', async () => {
    actions.changeIdofHoursFromDate.mockResolvedValue({ error: 'Reload the page and try again.' })
    render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={entry} canEdit />)
    const user = await openMenu()
    await user.click(screen.getByRole('menuitem', { name: ITEM }))
    const save = await screen.findByRole('button', { name: 'Save' })
    expect(screen.getByLabelText('Hours before')).toHaveValue(12)
    expect(screen.getByLabelText('New hours start on')).toHaveValue('')
    fireEvent.change(screen.getByLabelText('New hours start on'), { target: { value: '2999-03-01' } })
    expect(save).toBeDisabled()
    expect(screen.getByText('Nothing would change yet: enter different hours.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Hours from that date'), { target: { value: '10' } })
    fireEvent.click(screen.getByRole('checkbox', { name: 'Tell Accounting' }))
    fireEvent.click(save)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Reload the page and try again.'))
    expect(actions.changeIdofHoursFromDate).toHaveBeenCalledWith({
      detachmentId: 'site', line: { id: entry.id, hours: 12, start_date: '2026-01-01', end_date: null },
      fromDate: '2999-03-01', hoursBefore: 12, hoursAfter: 10, tellAccounting: false,
    })
    expect(screen.getByLabelText('Hours from that date')).toHaveValue(10)
    expect(toast.success).not.toHaveBeenCalled()
  })
})

describe('IdofRowActions — the windows inside the store form', () => {
  const openView = () => fireEvent.click(screen.getByRole('button', { name: 'View' }))

  it('Save sends the line as it was when the window opened, not as a refresh has since made it', async () => {
    const { rerender } = render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={entry} canEdit />)
    openView()
    const save = await screen.findByRole('button', { name: 'Save' })
    rerender(<IdofRowActions detachmentId="site" detachmentName="Site" entry={{ ...entry, end_date: '2026-02-28' }} canEdit />)
    fireEvent.click(save)
    await waitFor(() => expect(actions.updateIdof).toHaveBeenCalled())
    expect((actions.updateIdof.mock.calls[0][3] as FormData).get('loaded_line')).toBe('12|2026-01-01|')
  })

  it('an auto-filled end date is posted blank (the save keeps it), and the save says it is the View window', async () => {
    render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={{ ...entry, synthetic_end_date: true, end_date: '2026-02-28' }} canEdit />)
    openView()
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
    await waitFor(() => expect(actions.updateIdof).toHaveBeenCalled())
    const posted = actions.updateIdof.mock.calls[0][3] as FormData
    expect(posted.get('end_date')).toBe('')
    expect(posted.get('quick_edit')).toBe('1')
  })

  it('"Hours changed on a date" sends the line as it was when the window opened, not as a refresh has since made it', async () => {
    actions.changeIdofHoursFromDate.mockResolvedValue({ error: 'Reload the page and try again.' })
    const { rerender } = render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={entry} canEdit />)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /actions$/ }))
    await user.click(screen.getByRole('menuitem', { name: 'Hours changed on a date' }))
    fireEvent.change(await screen.findByLabelText('New hours start on'), { target: { value: '2999-03-01' } })
    fireEvent.change(screen.getByLabelText('Hours from that date'), { target: { value: '10' } })
    rerender(<IdofRowActions detachmentId="site" detachmentName="Site" entry={{ ...entry, hours_per_day: 8 }} canEdit />)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(actions.changeIdofHoursFromDate).toHaveBeenCalled())
    expect(actions.changeIdofHoursFromDate.mock.calls[0][0]).toMatchObject({ line: { hours: 12 }, hoursBefore: 12 })
  })

  it('a refused save keeps the View window open; a save closes it, tags the address and keeps the tab', async () => {
    window.history.pushState({}, '', `${PATHNAME}?tab=manhours`)
    nav.searchParams = new URLSearchParams('tab=manhours')
    actions.updateIdof
      .mockResolvedValueOnce({ error: 'Reload the page and try again.' })
      .mockResolvedValueOnce({ saved: { storeClosedOn: '2026-02-28' } })
    render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={entry} canEdit />)
    openView()
    const remarks = () => document.querySelector<HTMLTextAreaElement>('textarea[name="remarks"]')!
    await screen.findByRole('button', { name: 'Save' })
    fireEvent.change(remarks(), { target: { value: 'Typed before the refusal' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByText('Reload the page and try again.')
    expect(window.location.search).toBe('?tab=manhours')
    // React resets a <form action={fn}> after the action: the next save would post the stored values for what was typed.
    expect(remarks().value).toBe('Typed before the refusal')
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect((actions.updateIdof.mock.calls[1][3] as FormData).get('remarks')).toBe('Typed before the refusal')
    expect(Object.fromEntries(new URLSearchParams(window.location.search)))
      .toEqual({ tab: 'manhours', idofSaved: 'site', idofStoreClosed: '2026-02-28' })
    // The last result is still "saved": it must not close the window when it is opened again.
    openView()
    expect(await screen.findByRole('dialog')).toBeTruthy()
  })

  // The last temporary line with no stored answer: without the question in the window every save is refused.
  it('asks "close this store automatically?" after a save that needs it, and posts the answer with what was typed', async () => {
    const QUESTION = { name: /Close this store automatically/ }
    actions.updateIdof
      .mockResolvedValueOnce({ error: 'Answer the question first.', field: 'auto_close_when_ended', ask: true })
      .mockResolvedValueOnce({ saved: {} })
    render(<IdofRowActions detachmentId="site" detachmentName="Site" entry={entry} canEdit />)
    openView()
    await screen.findByRole('button', { name: 'Save' })
    expect(screen.queryByRole('group', QUESTION)).toBeNull()
    const remarks = document.querySelector<HTMLTextAreaElement>('textarea[name="remarks"]')!
    fireEvent.change(remarks, { target: { value: 'Typed before the question' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByRole('group', QUESTION)).toBeTruthy()
    expect(remarks.value).toBe('Typed before the question')
    fireEvent.click(screen.getByRole('radio', { name: 'No, keep the store open' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
    await waitFor(() => expect(actions.updateIdof).toHaveBeenCalledTimes(2))
    const posted = actions.updateIdof.mock.calls[1][3] as FormData
    expect(posted.get('auto_close_when_ended')).toBe('no')
    expect(posted.get('remarks')).toBe('Typed before the question')
  })

  // The windows are portals, but React change events still bubble from them to a <form> around the row.
  it('typing in a window does not reach the surrounding form (which would mark the store as unsaved)', async () => {
    const changed = vi.fn()
    render(<form onChange={changed}><IdofRowActions detachmentId="site" detachmentName="Site" entry={entry} canEdit /></form>)
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /actions$/ }))
    await user.click(screen.getByRole('menuitem', { name: 'Hours changed on a date' }))
    fireEvent.change(await screen.findByLabelText('Hours from that date'), { target: { value: '10' } })
    expect(screen.getByLabelText('Hours from that date')).toHaveValue(10)
    expect(changed).not.toHaveBeenCalled()
  })

  // The store form saves the store on submit and calls preventDefault, which also stops the window's own save.
  const renderInStoreForm = () => {
    const storeSave = vi.fn((e: React.FormEvent) => e.preventDefault())
    render(<form onSubmit={storeSave}><IdofRowActions detachmentId="site" detachmentName="Site" entry={entry} canEdit /></form>)
    return storeSave
  }

  it('Save in the View window saves the line, not the store', async () => {
    const storeSave = renderInStoreForm()
    openView()
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }))
    await waitFor(() => expect(actions.updateIdof).toHaveBeenCalledTimes(1))
    expect(storeSave).not.toHaveBeenCalled()
  })

  it('Flag in the Flag window flags the line, not the store', async () => {
    const storeSave = renderInStoreForm()
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: /actions$/ }))
    await user.click(screen.getByRole('menuitem', { name: 'Flag (Missing Data)' }))
    await user.type(await screen.findByRole('textbox'), 'No IDOF number')
    await user.click(screen.getByRole('button', { name: 'Flag' }))
    await waitFor(() => expect(actions.flagIdof).toHaveBeenCalledTimes(1))
    expect(storeSave).not.toHaveBeenCalled()
  })
})
