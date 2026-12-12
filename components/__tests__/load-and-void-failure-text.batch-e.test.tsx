// PR G batch e: load-failure and void-dialog sites show a FIXED sentence, never the caught text, and record
// the breadcrumb. (The confirm-dialog sites have their own *.confirm.test.tsx files.)
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { nextRedirect, dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const RAW = 'Failed to find Server Action "40abc"'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

const fetchAllowanceHistory = vi.fn()
vi.mock('@/lib/allowance/history-actions', () => ({ fetchAllowanceHistory: (...a: unknown[]) => fetchAllowanceHistory(...a) }))
const getOpsPillDetails = vi.fn()
vi.mock('@/lib/dashboard/actions/ops-pill-details', () => ({ getOpsPillDetails: (...a: unknown[]) => getOpsPillDetails(...a) }))
const getCriticalIncidentsDetails = vi.fn()
vi.mock('@/lib/dashboard/actions/critical-incidents', () => ({ getCriticalIncidentsDetails: (...a: unknown[]) => getCriticalIncidentsDetails(...a) }))
vi.mock('@/lib/hooks/useDashboardRealtime', () => ({ useDashboardRealtime: () => ({ latestIncidentEvent: null }) }))
const voidIas = vi.fn()
const reopenVoidedSource = vi.fn()
vi.mock('@/lib/ias/correction-actions', () => ({
  voidIas: (...a: unknown[]) => voidIas(...a), unvoidIas: vi.fn(), reopenVoidedSource: (...a: unknown[]) => reopenVoidedSource(...a),
}))
const getVoteDetails = vi.fn()
vi.mock('@/lib/guard-requests/vote-queries', () => ({ getVoteDetails: (...a: unknown[]) => getVoteDetails(...a) }))
vi.mock('@/lib/guard-requests/actions', () => ({ voteOnRequest: vi.fn() }))
const getIncidentEmailPreview = vi.fn()
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/actions', () => ({
  getIncidentEmailPreview: (...a: unknown[]) => getIncidentEmailPreview(...a),
}))

import AllowanceHistoryChart from '@/components/admin/AllowanceHistoryChart'
import { OpsPills } from '@/components/dashboard/OpsPills'
import { CriticalIncidentsPill } from '@/components/dashboard/CriticalIncidentsPill'
import { VoidIasDialog } from '@/components/ias/VoidIasDialog'
import { IasActionsMenu } from '@/components/ias/IasActionsMenu'
import CoguardsModal from '@/components/guard-requests/forms/shared/CoguardsModal'
import CiEmailPreviewDialog from '@/components/reports/CiEmailPreviewDialog'

let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('load failures show a fixed sentence and record load.failed', () => {
  it('AllowanceHistoryChart', async () => {
    fetchAllowanceHistory.mockRejectedValueOnce(new Error(RAW))
    render(<AllowanceHistoryChart detachmentId="d1" employeeId="e1" />)
    expect(await screen.findByText("Couldn't load the history — reload and try again.")).toBeInTheDocument()
    expect(screen.queryByText(RAW)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('load.failed', 'allowance-history:chart')
  })

  it('OpsPills details popover', async () => {
    getOpsPillDetails.mockRejectedValueOnce(new Error(RAW))
    render(<OpsPills pills={[{ key: 'cron', label: 'Cron', value: 2, state: 'red' }]} />)
    fireEvent.click(screen.getByRole('button', { name: /Cron: 2/ }))
    expect(await screen.findByText("Couldn't load this list — reload and try again.")).toBeInTheDocument()
    expect(screen.queryByText(RAW)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('load.failed', 'ops-pills:details')
  })

  it('CriticalIncidentsPill details popover', async () => {
    getCriticalIncidentsDetails.mockRejectedValueOnce(new Error(RAW))
    render(<CriticalIncidentsPill summary={{ activeCount: 1, awaitingReviewCount: 0, state: 'red', href: '/x' }} />)
    fireEvent.click(screen.getByRole('button', { name: /Critical incidents — 1 active/ }))
    expect(await screen.findByText("Couldn't load critical incidents — reload and try again.")).toBeInTheDocument()
    expect(screen.queryByText(RAW)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('load.failed', 'critical-incidents-pill:details')
  })

  it('CoguardsModal votes', async () => {
    getVoteDetails.mockRejectedValueOnce(new Error(RAW))
    render(<CoguardsModal requestId="r1" open embedded nowMs={0} />)
    expect(await screen.findByText("Couldn't load the votes — check your connection, then tap Try again.")).toBeInTheDocument()
    expect(screen.queryByText(RAW)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('load.failed', 'coguards:votes')
  })

  it('CiEmailPreviewDialog preview', async () => {
    getIncidentEmailPreview.mockRejectedValueOnce(new Error(RAW))
    render(<CiEmailPreviewDialog open onClose={() => {}} incidentId="i1" />)
    expect(await screen.findByText("Couldn't load the email preview — reload and try again.")).toBeInTheDocument()
    expect(screen.queryByText(RAW)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('load.failed', 'ci-email-preview:build')
  })
})

describe('a signed-out redirect during a load is quiet (no sentence, no breadcrumb)', () => {
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)) })

  it('AllowanceHistoryChart', async () => {
    fetchAllowanceHistory.mockRejectedValueOnce(nextRedirect())
    render(<AllowanceHistoryChart detachmentId="d1" employeeId="e1" />)
    await flush()
    expect(screen.queryByText(/Couldn't load/)).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('OpsPills', async () => {
    getOpsPillDetails.mockRejectedValueOnce(nextRedirect())
    render(<OpsPills pills={[{ key: 'cron', label: 'Cron', value: 2, state: 'red' }]} />)
    fireEvent.click(screen.getByRole('button', { name: /Cron: 2/ }))
    await flush()
    expect(screen.queryByText(/Couldn't load/)).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('CriticalIncidentsPill', async () => {
    getCriticalIncidentsDetails.mockRejectedValueOnce(nextRedirect())
    render(<CriticalIncidentsPill summary={{ activeCount: 1, awaitingReviewCount: 0, state: 'red', href: '/x' }} />)
    fireEvent.click(screen.getByRole('button', { name: /Critical incidents — 1 active/ }))
    await flush()
    expect(screen.queryByText(/Couldn't load/)).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})

describe('VoidIasDialog rejected void', () => {
  it('shows the fixed "may already be voided" sentence, records the breadcrumb, refreshes once, unlocks for a retry', async () => {
    voidIas.mockRejectedValueOnce(new Error(RAW))
    render(<VoidIasDialog iasId="i1" blotter="B-1" mode="void" onClose={() => {}} />)
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'duplicate filing' } })
    fireEvent.click(screen.getByRole('button', { name: /^Void/ }))
    const sentence = 'Void failed — check your connection and try again. It may already be voided.'
    expect(await screen.findByText(sentence)).toBeInTheDocument()
    expect(screen.queryByText(RAW)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'ias:void')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: /^Void/ })).toBeEnabled())
  })

  it('with the server unreachable: the fixed sentence stays, the connection toast shows, NO refresh', async () => {
    ping.setReachable(false)
    voidIas.mockRejectedValueOnce(new Error(RAW))
    render(<VoidIasDialog iasId="i1" blotter="B-1" mode="void" onClose={() => {}} />)
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'duplicate filing' } })
    fireEvent.click(screen.getByRole('button', { name: /^Void/ }))
    const sentence = 'Void failed — check your connection and try again. It may already be voided.'
    expect(await screen.findByText(sentence)).toBeInTheDocument()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(screen.getByText(sentence)).toBeInTheDocument()
  })

  it('a returned refusal after an unreachable rejection repaints once (the refresh was owed)', async () => {
    ping.setReachable(false)
    voidIas.mockRejectedValueOnce(new Error(RAW))
    render(<VoidIasDialog iasId="i1" blotter="B-1" mode="void" onClose={() => {}} />)
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'duplicate filing' } })
    fireEvent.click(screen.getByRole('button', { name: /^Void/ }))
    await screen.findByText(/Void failed/)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    voidIas.mockResolvedValueOnce({ ok: false, error: 'Already voided.' })
    await waitFor(() => expect(screen.getByRole('button', { name: /^Void/ })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /^Void/ }))
    await screen.findByText('Already voided.')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

// #3273: a voided case whose source cleanup failed had no way to retry; the kebab now offers "Re-open source flag" behind a confirm.
describe('IasActionsMenu on a voided case', () => {
  const voidedRow = {
    id: 'i1', blotter_case_no: 'B-1', deviation: null, incident_who: null, incident_what: null, incident_where: null,
    incident_when: null, incident_why: null, time_observed: null, voided_at: '2026-12-01T00:00:00Z', discipline_officer_signed_at: null,
  }

  it('"Re-open source flag" confirms, then calls reopenVoidedSource with the case id and shows the returned warning', async () => {
    reopenVoidedSource.mockResolvedValueOnce({ ok: true, alreadyVoided: true, warning: 'review it manually' })
    const user = userEvent.setup()
    render(<IasActionsMenu ias={voidedRow} />)
    await user.click(screen.getByRole('button', { name: 'IAS actions' }))
    await user.click(await screen.findByRole('menuitem', { name: /Re-open source flag/ }))
    await dialog()
    expect(reopenVoidedSource).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Re-open source flag'))
    await waitFor(() => expect(reopenVoidedSource).toHaveBeenCalledWith({ iasId: 'i1' }))
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('review it manually'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})
