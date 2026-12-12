import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// commitAwolBackfill no longer revalidatePath: submit is the one repaint. A returned { ok:false }
// (gate, rate limit, empty/over-cap) precedes every insert -> x0 and the confirm stays open.
// Per-row failures arrive inside { ok:true, data.failed } -> success x1. A rejection can follow
// created cases -> message + breadcrumb + x1, confirm closed, selection kept (the repaint turns
// created rows into "already has a case", which drops them from the committable count).
const { commit, refresh, breadcrumb, toastMock } = vi.hoisted(() => ({
  commit: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
  toastMock: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({ commitAwolBackfill: commit }))

import BackfillClient, { type BackfillRow } from '../BackfillClient'

const row = (id: string, over: Partial<BackfillRow> = {}): BackfillRow => ({
  employeeId: id, name: `Guard ${id}`, guardCode: id.toUpperCase(), status: 'awol_unverified',
  detachment: 'Alpha', detachmentStatus: 'operational', latestAwolMovementDate: null,
  dtrLastPresent: '2026-09-30', dtrReadFailed: false, addressBlank: false, pendingRbtd: null, priorClosedCases: 0,
  alreadyHasCase: false, ...over,
})
const ROWS = [row('e1'), row('e2')]
const MSG = 'Backfill failed — check your connection and try again. Some cases may already be created.'
const PAYLOAD = [
  { employeeId: 'e1', lastDutyDate: '2026-09-30', lastDutySource: 'dtr' },
  { employeeId: 'e2', lastDutyDate: '2026-09-30', lastDutySource: 'dtr' },
]

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.resetAllMocks()
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
})
afterEach(() => { cleanup(); resetSafeRefresh() })

function renderClient(rows = ROWS) {
  return render(<BackfillClient rows={rows} today="2026-10-06" canEdit sideChecksFailed={[]} />)
}
async function openConfirm() {
  fireEvent.click(screen.getByRole('checkbox', { name: /Select all that can get a case/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Create 2 cases…' }))
  return await dialog()
}
async function confirm() {
  const dlg = await openConfirm()
  fireEvent.click(await dialogBtn('Create 2 cases'))
  await waitFor(() => expect(commit).toHaveBeenCalledTimes(1))
  expect(commit).toHaveBeenCalledWith(PAYLOAD)
  return dlg
}
const settled = () => waitFor(() => expect(screen.queryByText('Creating…')).toBeNull())

describe('BackfillClient.submit — one render per click', () => {
  it('success: toast, selection cleared, dialog closed, refresh x1', async () => {
    renderClient()
    commit.mockResolvedValue({ ok: true, data: { created: 2, skipped: [], failed: [] } })
    await confirm()
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('Backfill: 2 cases created.', undefined))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.queryByText('2 selected')).toBeNull()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('partial (ok:true with failed rows): warning toast, refresh x1', async () => {
    renderClient()
    commit.mockResolvedValue({ ok: true, data: { created: 1, skipped: [], failed: [{ key: 'E2', error: 'Could not create the case.' }] } })
    await confirm()
    await waitFor(() => expect(toastMock.warning).toHaveBeenCalledWith('Backfill: 1 case created, 1 failed.', { description: 'E2: Could not create the case.' }))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { ok:false } (precedes every insert): error toast, confirm stays open, refresh x0, control re-enabled', async () => {
    renderClient()
    commit.mockResolvedValue({ ok: false, error: 'Not authorized.' })
    const dlg = await confirm()
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Not authorized.'))
    await settled()
    expect(within(dlg).getByRole('button', { name: 'Create 2 cases' })).toBeEnabled()
    expect(screen.getByText('2 selected')).toBeTruthy()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('rejects: PR B message (no raw text), breadcrumb, confirm closed, selection kept, refresh x1', async () => {
    const { rerender } = renderClient()
    commit.mockRejectedValue(new Error('socket hang up'))
    await confirm()
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(MSG))
    expect(JSON.stringify(toastMock.error.mock.calls)).not.toContain('socket hang up')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'awol-backfill:commit')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByText('2 selected')).toBeTruthy()
    // The repaint says e1 got its case before the response was lost: the count follows the server.
    rerender(<BackfillClient rows={[row('e1', { alreadyHasCase: true }), row('e2')]} today="2026-10-06" canEdit sideChecksFailed={[]} />)
    expect(screen.getByText('1 selected')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Create 1 case…' })).toBeTruthy()
  })

  it('rejects with the server unreachable: no refresh, the connection toast is shown, the failure toast was shown, selection kept', async () => {
    ping.setReachable(false)
    renderClient()
    commit.mockRejectedValue(new Error('socket hang up'))
    await confirm()
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(MSG))
    await waitFor(() => expect(toastMock.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeTruthy()
  })
})
