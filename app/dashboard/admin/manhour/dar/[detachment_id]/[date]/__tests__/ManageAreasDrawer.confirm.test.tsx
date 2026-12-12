import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { analyzeFile } from '@/__tests__/helpers/action-calls'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const { deleteArea, deactivatePost, moveArea, refresh, breadcrumb } = vi.hoisted(() => ({ deleteArea: vi.fn(), deactivatePost: vi.fn(), moveArea: vi.fn(), refresh: vi.fn(), breadcrumb: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('@/app/dashboard/admin/master-lists/stores/duty-actions', () => ({ saveDutyShift: vi.fn() }))
vi.mock('@/lib/detachment-areas/actions', () => ({
  createArea: vi.fn(), renameArea: vi.fn(), recolorArea: vi.fn(), moveArea: (...a: unknown[]) => moveArea(...a), setAreaLead: vi.fn(),
  deleteArea: (...a: unknown[]) => deleteArea(...a),
}))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/posts/actions', () => ({
  createDetachmentPost: vi.fn(), updateDetachmentPost: vi.fn(), moveDetachmentPost: vi.fn(),
  deactivateDetachmentPost: (...a: unknown[]) => deactivatePost(...a),
}))

import { ManageAreasDrawer, type AreaRow, type ManagePost } from '../ManageAreasDrawer'

const area = (id: string, name: string, sort_order: number): AreaRow => ({ id, name, sort_order, color: null, updated_at: `${id}-u` })
const post = (id: string, code: string, name: string, display_order: number, updated_at = `${id}-u`): ManagePost => ({
  id, post_code: code, post_name: name, display_order, shift_filter: 'BOTH', command_role: null, post_type: 'permanent',
  area_id: null, ds_start: null, ds_end: null, ns_start: null, ns_end: null, updated_at,
})
const AREAS = [area('a1', 'Lobby', 1), area('a2', 'Parking', 2)]
const POSTS = [post('p1', 'P1', 'Main Gate', 1), post('p2', 'P2', 'Back Gate', 2)]

const onClose = vi.fn()
const drawer = (posts = POSTS) => (
  <ManageAreasDrawer
    open
    onClose={onClose}
    detachmentId="det-1"
    detachmentName="Store A"
    detachmentWindows={{ duty_ds_start: '08:00', duty_ds_end: '20:00', duty_ns_start: '20:00', duty_ns_end: '08:00' }}
    areas={AREAS}
    posts={posts}
    assignments={[]}
    canEdit
    canEditClients
    canEditMasterLists
  />
)
const addAreaInput = () => screen.getByPlaceholderText('+ Add area (e.g. Tower 1)', { exact: false }) as HTMLInputElement

const openDeleteArea = (name = 'Parking') => {
  const view = render(drawer())
  fireEvent.click(screen.getByRole('button', { name: `Delete ${name}` }))
  return view
}
const postTrigger = (code: string) => () =>
  within(screen.getByText(code, { exact: true, selector: 'td' }).closest('tr')!).getByRole('button', { name: 'Deactivate', hidden: true })
const openDeactivatePost = (code = 'P2') => {
  const view = render(drawer())
  fireEvent.click(postTrigger(code)())
  return view
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  deleteArea.mockResolvedValue({ ok: true })
  deactivatePost.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe.each([
  {
    name: 'delete area', open: () => openDeleteArea(), action: deleteArea, args: ['a2'],
    title: 'Delete area "Parking"?', description: 'Its posts become ungrouped.',
    confirmLabel: 'Delete', pendingLabel: 'Deleting…', success: 'Area deleted',
    rejectedText: 'Delete failed — check your connection and try again. It may already be deleted.', crumb: 'dar-areas:delete-area',
    retryTrigger: () => screen.getByRole('button', { name: 'Delete Parking', hidden: true }),
  },
  {
    name: 'deactivate post', open: () => openDeactivatePost(), action: deactivatePost, args: ['p2', 'p2-u'],
    title: 'Deactivate post "P2 — Back Gate"?', description: 'It is removed from the DAR roster; DARs already filed keep it.',
    confirmLabel: 'Deactivate', pendingLabel: 'Deactivating…', success: 'Post deactivated',
    rejectedText: 'Deactivate failed — check your connection and try again. It may already be deactivated.', crumb: 'dar-areas:deactivate-post',
    retryTrigger: postTrigger('P2'),
  },
])('ManageAreasDrawer $name confirmation', (c) => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    c.open()
    const d = await dialog()
    expect(d).toHaveTextContent(c.title)
    expect(d).toHaveTextContent(c.description)
    expect(await dialogBtn(c.confirmLabel)).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(c.action).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing, keeps the drawer open and a typed drawer input intact', async () => {
    render(drawer())
    fireEvent.change(addAreaInput(), { target: { value: 'Tower 9' } })
    if (c.name === 'delete area') fireEvent.click(screen.getByRole('button', { name: 'Delete Parking' }))
    else fireEvent.click(postTrigger('P2')())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(c.action).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByText('Manage posts, areas & hours')).toBeInTheDocument()
    expect(addAreaInput().value).toBe('Tower 9')
  })

  it('Confirm acts on the clicked row once, toasts, does NOT refresh (the action revalidates) and does not close the drawer', async () => {
    c.open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(c.success))
    expect(c.action).toHaveBeenCalledTimes(1)
    expect(c.action).toHaveBeenCalledWith(...c.args)
    expect(refresh).not.toHaveBeenCalled() // the action's revalidatePath already re-rendered this route (pinned below)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(onClose).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    c.action.mockReturnValue(slow.promise)
    c.open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    const pending = await dialogBtn(c.pendingLabel)
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(c.action).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    await act(async () => { slow.resolve({ ok: true }) })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(c.success))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { error } toasts it, keeps it inline in the drawer, closes, and a retry works', async () => {
    c.action.mockResolvedValueOnce({ error: 'Another admin edited this.' })
    c.open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Another admin edited this.'))
    expect(screen.getByText('Another admin edited this.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
    await clickWhenEnabled(c.retryTrigger)
    await clickWhenEnabled(confirmBtn(c.confirmLabel))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(c.success))
    expect(c.action).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('Another admin edited this.')).toBeNull()
  })

  it('a RETURNED uncertain error (the write may have landed, response lost): server text inline AND toast, ONE refresh, no breadcrumb, retry works', async () => {
    c.action.mockResolvedValueOnce({ error: c.rejectedText, uncertain: true })
    c.open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(c.rejectedText))
    expect(screen.getByText(c.rejectedText)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).toHaveBeenCalledTimes(1)   // the action returned before its revalidatePath: this is the only repaint
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(c.retryTrigger)
    await clickWhenEnabled(confirmBtn(c.confirmLabel))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(c.success))
    expect(c.action).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(1)   // the retry's success is repainted by the action's revalidate, not the client
    expect(screen.queryByText(c.rejectedText)).toBeNull()
  })

  it.each([
    ['an Error with a message', new Error('Failed to find Server Action')],
    ['a non-Error rejection', 'boom'],
    ['an Error with no message', new Error('')],
  ])('a rejected call (%s): fixed text inline AND toast, raw text absent, breadcrumb, ONE refresh, dialog closed, retry works', async (_n, rejection) => {
    c.action.mockRejectedValueOnce(rejection)
    c.open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(c.rejectedText))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(c.action).toHaveBeenCalledWith(...c.args)
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(screen.getByText(c.rejectedText)).toBeInTheDocument()
    const raw = typeof rejection === 'string' ? rejection : rejection.message
    if (raw) {
      expect(toast.error).not.toHaveBeenCalledWith(raw)
      expect(screen.queryByText(raw)).toBeNull()
    }
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', c.crumb)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(c.retryTrigger)
    await clickWhenEnabled(confirmBtn(c.confirmLabel))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(c.success))
    expect(c.action).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(1) // the rejection's repaint only; the retry's success is the action's revalidate
    expect(screen.queryByText(c.rejectedText)).toBeNull()
  })

  it('a rejected call with the server unreachable: fixed text stays, connection toast shown, NO refresh, dialog closes', async () => {
    ping.setReachable(false)
    c.action.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    c.open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(c.rejectedText))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(c.rejectedText)).toBeInTheDocument()
  })

  it('a returned error (not uncertain) after a rejected call (refresh owed) refreshes once the server answers', async () => {
    ping.setReachable(false)
    c.action.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    c.open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    c.action.mockResolvedValueOnce({ error: 'Another admin edited this.' })
    await clickWhenEnabled(c.retryTrigger)
    await clickWhenEnabled(confirmBtn(c.confirmLabel))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Another admin edited this.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a NEXT_REDIRECT rejection shows no toast and closes the dialog', async () => {
    c.action.mockRejectedValueOnce(nextRedirect())
    c.open()
    fireEvent.click(await dialogBtn(c.confirmLabel))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(c.action).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('Escape in the real confirm closes only the confirm: drawer stays open, typed input survives, nothing runs', async () => {
    render(drawer())
    fireEvent.change(addAreaInput(), { target: { value: 'Tower 9' } })
    if (c.name === 'delete area') fireEvent.click(screen.getByRole('button', { name: 'Delete Parking' }))
    else fireEvent.click(postTrigger('P2')())
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(onClose).not.toHaveBeenCalled()
    expect(c.action).not.toHaveBeenCalled()
    expect(screen.getByText('Manage posts, areas & hours')).toBeInTheDocument()
    expect(addAreaInput().value).toBe('Tower 9')
  })

  it('clicks inside the confirm never reach the drawer backdrop', async () => {
    c.open()
    const d = await dialog()
    fireEvent.click(within(d).getByText(c.title))
    fireEvent.click(d)
    fireEvent.click(document.querySelector('[data-slot="alert-dialog-overlay"]')!)
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('ManageAreasDrawer Escape listener', () => {
  it('still closes the drawer when no dialog is open', () => {
    render(drawer())
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('yields to an Escape another listener already handled (defaultPrevented), with no dialog in the DOM', async () => {
    render(drawer())
    // Radix closes its dialog in a document CAPTURE listener and preventDefault()s; React flushes the
    // close before any window bubble listener runs, so the DOM query alone cannot see it.
    const prevent = (e: KeyboardEvent) => { if (e.key === 'Escape') e.preventDefault() }
    document.addEventListener('keydown', prevent, true)
    try {
      expect(document.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull()
      await act(async () => { fireEvent.keyDown(document.body, { key: 'Escape' }) })
    } finally {
      document.removeEventListener('keydown', prevent, true)
    }
    expect(onClose).not.toHaveBeenCalled()
  })
})

describe('ManageAreasDrawer deactivate post — row targeting', () => {
  it('uses the updated_at captured when the button was clicked, even if the props change while the confirm is open', async () => {
    const view = openDeactivatePost('P2')
    expect(await dialog()).toHaveTextContent('Deactivate post "P2 — Back Gate"?')
    // the pool is refreshed behind the modal: P2 now has a newer updated_at and a new name
    view.rerender(drawer([post('p1', 'P1', 'Main Gate', 1), post('p2', 'P2', 'Renamed', 2, 'p2-NEWER')]))
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Deactivate post "P2 — Back Gate"?')
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Post deactivated'))
    expect(deactivatePost).toHaveBeenCalledTimes(1)
    expect(deactivatePost).toHaveBeenCalledWith('p2', 'p2-u')
  })

  it('deactivating the first post acts on that post only', async () => {
    openDeactivatePost('P1')
    fireEvent.click(await dialogBtn('Deactivate'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Post deactivated'))
    expect(deactivatePost).toHaveBeenCalledWith('p1', 'p1-u')
  })
})

// R8 — one success repaint owner. deleteArea / deactivateDetachmentPost revalidatePath, and revalidatePath on ANY path
// makes the action response carry a flight render of the current route, so the drawer must not also router.refresh()
// on success. If a later PR drops the revalidate, THIS goes red and the drawer's success refresh must come back.
describe('ManageAreasDrawer — who repaints on success', () => {
  it.each([
    ['lib/detachment-areas/actions.ts', 'deleteArea'],
    ['app/dashboard/admin/clients/detachments/[id]/posts/actions.ts', 'deactivateDetachmentPost'],
  ])('%s: %s reaches revalidatePath (so the drawer\'s success branch must NOT refresh)', (file, action) => {
    expect(
      analyzeFile(file).reaches(action, 'revalidatePath'),
      `${action} no longer revalidates: restore router.refresh() in the drawer's success branch, then flip this pin`,
    ).toBe(true)
  })
})

describe('ManageAreasDrawer row actions (run): a rejected call', () => {
  it('shows the fixed text, never the raw one, and with the server unreachable does not refresh', async () => {
    ping.setReachable(false)
    moveArea.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(drawer())
    fireEvent.click(screen.getByRole('button', { name: 'Move Parking up' }))
    expect(await screen.findByText('Save failed — check your connection and try again. It may already be saved.')).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.anything()))
    expect(screen.queryByText('Failed to find Server Action')).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'dar-areas:run')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a returned error after it (refresh owed) refreshes once the server answers', async () => {
    ping.setReachable(false)
    moveArea.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(drawer())
    fireEvent.click(screen.getByRole('button', { name: 'Move Parking up' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.anything()))
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    moveArea.mockResolvedValueOnce({ error: 'Another admin edited this.' })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move Parking up' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Move Parking up' }))
    expect(await screen.findByText('Another admin edited this.')).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})
