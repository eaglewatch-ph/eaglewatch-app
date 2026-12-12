import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const m = vi.hoisted(() => ({ refresh: vi.fn(), remove: vi.fn(), toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))
vi.mock('sonner', () => ({ toast: m.toast }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/doc201/scan-retention-actions', () => ({ removePastRetentionScans: (...a: unknown[]) => m.remove(...a) }))

import ScanRetentionList, { type ScanRetentionRow } from '../ScanRetentionList'

const row = (n: number): ScanRetentionRow => ({ historyId: n, guardName: `Guard ${n}`, guardCode: `G${n}`, docLabel: 'NBI Clearance', forExpiry: '2020-12-31', fileSize: 2048, supersededAt: '2021-01-01T00:00:00Z' })
const rows = [row(1), row(2), row(3)]

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => { ping = stubPing(); m.refresh.mockReset(); m.remove.mockReset(); m.toast.success.mockReset(); m.toast.error.mockReset() })

describe('ScanRetentionList', () => {
  it('select all, then Remove selected asks for confirmation before anything is deleted', async () => {
    m.remove.mockResolvedValue({ ok: true, data: { rows: [1, 2, 3].map((id) => ({ id, ok: true })), removed: 3, failed: 0 } })
    render(<ScanRetentionList rows={rows} total={3} years={5} canRemove />)
    fireEvent.click(screen.getByLabelText('Select all'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove selected (3)' }))
    expect(m.remove).not.toHaveBeenCalled()
    await dialog()
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(m.remove).toHaveBeenCalledWith([1, 2, 3]))
    await waitFor(() => expect(m.toast.success).toHaveBeenCalledWith('3 scans removed.'))
    await waitFor(() => expect(m.refresh).toHaveBeenCalled())
  })
  it('a successful remove with the server unreachable: no refresh (a bare one would reload the page), the connection toast shows', async () => {
    ping.setReachable(false)
    m.remove.mockResolvedValue({ ok: true, data: { rows: [1, 2, 3].map((id) => ({ id, ok: true })), removed: 3, failed: 0 } })
    render(<ScanRetentionList rows={rows} total={3} years={5} canRemove />)
    fireEvent.click(screen.getByLabelText('Select all'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove selected (3)' }))
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(m.toast.success).toHaveBeenCalledWith('3 scans removed.'))
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
  })
  it('a rejected remove with the server unreachable: no refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    m.remove.mockRejectedValue(new Error('network'))
    render(<ScanRetentionList rows={rows} total={3} years={5} canRemove />)
    fireEvent.click(screen.getByLabelText('Select all'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove selected (3)' }))
    await dialog()
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(m.remove).toHaveBeenCalledWith([1, 2, 3]))
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
  })
  it('a partial failure shows the count and the failing row\'s reason', async () => {
    m.remove.mockResolvedValue({ ok: true, data: { rows: [{ id: 1, ok: true }, { id: 2, ok: false, error: 'Could not remove the file — try again.' }], removed: 1, failed: 1 } })
    render(<ScanRetentionList rows={rows.slice(0, 2)} total={2} years={5} canRemove />)
    fireEvent.click(screen.getByLabelText('Select all'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove selected (2)' }))
    fireEvent.click(await dialogBtn('Remove'))
    expect(await screen.findByText('Could not remove the file — try again.')).toBeTruthy()
    expect(m.toast.error).toHaveBeenCalled()
  })
  it('cancelling the dialog deletes nothing', async () => {
    render(<ScanRetentionList rows={rows} total={3} years={5} canRemove />)
    fireEvent.click(screen.getByLabelText('Select all'))
    fireEvent.click(screen.getByRole('button', { name: 'Remove selected (3)' }))
    fireEvent.click(await dialogBtn('Cancel'))
    expect(m.remove).not.toHaveBeenCalled()
  })
  it('read-only access shows no checkboxes and no Remove button', () => {
    render(<ScanRetentionList rows={rows} total={3} years={5} canRemove={false} />)
    expect(screen.queryByLabelText('Select all')).toBeNull()
    expect(screen.queryByRole('button', { name: /Remove selected/ })).toBeNull()
  })
  it('an empty list says so', () => {
    render(<ScanRetentionList rows={[]} total={0} years={5} canRemove />)
    expect(screen.getByText(/No old scans are past the 5-year retention period/)).toBeTruthy()
  })
})
