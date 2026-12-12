import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

// The drawer's shift-hours Save calls saveDutyShift then router.refresh()es. The
// action would otherwise revalidatePath too (two full renders per click), so the
// drawer passes { revalidate: false } and its refresh is the ONE repaint. saveDutyShift
// is a single write, but a rejection can follow a committed write (response lost), so the
// error path repaints too — exactly one refresh per click on every path.
const { saveDutyShift, refresh, push, breadcrumb } = vi.hoisted(() => ({ saveDutyShift: vi.fn(), refresh: vi.fn(), push: vi.fn(), breadcrumb: vi.fn() }))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('@/app/dashboard/admin/master-lists/stores/duty-actions', () => ({ saveDutyShift }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('@/lib/detachment-areas/actions', () => ({
  createArea: vi.fn(), renameArea: vi.fn(), recolorArea: vi.fn(), moveArea: vi.fn(), deleteArea: vi.fn(), setAreaLead: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/posts/actions', () => ({
  createDetachmentPost: vi.fn(), updateDetachmentPost: vi.fn(), deactivateDetachmentPost: vi.fn(), moveDetachmentPost: vi.fn(),
}))

import { ManageAreasDrawer } from '../ManageAreasDrawer'

function renderDrawer() {
  return render(
    <ManageAreasDrawer
      open
      onClose={vi.fn()}
      detachmentId="det-1"
      detachmentName="Store A"
      detachmentWindows={{ duty_ds_start: '08:00', duty_ds_end: '20:00', duty_ns_start: '20:00', duty_ns_end: '08:00' }}
      areas={[]}
      posts={[]}
      assignments={[]}
      canEditMasterLists
    />,
  )
}
// Two Save buttons share the label: DS first, NS second.
const saveButtons = () => screen.getAllByRole('button', { name: 'Save' })
// Wait for the transition to finish (buttons re-enabled) so a later click can't flake.
const settled = () => waitFor(() => expect((saveButtons()[0] as HTMLButtonElement).disabled).toBe(false))

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('ManageAreasDrawer — shift hours save', () => {
  it('DS save: passes { revalidate: false } and refreshes x1', async () => {
    saveDutyShift.mockResolvedValue(undefined)
    renderDrawer()
    fireEvent.click(saveButtons()[0])
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settled()
    expect(saveDutyShift).toHaveBeenCalledTimes(1)
    expect(saveDutyShift).toHaveBeenCalledWith('det-1', 'ds', '08:00', '20:00', { revalidate: false })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('NS save: passes { revalidate: false } and refreshes x1', async () => {
    saveDutyShift.mockResolvedValue(undefined)
    renderDrawer()
    fireEvent.click(saveButtons()[1])
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settled()
    expect(saveDutyShift).toHaveBeenCalledWith('det-1', 'ns', '20:00', '08:00', { revalidate: false })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // saveDutyShift is Promise<void> and THROWS on every failure (gate denials included), and
  // production redacts a thrown server-action message — so every failure shows the fixed text,
  // never the raw message.
  it('rejection (response may follow a committed write) → fixed message (never the raw one), breadcrumb, refresh x1', async () => {
    saveDutyShift.mockRejectedValue(new Error('Forbidden: this detachment is not in your scope.'))
    renderDrawer()
    fireEvent.click(saveButtons()[0])
    await waitFor(() => expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy())
    await settled()
    expect(screen.queryByText(/Forbidden: this detachment/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'dar-areas:save-shift')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejection with the server unreachable → fixed text stays, connection toast shown, NO refresh, drawer unlocks', async () => {
    ping.setReachable(false)
    saveDutyShift.mockRejectedValue(new Error('Forbidden'))
    renderDrawer()
    fireEvent.click(saveButtons()[0])
    await waitFor(() => expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.anything()))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Save failed — check your connection and try again.')).toBeTruthy()
  })
})
