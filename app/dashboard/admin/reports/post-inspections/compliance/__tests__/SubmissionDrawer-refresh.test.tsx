import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'

// One render per click, no lost repaint:
//  - Resolve: setFindingStatus no longer revalidates, so the drawer repaints through
//    onMutated (the parent's router.refresh()). A REJECTED call may already have
//    written, so it must show a message, clear `resolving`, and still repaint once.
//  - Escalate: EscalateFindingModal router.refresh()es itself on success (its other
//    caller, FindingsClient, relies on that). The drawer's onClose must therefore NOT
//    repaint again — one refresh per escalate click, none for a plain Cancel.

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }), usePathname: () => '/dashboard/admin/reports/post-inspections' }))
const toastError = vi.fn()
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: (...a: unknown[]) => toastError(...a), dismiss: vi.fn() } }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ readParams: () => new URLSearchParams(), writeParams: vi.fn() }) }))

const mocks = vi.hoisted(() => ({
  fetchSubmissionDetail: vi.fn(),
  fetchCellSubmissions: vi.fn(),
  setFindingStatus: vi.fn(),
  escalateFindingToIas: vi.fn(),
  getFindingEscalationPrefill: vi.fn(),
  addBreadcrumbLazy: vi.fn(),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: mocks.addBreadcrumbLazy }))
vi.mock('../actions', () => ({
  fetchSubmissionDetail: mocks.fetchSubmissionDetail,
  fetchCellSubmissions: mocks.fetchCellSubmissions,
}))
vi.mock('../../findings/actions', () => ({
  setFindingStatus: mocks.setFindingStatus,
  escalateFindingToIas: mocks.escalateFindingToIas,
  getFindingEscalationPrefill: mocks.getFindingEscalationPrefill,
}))
vi.mock('../AmendDialog', () => ({ default: () => null }))
vi.mock('../CellBulkBar', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/soundoff/StaticMap', () => ({ default: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => <div data-testid="picker" /> }))

import SubmissionDrawer from '../SubmissionDrawer'
import ComplianceClient from '../ComplianceClient'

const DETAIL = {
  submission: {
    id: 's1', post_name_snapshot: 'Main Gate', status: 'submitted', filed_at: '2026-10-01T08:00:00Z',
    shift: 'DS', guard_name_snapshot: 'Juan', distance_m: 5, latitude: null, longitude: null,
    inspection_date: '2026-10-01', round_no: 1,
  },
  questions: [], answers: [], filerName: 'Sup', effectiveDate: '2026-10-01', effectiveRound: 1,
  amendHistory: [], posts: [],
  findings: [{
    id: 'f1', detachmentId: 'd1', detachmentName: 'Det', submissionId: 's1', kind: 'missed_round',
    severity: 'serious', title: 'Gate unattended', status: 'open', createdAt: '2026-10-01T09:00:00Z',
    resolutionNote: null, ias: null,
  }],
}
const PREFILL = {
  ok: true,
  data: {
    findingTitle: 'Gate unattended', severity: 'serious', kind: 'missed_round', narrative: null,
    subject: { employeeId: 'emp-1', fullName: 'Juan', role: 'guard' },
  },
}

// ComplianceClient wires onMutated to router.refresh(); mirror that so every repaint
// (modal's own or the drawer's) lands on the one `refresh` spy.
const onMutated = vi.fn(() => refresh())

async function openDrawer() {
  render(
    <SubmissionDrawer
      target={{ kind: 'submission', submissionId: 's1' }}
      canEdit
      onClose={vi.fn()}
      onOpenSubmission={vi.fn()}
      onMutated={onMutated}
    />,
  )
  await screen.findByText('Gate unattended')
}
async function click(el: HTMLElement) {
  await act(async () => { fireEvent.click(el) })
}

let consoleErr: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  consoleErr = vi.spyOn(console, 'error')
  refresh.mockReset()
  toastError.mockReset()
  onMutated.mockClear()
  mocks.fetchSubmissionDetail.mockReset().mockResolvedValue({ data: DETAIL })
  mocks.fetchCellSubmissions.mockReset().mockResolvedValue({ data: [] })
  mocks.setFindingStatus.mockReset().mockResolvedValue({ ok: true })
  mocks.escalateFindingToIas.mockReset()
  mocks.addBreadcrumbLazy.mockReset()
  mocks.getFindingEscalationPrefill.mockReset().mockResolvedValue(PREFILL)
})
afterEach(() => {
  const noise = consoleErr.mock.calls.filter((c: unknown[]) => /not wrapped in act/.test(String(c[0])))
  consoleErr.mockRestore()
  expect(noise).toEqual([])
})

// The recovery refresh probes /api/public/ping first (useSafeRefresh): the server answers unless a test flips it.
let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('SubmissionDrawer resolveFinding', () => {
  it('ok: repaints once through onMutated', async () => {
    await openDrawer()
    await click(screen.getByRole('button', { name: 'Resolve' }))
    await waitFor(() => expect(mocks.setFindingStatus).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(onMutated).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('returned error (nothing written): shows it, button re-enabled, no repaint', async () => {
    mocks.setFindingStatus.mockResolvedValue({ error: 'Not allowed' })
    await openDrawer()
    await click(screen.getByRole('button', { name: 'Resolve' }))
    expect(await screen.findByText('Not allowed')).toBeTruthy()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Resolve' }) as HTMLButtonElement).disabled).toBe(false))
    expect(refresh).not.toHaveBeenCalled()
  })

  it('REJECTS: message shown, resolving cleared (both buttons re-enabled), repaints once', async () => {
    mocks.setFindingStatus.mockRejectedValue(new Error('network down'))
    await openDrawer()
    await click(screen.getByRole('button', { name: 'Resolve' }))
    expect(await screen.findByText(/Resolve failed — check your connection and try again\./)).toBeTruthy()
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Resolve' }) as HTMLButtonElement).disabled).toBe(false)
      expect((screen.getByRole('button', { name: 'Escalate' }) as HTMLButtonElement).disabled).toBe(false)
    })
    expect(onMutated).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('SubmissionDrawer rejected resolve refetches its own detail', () => {
  it('REJECTS: the drawer reloads its detail (the write may have landed) and the message survives the reload', async () => {
    mocks.setFindingStatus.mockRejectedValue(new Error('network down'))
    await openDrawer()
    expect(mocks.fetchSubmissionDetail).toHaveBeenCalledTimes(1)
    await click(screen.getByRole('button', { name: 'Resolve' }))
    await waitFor(() => expect(mocks.fetchSubmissionDetail).toHaveBeenCalledTimes(2))
    expect(await screen.findByText(/Resolve failed — check your connection and try again\./)).toBeTruthy()
    // the refetch settled; the alert is still there and the detail is still shown
    await waitFor(() => expect((screen.getByRole('button', { name: 'Resolve' }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.getByRole('alert').textContent).toMatch(/Resolve failed/)
    expect(screen.getByText('Gate unattended')).toBeTruthy()
  })

  const NOTICE = 'Resolved — the connection dropped, but the change was saved.'
  const RESOLVED_DETAIL = { ...DETAIL, findings: [{ ...DETAIL.findings[0], status: 'resolved' }] }

  it('REJECTS but the reload shows the finding resolved → the alert becomes the owner\'s notice (role=status)', async () => {
    mocks.setFindingStatus.mockRejectedValue(new Error('net'))
    mocks.fetchSubmissionDetail.mockReset()
      .mockResolvedValueOnce({ data: DETAIL })
      .mockResolvedValueOnce({ data: RESOLVED_DETAIL })
    await openDrawer()
    await click(screen.getByRole('button', { name: 'Resolve' }))
    await waitFor(() => expect(mocks.fetchSubmissionDetail).toHaveBeenCalledTimes(2))
    expect((await screen.findByRole('status')).textContent).toBe(NOTICE)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/Resolve failed/)).toBeNull()
    // the reload really did show it resolved: no Resolve button left
    expect(screen.queryByRole('button', { name: 'Resolve' })).toBeNull()
    expect(onMutated).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('the notice clears when the drawer target changes', async () => {
    mocks.setFindingStatus.mockRejectedValue(new Error('net'))
    mocks.fetchSubmissionDetail.mockReset()
      .mockResolvedValueOnce({ data: DETAIL })
      .mockResolvedValueOnce({ data: RESOLVED_DETAIL })
      .mockResolvedValue({ data: DETAIL })
    const props = { canEdit: true, onClose: vi.fn(), onOpenSubmission: vi.fn(), onMutated }
    const view = render(<SubmissionDrawer {...props} target={{ kind: 'submission', submissionId: 's1' }} />)
    await screen.findByText('Gate unattended')
    await click(screen.getByRole('button', { name: 'Resolve' }))
    expect((await screen.findByRole('status')).textContent).toBe(NOTICE)
    view.rerender(<SubmissionDrawer {...props} target={{ kind: 'submission', submissionId: 's2' }} />)
    await waitFor(() => expect(mocks.fetchSubmissionDetail).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
    expect(screen.queryByText(NOTICE)).toBeNull()
  })

  it('returned error (nothing written): no refetch', async () => {
    mocks.setFindingStatus.mockResolvedValue({ error: 'Not allowed' })
    await openDrawer()
    await click(screen.getByRole('button', { name: 'Resolve' }))
    expect(await screen.findByText('Not allowed')).toBeTruthy()
    expect(mocks.fetchSubmissionDetail).toHaveBeenCalledTimes(1)
  })
})

// A rejection that escapes a handler fails the run itself (vitest reports an unhandled rejection
// as an error), so these tests need no listener of their own.
describe('SubmissionDrawer rejected fetches', () => {
  it('Resolve rejects AND its recovery reload rejects: detail + message stay, one repaint, nothing unhandled', async () => {
    mocks.setFindingStatus.mockRejectedValue(new Error('network down'))
    await openDrawer()
    mocks.fetchSubmissionDetail.mockRejectedValue(new Error('still down'))
    await click(screen.getByRole('button', { name: 'Resolve' }))
    await waitFor(() => expect(mocks.fetchSubmissionDetail).toHaveBeenCalledTimes(2))
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(screen.getByRole('alert').textContent).toBe('Resolve failed — check your connection and try again.')
    expect(screen.getByText('Gate unattended')).toBeTruthy()
    expect(onMutated).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(mocks.fetchSubmissionDetail).toHaveBeenCalledTimes(2)
  })

  it('first detail load rejects: "Load failed" + Try again, which re-fetches', async () => {
    mocks.fetchSubmissionDetail.mockRejectedValueOnce(new Error('network down'))
    render(
      <SubmissionDrawer
        target={{ kind: 'submission', submissionId: 's1' }}
        canEdit
        onClose={vi.fn()}
        onOpenSubmission={vi.fn()}
        onMutated={onMutated}
      />,
    )
    expect(await screen.findByText('Load failed — check your connection and try again.')).toBeTruthy()
    expect(mocks.addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'findings-drawer:load')
    expect(mocks.fetchSubmissionDetail).toHaveBeenCalledTimes(1)
    await click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Gate unattended')).toBeTruthy()
    expect(mocks.fetchSubmissionDetail).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(/Load failed/)).toBeNull()
    expect(onMutated).not.toHaveBeenCalled()
  })

  it('cell-list load rejects: "Load failed" + Try again, which re-fetches', async () => {
    mocks.fetchCellSubmissions.mockRejectedValueOnce(new Error('network down'))
    render(
      <SubmissionDrawer
        target={{ kind: 'cell', detachmentId: 'd1', assignmentId: 'a1', day: '2026-10-01' }}
        canEdit
        onClose={vi.fn()}
        onOpenSubmission={vi.fn()}
        onMutated={onMutated}
      />,
    )
    expect(await screen.findByText('Load failed — check your connection and try again.')).toBeTruthy()
    expect(mocks.addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'findings-drawer:load')
    await click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No submissions in this cell.')).toBeTruthy()
    expect(mocks.fetchCellSubmissions).toHaveBeenCalledTimes(2)
  })
  it('a STALE rejection (target changed while the old load was in flight) shows nothing', async () => {
    let rejectOld: (e: Error) => void = () => {}
    mocks.fetchSubmissionDetail.mockReset()
      .mockImplementationOnce(() => new Promise((_, rej) => { rejectOld = rej }))
      .mockResolvedValue({ data: DETAIL })
    const props = { canEdit: true, onClose: vi.fn(), onOpenSubmission: vi.fn(), onMutated }
    const view = render(<SubmissionDrawer {...props} target={{ kind: 'submission', submissionId: 'old' }} />)
    view.rerender(<SubmissionDrawer {...props} target={{ kind: 'submission', submissionId: 's1' }} />)
    expect(await screen.findByText('Gate unattended')).toBeTruthy()
    await act(async () => { rejectOld(new Error('late')); await new Promise((r) => setTimeout(r, 20)) })
    expect(screen.queryByText(/Load failed/)).toBeNull()
    expect(screen.getByText('Gate unattended')).toBeTruthy()
    expect(mocks.addBreadcrumbLazy).not.toHaveBeenCalled()
  })

  it('a STALE cell-list rejection shows nothing', async () => {
    let rejectOld: (e: Error) => void = () => {}
    mocks.fetchCellSubmissions.mockReset()
      .mockImplementationOnce(() => new Promise((_, rej) => { rejectOld = rej }))
      .mockResolvedValue({ data: [] })
    const props = { canEdit: true, onClose: vi.fn(), onOpenSubmission: vi.fn(), onMutated }
    const view = render(<SubmissionDrawer {...props} target={{ kind: 'cell', detachmentId: 'd1', assignmentId: 'a1', day: '2026-10-01' }} />)
    view.rerender(<SubmissionDrawer {...props} target={{ kind: 'cell', detachmentId: 'd1', assignmentId: 'a1', day: '2026-10-02' }} />)
    expect(await screen.findByText('No submissions in this cell.')).toBeTruthy()
    await act(async () => { rejectOld(new Error('late')); await new Promise((r) => setTimeout(r, 20)) })
    expect(screen.queryByText(/Load failed/)).toBeNull()
    expect(mocks.addBreadcrumbLazy).not.toHaveBeenCalled()
  })
})

describe('SubmissionDrawer escalate (EscalateFindingModal inside the drawer)', () => {
  async function openModal() {
    await openDrawer()
    await click(screen.getByRole('button', { name: 'Escalate' }))
    const file = await screen.findByRole('button', { name: 'File case' })
    await waitFor(() => expect((file as HTMLButtonElement).disabled).toBe(false))
    return file
  }

  it('File case ok: exactly ONE refresh (the modal\'s), none added by the drawer', async () => {
    mocks.escalateFindingToIas.mockResolvedValue({ ok: true, data: { iasId: 'i1', blotterCaseNo: 'B-1', alreadyExisted: false } })
    const file = await openModal()
    await click(file)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /discipline case/i })).toBeNull())
    expect(mocks.escalateFindingToIas).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('regression guard — File case REJECTS: the modal shows its message and repaints ONCE in total (not also via the drawer)', async () => {
    mocks.escalateFindingToIas.mockRejectedValue(new Error('network down'))
    const file = await openModal()
    await click(file)
    expect(await screen.findByText('Escalate failed — check your connection and try again.')).toBeTruthy()
    await waitFor(() => expect(screen.getByRole('button', { name: 'File case' })).toBeEnabled())
    expect(mocks.escalateFindingToIas).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onMutated).not.toHaveBeenCalled()
    // the dialog stays open and the drawer behind it did not reload
    expect(screen.getByRole('dialog', { name: /discipline case/i })).toBeTruthy()
    expect(mocks.fetchSubmissionDetail).toHaveBeenCalledTimes(1)
  })

  it('Cancel: closes without any refresh (nothing was written)', async () => {
    await openModal()
    await click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /discipline case/i })).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
  })
})

// ComplianceClient wires the drawer's onMutated to the probed refresh (not router.refresh directly): the real wiring, end to end.
describe('ComplianceClient — onMutated repaints through the probe', () => {
  const DASHBOARD = {
    detachment: { id: 'd1', name: 'Det' }, targetPct: 80, enabled: true, cells: [], windows: [],
    flaggedCounts: { serious: 0, warning: 0 }, openFindings: 0,
  }
  async function renderClient() {
    render(
      <ComplianceClient
        dashboard={DASHBOARD} configs={[{ id: 'd1', name: 'Det', enabled: true }]} periods={[]} selectedPeriodId={null}
        range={{ start: '2026-10-01', end: '2026-10-15' }} today="2026-10-01" nowMs={Date.parse('2026-10-02T00:00:00Z')}
        canEdit initialShift={null} initialSupervisor={null} initialSubmissionId="s1"
      />,
    )
    await screen.findByText('Gate unattended')
    await click(screen.getByRole('button', { name: 'Resolve' }))
  }

  it('server unreachable (Resolve rejects, ping fails): no refresh, connection toast shown', async () => {
    ping.setReachable(false)
    mocks.setFindingStatus.mockRejectedValue(new Error('network down'))
    await renderClient()
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('server answers (Resolve rejects, ping ok): one refresh, no connection toast', async () => {
    mocks.setFindingStatus.mockRejectedValue(new Error('network down'))
    await renderClient()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toastError).not.toHaveBeenCalled()
  })
})
