import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

// R2-B1 / R2-F1: the list mounts its dialog only while dialogIds is set, so Done / Cancel / Escape unmounts it. A recovery refresh run on the
// DIALOG's useSafeRefresh would be dropped on that unmount (pending probe cancelled, armed online retry removed). These tests use the REAL
// safe-refresh module (only fetch and the router are faked) and close the dialog before the refresh can land.
const { bulk, undo, refresh, fetchMock } = vi.hoisted(() => ({
  bulk: vi.fn(), undo: vi.fn(), refresh: vi.fn(), fetchMock: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({ reassignMisfiledGuards: bulk, undoReassignMisfiled: undo, undoReassignMisfiledWithoutStore: vi.fn() }))
vi.mock('@/lib/use-table-view', () => ({ useTableView: () => ['table', vi.fn()] }))
vi.mock('@/lib/use-card-columns', () => ({ useCardColumns: () => [1, vi.fn()], CARD_GRID_CLASS: { 1: '', 2: '', 3: '' } }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('@/components/admin/CardColumnsControl', () => ({ default: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))

import MisfiledReassignList from '../MisfiledReassignList'
import { BULK_APPLY_FAILED_MESSAGE } from '@/lib/employees/bulk-movements'

const MSG = 'Reassign failed — check your connection and try again. Some guards may already be reassigned.'

// One probe the test settles by hand: `settleProbe(true)` = the server answered.
let settleProbe: (reachable: boolean) => void = () => {}
const deferProbe = () => fetchMock.mockImplementationOnce(() => new Promise((resolve, reject) => {
  settleProbe = (reachable) => (reachable ? resolve({ ok: true }) : reject(new Error('offline')))
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
})

async function openAndApply() {
  render(
    <MisfiledReassignList
      title="t" filename="f" canReassign
      rows={[{
        id: 'g1', name: 'Guard One', guardCode: 'G-1', homeName: 'Home', actualName: 'Actual', recentSoundoffs: 3,
        lastFiled: '2026-09-30', clientRelation: 'same', homeClient: 'C', actualClient: 'C', moveType: 'Same client', href: '/x',
      }]}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Reassign →' }))
  await clickApply()
}
async function clickApply() {
  const btn = await screen.findByRole('button', { name: 'Reassign 1' })
  await waitFor(() => expect(btn).toBeEnabled())
  fireEvent.click(btn)
}
async function closeDialog(name: 'Cancel' | 'Done') {
  const b = await screen.findByRole('button', { name })
  await waitFor(() => expect(b).toBeEnabled())
  fireEvent.click(b)
  await waitFor(() => expect(screen.queryByRole('button', { name })).toBeNull())
}

describe('MisfiledReassignList — recovery refreshes survive the dialog closing', () => {
  it('a failed RPC group (partial success), Done clicked before the probe answers: the list still refreshes once', async () => {
    bulk.mockResolvedValue({ ok: true, applied: 1, skipped: [{ id: 'g2', reason: BULK_APPLY_FAILED_MESSAGE }] })
    deferProbe()
    await openAndApply()
    await closeDialog('Done')
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { settleProbe(true) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejected apply, dialog closed before the probe answers: the list still refreshes once', async () => {
    bulk.mockRejectedValue(new Error('boom'))
    deferProbe()
    await openAndApply()
    expect(await screen.findByText(MSG)).toBeTruthy()
    await closeDialog('Cancel')
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { settleProbe(true) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejected apply, probe fails, dialog cancelled, connection comes back: the list repaints once on the online event', async () => {
    bulk.mockRejectedValue(new Error('boom'))
    deferProbe()
    await openAndApply()
    expect(await screen.findByText(MSG)).toBeTruthy()
    await act(async () => { settleProbe(false) })
    await closeDialog('Cancel')
    expect(refresh).not.toHaveBeenCalled()
    fetchMock.mockResolvedValue({ ok: true })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('owed refresh after a returned error, dialog closed before the probe answers: the list still refreshes once', async () => {
    bulk.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ ok: false, error: 'Too many guards in one batch' })
    deferProbe(); await openAndApply()
    expect(await screen.findByText(MSG)).toBeTruthy()
    await act(async () => { settleProbe(false) }) // toast + online retry armed on the list's instance
    deferProbe(); await clickApply() // the retry comes back as an error: that earlier apply may have committed, so a refresh is owed
    expect(await screen.findByText('Too many guards in one batch')).toBeTruthy()
    await closeDialog('Cancel')
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { settleProbe(true) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})
