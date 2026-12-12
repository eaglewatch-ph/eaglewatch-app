// @vitest-environment jsdom
// app/dashboard/admin/reports-trash/TrashClient.refresh.test.tsx
//
// Restore / purge: every kind's action revalidatePath()s the Trash route itself (reports-trash/actions.ts, `cfg.revalidate` includes TRASH), so on
// an ok result that re-render IS the repaint. A refresh on top of it renders the Trash page a second time per click (house rule h21: never pair a
// revalidation with a refresh). The failure this guards: the sweep to useSafeRefresh re-adding `refresh()` after an ok result.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const { refresh, restoreUirs, purgeUirs, breadcrumb } = vi.hoisted(() => ({ refresh: vi.fn(), restoreUirs: vi.fn(), purgeUirs: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  usePathname: () => '/dashboard/admin/reports-trash',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('./actions', () => ({
  restoreUirs, purgeUirs, restoreIncidents: vi.fn(), purgeIncidents: vi.fn(),
  restoreSoundoffs: vi.fn(), purgeSoundoffs: vi.fn(), restoreGuardSoundoffs: vi.fn(), purgeGuardSoundoffs: vi.fn(),
  restoreInspections: vi.fn(), purgeInspections: vi.fn(), restoreInspectionsPsSp: vi.fn(), purgeInspectionsPsSp: vi.fn(),
  restoreInspectionsDet: vi.fn(), purgeInspectionsDet: vi.fn(), restoreInspectionsPsDet: vi.fn(), purgeInspectionsPsDet: vi.fn(),
}))
vi.mock('./TrashFilters', () => ({ default: () => null }))

window.matchMedia ??= ((query: string) => ({
  matches: false, media: query, onchange: null,
  addListener: vi.fn(), removeListener: vi.fn(),
  addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
})) as unknown as typeof window.matchMedia

import TrashClient from './TrashClient'

const counts = { uir: 1, ci: 0, soundoff: 0, guard_soundoff: 0, inspection: 0, inspection_ps_sp: 0, inspection_det: 0, inspection_ps_det: 0 }
const rows = [{ id: 'u1', uir_ref: 'UIR-1', incident_type: 'x', risk_category: 'y', incident_date: '2026-05-01', deleted_at: '2026-05-02T00:00:00Z', deleted_by: null }]
const trash = (r: typeof rows) => <TrashClient kind="uir" counts={counts} rows={r} total={r.length} page={1} q="" from="" to="" deleterNames={{}} />
const renderTrash = () => render(trash(rows))

beforeEach(() => { vi.clearAllMocks(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('reports-trash TrashClient — the action revalidates the Trash route, so no refresh on top of it', () => {
  it('an ok restore toasts and runs no refresh (the revalidation is the repaint)', async () => {
    restoreUirs.mockResolvedValue({ ok: true, count: 1 })
    renderTrash()
    fireEvent.click(screen.getAllByRole('button', { name: /Restore/ })[0])
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('1 restored.'))
    await settleProbes()
    expect(restoreUirs).toHaveBeenCalledWith(['u1'])
    expect(refresh).not.toHaveBeenCalled()
  })

  // A dropped connection / stale action id REJECTS the call. Failure caught: no catch, so the row's busy state never settles cleanly, the user sees
  // nothing and nothing is logged (#2777).
  it('a rejected restore shows the fixed retry text, leaves a breadcrumb, refreshes once and unlocks the buttons', async () => {
    restoreUirs.mockRejectedValue(new Error('fetch failed: secret detail'))
    renderTrash()
    fireEvent.click(screen.getAllByRole('button', { name: /Restore/ })[0])
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Restore failed — check your connection and try again.'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'reports-trash:restore')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Restore/ })[0]).toBeEnabled())
  })

  it('a rejected purge shows the fixed retry text, leaves a breadcrumb, refreshes once and keeps the dialog open to retry', async () => {
    purgeUirs.mockRejectedValue(new Error('fetch failed: secret detail'))
    renderTrash()
    fireEvent.click(screen.getAllByRole('checkbox', { name: /select row/i })[0])
    fireEvent.click(screen.getByRole('button', { name: /Purge/ }))
    fireEvent.change(await screen.findByPlaceholderText('DELETE'), { target: { value: 'DELETE' } })
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Purge failed — check your connection and try again.'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'reports-trash:purge')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByPlaceholderText('DELETE')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Permanently delete' })).toBeEnabled())
  })

  // Failure caught: the purge committed but its response was lost; the recovery refresh drops the purged rows, yet the dialog still holds their ids and
  // the typed DELETE, so the next click purges them a second time (a second audit entry for rows already gone).
  it('after a rejected purge whose recovery refresh removed the rows, the dialog closes and the selection is dropped: no second purge', async () => {
    purgeUirs.mockRejectedValue(new Error('lost'))
    const { rerender } = renderTrash()
    fireEvent.click(screen.getAllByRole('checkbox', { name: /select row/i })[0])
    fireEvent.click(screen.getByRole('button', { name: /Purge/ }))
    fireEvent.change(await screen.findByPlaceholderText('DELETE'), { target: { value: 'DELETE' } })
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    rerender(trash([])) // the refreshed props: the purge had landed
    await waitFor(() => expect(screen.queryByPlaceholderText('DELETE')).toBeNull())
    expect(screen.queryByText(/selected on this page/)).toBeNull()
    expect(purgeUirs).toHaveBeenCalledTimes(1)
  })

  // Failure caught: only SOME of the selected rows were purged before the response was lost. The dialog must keep exactly the rows still on the page; a
  // fix that only handles "all gone" would resend the purged id on retry and write a second purge audit entry for it.
  it('after a rejected bulk purge where only some rows are gone, the retry sends only the remaining id', async () => {
    const two = [rows[0], { ...rows[0], id: 'u2', uir_ref: 'UIR-2' }]
    purgeUirs.mockRejectedValueOnce(new Error('lost')).mockResolvedValue({ ok: true, count: 1 })
    const { rerender } = render(trash(two))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all on this page' }))
    fireEvent.click(screen.getByRole('button', { name: /Purge/ }))
    fireEvent.change(await screen.findByPlaceholderText('DELETE'), { target: { value: 'DELETE' } })
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(purgeUirs).toHaveBeenNthCalledWith(1, ['u1', 'u2'])
    rerender(trash([two[1]])) // the refreshed props: u1's purge had landed
    await waitFor(() => expect(screen.getByRole('button', { name: 'Permanently delete' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete' }))
    await waitFor(() => expect(purgeUirs).toHaveBeenCalledTimes(2))
    expect(purgeUirs).toHaveBeenNthCalledWith(2, ['u2'])
  })

  // Failure caught (#2855): a restore whose response was lost may have committed; when the recovery probe also fails the rows prop stays the old one, so the
  // stale ids stayed selected and the next bulk Purge sent them, permanently deleting a report that is live again.
  it('a rejected restore whose recovery probe fails clears the selection and blocks selecting those rows until fresh rows arrive', async () => {
    stubPing({ reachable: false })
    restoreUirs.mockRejectedValue(new Error('lost'))
    const { rerender } = renderTrash()
    fireEvent.click(screen.getAllByRole('checkbox', { name: /select row/i })[0])
    fireEvent.click(screen.getAllByRole('button', { name: /^Restore/ })[0])
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Restore failed — check your connection and try again.'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /Purge/ })).toBeNull()
    expect(screen.getAllByRole('checkbox', { name: /select row/i })[0]).toBeDisabled()
    rerender(trash([...rows])) // fresh rows: u1 is confirmed still in Trash
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /select row/i })[0]).toBeEnabled())
  })

  // Failure caught (#2856): a purge whose response was lost, with the recovery probe also failing, left the dialog open with DELETE typed: one more click
  // re-sent ids that may already be gone (a second purge audit entry) with no fresh rows to say which remain.
  it('a rejected purge whose recovery probe fails disables the confirm button until fresh rows arrive', async () => {
    stubPing({ reachable: false })
    purgeUirs.mockRejectedValue(new Error('lost'))
    const { rerender } = renderTrash()
    fireEvent.click(screen.getAllByRole('checkbox', { name: /select row/i })[0])
    fireEvent.click(screen.getByRole('button', { name: /Purge/ }))
    fireEvent.change(await screen.findByPlaceholderText('DELETE'), { target: { value: 'DELETE' } })
    fireEvent.click(screen.getByRole('button', { name: 'Permanently delete' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Purge failed — check your connection and try again.'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Permanently delete' })).toBeDisabled())
    fireEvent.keyDown(screen.getByPlaceholderText('DELETE'), { key: 'Enter' })
    expect(purgeUirs).toHaveBeenCalledTimes(1)
    rerender(trash([...rows])) // fresh rows: u1 is still in Trash, so the retry is safe
    await waitFor(() => expect(screen.getByRole('button', { name: 'Permanently delete' })).toBeEnabled())
  })

  // Failure caught (R1-B1): the hold was overwritten by each rejection, so a second rejected restore on another row released the first row's hold and a
  // bulk Purge could again send an id that may already be live.
  it('a second rejected restore keeps the first rejected row held', async () => {
    stubPing({ reachable: false })
    restoreUirs.mockRejectedValue(new Error('lost'))
    render(trash([rows[0], { ...rows[0], id: 'u2', uir_ref: 'UIR-2' }]))
    fireEvent.click(screen.getAllByRole('button', { name: /^Restore/ })[0])
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /select row/i })[0]).toBeDisabled())
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Restore/ })[1]).toBeEnabled())
    fireEvent.click(screen.getAllByRole('button', { name: /^Restore/ })[1])
    await waitFor(() => expect(screen.getAllByRole('checkbox', { name: /select row/i })[1]).toBeDisabled())
    expect(restoreUirs).toHaveBeenCalledTimes(2)
    expect(screen.getAllByRole('checkbox', { name: /select row/i })[0]).toBeDisabled()
  })
})
