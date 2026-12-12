import { describe, expect, it, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

// R2-B1 / R2-F1: the list mounts its dialog only while dialogIds is set, so Done / Cancel / Escape unmounts it. A recovery refresh run on the
// DIALOG's useSafeRefresh would be dropped on that unmount (pending probe cancelled, armed online retry removed). These tests use the REAL
// safe-refresh module (only fetch and the router are faked) and close the dialog before the refresh can land.
const { bulk, coverage, undo, refresh, fetchMock } = vi.hoisted(() => ({
  bulk: vi.fn(), coverage: vi.fn(), undo: vi.fn(), refresh: vi.fn(), fetchMock: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('../actions', () => ({ bulkReassignClosedStoreGuards: bulk, getReassignTargetCoverage: coverage, undoBulkReassignClosedStore: undo, undoBulkReassignClosedStoreWithoutStore: vi.fn() }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange: (d: { id: string; name: string } | null) => void }) => (
    <button type="button" onClick={() => onChange({ id: 'det-1', name: 'Site A' })}>pick-detachment</button>
  ),
}))
vi.mock('@/components/dashboard/anomalies/AnomalyListPage', () => ({
  AnomalyListPage: ({ items, renderRowAction }: { items: Array<{ id: string }>; renderRowAction?: (i: { id: string }) => React.ReactNode }) => (
    <div>{items.map((i) => <div key={i.id}>{renderRowAction?.(i)}</div>)}</div>
  ),
}))

import ClosedStoreReassignList from '../ClosedStoreReassignList'

const MSG = 'Reassign failed — check your connection and try again. Some guards may already be reassigned.'

// One probe the test settles by hand: `settle(true)` = the server answered.
let settleProbe: (reachable: boolean) => void = () => {}
const deferProbe = () => fetchMock.mockImplementationOnce(() => new Promise((resolve, reject) => {
  settleProbe = (reachable) => (reachable ? resolve({ ok: true }) : reject(new Error('offline')))
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  coverage.mockResolvedValue({ authorized: 3, onDuty: 1, pooledWith: null })
})

async function openAndApply() {
  render(
    <ClosedStoreReassignList
      title="t" items={[{ id: 'g1', name: 'Guard One', href: '/x', severity: 'warning' as never }]}
      filename="f" page={1} perPage={25} groups={[]} canReassign
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Reassign' }))
  fireEvent.click(screen.getByText('pick-detachment'))
  await clickApply()
}
async function clickApply() {
  const btn = await screen.findByRole('button', { name: /Reassign to Site A/ })
  await waitFor(() => expect(btn).toBeEnabled())
  fireEvent.click(btn)
}
async function cancelDialog() {
  const cancel = await screen.findByRole('button', { name: 'Cancel' })
  await waitFor(() => expect(cancel).toBeEnabled())
  fireEvent.click(cancel)
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull())
}

describe('ClosedStoreReassignList — recovery refreshes survive the dialog closing', () => {
  it('rejected apply, dialog closed before the probe answers: the parent still refreshes once', async () => {
    bulk.mockRejectedValue(new Error('boom'))
    deferProbe()
    await openAndApply()
    expect(await screen.findByText(MSG)).toBeTruthy()
    await cancelDialog()
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { settleProbe(true) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejected apply, probe fails, dialog cancelled, connection comes back: the parent repaints once on the online event', async () => {
    bulk.mockRejectedValue(new Error('boom'))
    deferProbe()
    await openAndApply()
    expect(await screen.findByText(MSG)).toBeTruthy()
    await act(async () => { settleProbe(false) })
    await cancelDialog()
    expect(refresh).not.toHaveBeenCalled()
    fetchMock.mockResolvedValue({ ok: true })
    await act(async () => { window.dispatchEvent(new Event('online')) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('owed refresh after a returned error, dialog closed before the probe answers: the parent still refreshes once', async () => {
    bulk.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ ok: false, error: 'Pick an active detachment' })
    deferProbe(); await openAndApply()
    expect(await screen.findByText(MSG)).toBeTruthy()
    await act(async () => { settleProbe(false) }) // toast + online retry armed on the parent's instance
    deferProbe(); await clickApply() // the retry comes back as an error: that earlier apply may have committed, so a refresh is owed
    expect(await screen.findByText('Pick an active detachment')).toBeTruthy()
    await cancelDialog()
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { settleProbe(true) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})
