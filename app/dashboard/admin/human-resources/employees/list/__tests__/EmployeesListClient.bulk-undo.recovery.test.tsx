// h34 / #1997 round 1: the REAL useSafeRefresh + noteServerReached (only the network is faked). A bulk Undo that rejects while the server is
// unreachable puts the connection-lost toast up and arms the online retry; a later Undo that RETURNS a result (ok or a returned error) proves
// the server answered, so the toast is dismissed and the armed retry is dropped. A returned error that finds the recovery owed runs it.
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import type { QueuePageConfig } from '@/components/admin/queue-page/types'

const { refresh, undo, toastMock } = vi.hoisted(() => ({
  refresh: vi.fn(), undo: vi.fn(),
  toastMock: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
}))
const captured: { config: QueuePageConfig<never> | null } = { config: null }

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/human-resources/employees/list',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '#' }) }))
vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: (p: { config: QueuePageConfig<never> }) => { captured.config = p.config; return null },
}))
vi.mock('../EmployeeExpandedPanel', () => ({ default: () => null }))
vi.mock('../EmployeeSecondaryFilters', () => ({ default: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('../../export-actions', () => ({ exportEmployeeRows: vi.fn() }))
vi.mock('../bulk-actions', () => ({
  bulkApplyEmployeeMovement: vi.fn(),
  bulkUndoEmployeeMovement: undo, bulkUndoEmployeeMovementWithoutStore: vi.fn(),
  recountEmployeeBulkFilter: vi.fn(async () => 2),
}))

import EmployeesListClient from '../EmployeesListClient'
import { SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

const props = {
  sections: [], perPage: 25, grouped: false, canEdit: true, canFileMovement: true, filter: {}, activeFilters: [], sortRaw: null, cohort: 'guards',
  tierCounts: [], totalMatching: 2, grandTotal: 2, detachments: [], statuses: [], exportParams: {}, exportFilename: 'x',
  exportColumns: [], bulkEligibleMatching: 2,
}

const fetchMock = vi.fn()
beforeEach(() => {
  vi.clearAllMocks(); captured.config = null
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockRejectedValue(new Error('offline')) // the ping fails: the server is unreachable
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function mountAndGetUndo() {
  render(<EmployeesListClient {...(props as unknown as React.ComponentProps<typeof EmployeesListClient>)} />)
  const onUndo = captured.config?.bulkActions?.onUndo
  if (!onUndo) throw new Error('no onUndo')
  return () => onUndo({ token: 'tok', label: 'x' } as never)
}

describe('EmployeesListClient bulk undo: recovery after an unreachable server', () => {
  it('a rejection puts the connection-lost toast up; a retry that returns ok dismisses it', async () => {
    undo.mockRejectedValueOnce(new Error('socket hang up')).mockResolvedValueOnce({ ok: true })
    const runUndo = mountAndGetUndo()
    await runUndo()
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    toastMock.dismiss.mockClear()
    fetchMock.mockResolvedValue({ ok: true, status: 204 }) // the server is back: the success repaint's probe passes
    await runUndo()
    expect(toastMock.dismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the success repaint
  })

  it('a retry that returns an error also dismisses the toast and runs the owed refresh (its own probe; unreachable here, so it re-shows once)', async () => {
    undo.mockRejectedValueOnce(new Error('socket hang up')).mockResolvedValueOnce({ ok: false, error: 'Invalid undo token' })
    const runUndo = mountAndGetUndo()
    await runUndo()
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    toastMock.dismiss.mockClear()
    fetchMock.mockClear()
    await runUndo()
    expect(toastMock.dismiss).toHaveBeenCalledWith(SAFE_REFRESH_TOAST_ID)
    expect(toastMock.error).toHaveBeenCalledWith('Invalid undo token')
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1)) // the owed recovery refresh probed once
  })
})
