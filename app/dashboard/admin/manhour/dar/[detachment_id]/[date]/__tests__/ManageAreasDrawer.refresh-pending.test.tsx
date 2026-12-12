import { Suspense, use, useState } from 'react'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

// A successful area rename repaints through the safe refresh, which probes /api/public/ping first. The drawer's `pending`
// is the only input lock and the area's updated_at is the concurrency token: until the refreshed props land the token is
// stale, so a second save in the window would conflict. The controls must therefore stay disabled until the probe and
// the refresh have settled. The "slow server" is a plain state update made by the router refresh mock that suspends a sibling row
// until the test releases it (as in TapToRefreshBanner.pending.test.tsx): it holds the drawer's pending state only when the
// refresh runs inside the drawer's own transition (the `startTransition` option of safeRefresh).
const { renameArea, refresh } = vi.hoisted(() => ({ renameArea: vi.fn(), refresh: vi.fn() }))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/app/dashboard/admin/master-lists/stores/duty-actions', () => ({ saveDutyShift: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/detachment-areas/actions', () => ({
  createArea: vi.fn(), renameArea, recolorArea: vi.fn(), moveArea: vi.fn(), deleteArea: vi.fn(), setAreaLead: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/posts/actions', () => ({
  createDetachmentPost: vi.fn(), updateDetachmentPost: vi.fn(), deactivateDetachmentPost: vi.fn(), moveDetachmentPost: vi.fn(),
}))

import { ManageAreasDrawer } from '../ManageAreasDrawer'

let holdServerRefresh: () => () => void

function Rows() {
  const [gate, setGate] = useState<Promise<void> | null>(null)
  holdServerRefresh = () => {
    let release!: () => void
    setGate(new Promise<void>((resolve) => { release = resolve }))
    return release
  }
  if (gate) use(gate)
  return <p>rows</p>
}

beforeEach(() => { vi.clearAllMocks() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('ManageAreasDrawer — success path holds pending until the safe refresh settles', () => {
  it('Save stays disabled while the ping is in flight; a second save cannot fire with the old token', async () => {
    let answerPing: () => void = () => {}
    const pingFetch = vi.fn(() => new Promise<Response>((resolve) => {
      answerPing = () => resolve({ ok: true, status: 204 } as Response)
    }))
    vi.stubGlobal('fetch', pingFetch)
    renameArea.mockResolvedValue({ ok: true })
    let releaseRefresh: () => void = () => {}
    refresh.mockImplementationOnce(() => { releaseRefresh = holdServerRefresh() })
    render(
      <>
      <Suspense fallback={<p>loading</p>}><Rows /></Suspense>
      <ManageAreasDrawer
        open
        onClose={vi.fn()}
        detachmentId="det-1"
        detachmentName="Store A"
        detachmentWindows={{ duty_ds_start: '08:00', duty_ds_end: '20:00', duty_ns_start: '20:00', duty_ns_end: '08:00' }}
        areas={[{ id: 'area-1', name: 'Front', sort_order: 1, color: null, updated_at: '2026-10-01T00:00:00Z' }]}
        posts={[]}
        assignments={[]}
        canEdit
        canEditMasterLists
      />
      </>,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Edit Front' }))
    // The rename editor's own Save (the shift-hours Saves come first in the DOM): the button next to the name input.
    const renameSave = () => screen.getByDisplayValue('Front').parentElement!.querySelector('button') as HTMLButtonElement
    fireEvent.click(renameSave())
    await waitFor(() => expect(renameArea).toHaveBeenCalledTimes(1))
    expect(renameArea).toHaveBeenCalledWith('area-1', 'Front', '2026-10-01T00:00:00Z')
    // The action has returned ok; the probe has not answered, so nothing is refreshed and the token is still the old one.
    await waitFor(() => expect(pingFetch).toHaveBeenCalledTimes(1))
    expect(refresh).not.toHaveBeenCalled()
    expect(renameSave()).toBeDisabled()
    fireEvent.click(renameSave())
    expect(renameArea).toHaveBeenCalledTimes(1)
    // The probe answers and the refresh starts but its rows have not landed: the lock must still hold.
    answerPing()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await act(async () => { await Promise.resolve() })
    expect(renameSave()).toBeDisabled()
    fireEvent.click(renameSave())
    expect(renameArea).toHaveBeenCalledTimes(1)
    // The refreshed rows land: the lock lifts.
    await act(async () => { releaseRefresh() })
    await waitFor(() => expect(renameSave()).toBeEnabled())
  })
})
