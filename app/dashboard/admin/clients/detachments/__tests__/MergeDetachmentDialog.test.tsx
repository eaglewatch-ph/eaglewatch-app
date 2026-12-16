import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const deleteDetachment = vi.fn()
vi.mock('../actions', () => ({ deleteDetachment: (...a: unknown[]) => deleteDetachment(...a), updateDetachmentStatus: vi.fn() }))
const previewDetachmentMerge = vi.fn()
const mergeDetachment = vi.fn()
vi.mock('../merge-actions', () => ({
  previewDetachmentMerge: (...a: unknown[]) => previewDetachmentMerge(...a),
  mergeDetachment: (...a: unknown[]) => mergeDetachment(...a),
}))
vi.mock('../bulk-actions', () => ({ undoDetachmentStatusChange: vi.fn() }))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))
const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../DetachmentCommandDrawer', () => ({ default: () => null }))
// The real picker searches through a server action; this stand-in just picks one store.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange?: (d: { id: string } | null) => void }) => (
    <button type="button" onClick={() => onChange?.({ id: 'det-kept' })}>pick kept store</button>
  ),
}))

import DetachmentRowActions from '../DetachmentRowActions'

const A = {
  id: 'det-a', name: 'Alpha Mall', detachment_id: null, status: 'operational', contact_number: null, email: null, address_1: null,
  address_2: null, city: 'Makati', area: null, uniform_type: null, duty_ds_start: null, start_date: null, end_date: null,
}
const row = (canMerge: boolean) => (
  <DetachmentRowActions detachment={A} clientName="Client" dcName={null} dcContact={null} rosterClusterIds={[A.id]} canEdit canRoster canMerge={canMerge} />
)

async function openMenu() {
  await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'))
  await userEvent.setup().click(screen.getByRole('button', { name: 'Alpha Mall actions', hidden: true }))
}

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
beforeEach(() => {
  stubPing()
  for (const m of [deleteDetachment, previewDetachmentMerge, mergeDetachment, toast.success, toast.error]) m.mockReset()
  previewDetachmentMerge.mockResolvedValue({ ok: true, data: { name: 'Alpha Mall', clientId: 'c1', blockers: [{ table: 'employees', count: 3 }] } })
  mergeDetachment.mockResolvedValue({ ok: true, data: { keptId: 'det-kept', keptName: 'Bravo Tower' } })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('Merge into another store', () => {
  // catches: a Clients-edit section admin seeing a merge entry the server would refuse (owner decision: Super Admin only)
  it('has no menu entry without the Super Admin prop', async () => {
    render(row(false))
    await openMenu()
    await screen.findByRole('menuitem', { name: /delete/i })
    expect(screen.queryByRole('menuitem', { name: /merge into another store/i })).toBeNull()
  })

  // catches: the Merge button working before the admin typed the old store's name or picked the store to keep (a mis-click merges records)
  it('keeps Merge disabled until a store is picked AND the old name is typed exactly, then merges and toasts', async () => {
    render(row(true))
    await openMenu()
    await userEvent.setup().click(await screen.findByRole('menuitem', { name: /merge into another store/i }))
    const dlg = await dialog()
    await waitFor(() => expect(dlg).toHaveTextContent('3 assigned guards'))
    const merge = await dialogBtn('Merge')
    expect(merge).toBeDisabled()
    fireEvent.click(await screen.findByRole('button', { name: 'pick kept store' }))
    expect(merge).toBeDisabled() // a store is picked, the name is not typed
    const box = screen.getByLabelText(/type the old store/i)
    fireEvent.change(box, { target: { value: 'Alpha' } })
    expect(merge).toBeDisabled()
    fireEvent.change(box, { target: { value: 'Alpha Mall' } })
    expect(merge).toBeEnabled()
    fireEvent.click(merge)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Merged “Alpha Mall” into “Bravo Tower”'))
    expect(mergeDetachment).toHaveBeenCalledWith({ srcId: 'det-a', dstId: 'det-kept', confirmName: 'Alpha Mall' })
  })

  async function openMergeDialog() {
    render(row(true))
    await openMenu()
    await userEvent.setup().click(await screen.findByRole('menuitem', { name: /merge into another store/i }))
    await dialog()
    await waitFor(() => expect(previewDetachmentMerge).toHaveBeenCalled())
    fireEvent.click(await screen.findByRole('button', { name: 'pick kept store' }))
    return dialogBtn('Merge')
  }

  // catches: a store whose saved name has a double space (or was renamed in another tab) leaving Merge disabled for the name the admin sees
  it('matches the typed name against the name the preview just read, with repeated spaces collapsed', async () => {
    previewDetachmentMerge.mockResolvedValue({ ok: true, data: { name: 'Alpha  Mall 2', clientId: 'c1', blockers: [] } })
    const merge = await openMergeDialog()
    const box = await screen.findByLabelText(/type the old store/i)
    fireEvent.change(box, { target: { value: 'Alpha Mall' } }) // the stale list name
    expect(merge).toBeDisabled()
    fireEvent.change(box, { target: { value: 'Alpha Mall 2' } })
    await waitFor(() => expect(merge).toBeEnabled())
    // one name everywhere: the title, the description and the prompt all use the name the preview read, not the stale list name
    expect(await dialog()).toHaveTextContent('Merge “Alpha Mall 2” into another store?')
    expect(await dialog()).not.toHaveTextContent('Alpha Mall”')
  })

  // catches: a lost reply after a committed merge leaving the dialog open on a store that is gone (an admin retry hits "no longer exists")
  it('closes, says it may be done and refreshes when the merge reply was lost', async () => {
    mergeDetachment.mockResolvedValue({ ok: false, error: 'Merge failed. It may already be done.', mayBeDone: true })
    const merge = await openMergeDialog()
    fireEvent.change(await screen.findByLabelText(/type the old store/i), { target: { value: 'Alpha Mall' } })
    await waitFor(() => expect(merge).toBeEnabled())
    fireEvent.click(merge)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Merge failed. It may already be done.'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // catches: a blocked Delete leaving a Super Admin with only "Terminate" for a duplicate, or offering merge to someone the server refuses
  it('offers the merge inside the delete-blocked toast for a Super Admin only', async () => {
    deleteDetachment.mockResolvedValue({ ok: false, error: 'has operational records', blockers: [{ table: 'employees', count: 3 }] })
    for (const canMerge of [false, true]) {
      toast.error.mockReset()
      const { unmount } = render(row(canMerge))
      await openMenu()
      await userEvent.setup().click(await screen.findByRole('menuitem', { name: /delete/i }))
      fireEvent.click(await dialogBtn('Delete'))
      await waitFor(() => expect(toast.error).toHaveBeenCalled())
      const opts = toast.error.mock.calls[0][1] as { cancel?: { label: string } }
      expect(opts.cancel?.label).toBe(canMerge ? 'Merge into another store instead' : undefined)
      unmount(); cleanup(); await waitFor(() => expect(document.body.style.pointerEvents).not.toBe('none'))
    }
  })
})
