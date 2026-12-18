// @vitest-environment jsdom
// Renewals queue repaint ownership (h21 / h34): approve, reject and reopen are repainted by the server revalidate on every ok path, so the client
// does NOT refresh after an ok (also when the server is unreachable); bulk approve refreshes only when it approved nothing; a returned approve error
// repaints a stale row; every rejection (and read failure) is settled with fixed text, a breadcrumb and (writes only) one probed refresh.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { SIGNED_OUT_BODY, SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const h = vi.hoisted(() => ({
  refresh: vi.fn(), approve: vi.fn(), reject: vi.fn(), reopen: vi.fn(), bulk: vi.fn(), signed: vi.fn(), breadcrumb: vi.fn(), open: vi.fn(),
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: h.refresh, replace: vi.fn() }) }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ hrefWith: () => '?', readParams: () => new URLSearchParams(), writeParams: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.breadcrumb(...a) }))
vi.mock('@/lib/employees/documents', () => ({ getDocumentSignedUrl: h.signed }))
vi.mock('../actions', () => ({
  approveRenewal: h.approve, rejectRenewal: h.reject, bulkApproveRenewals: h.bulk, reopenRenewal: h.reopen,
}))

import RenewalsQueueClient from '../RenewalsQueueClient'

const base = {
  id: 's1', guardName: 'Synthetic Guard', guardCode: 'G-1', employeeId: 'emp-1', detachmentName: 'Det A',
  docLabel: 'NBI Clearance', docKey: 'medical_cert', oldExpiry: '2026-01-01', proposedExpiry: '2028-01-01', approvedExpiry: null,
  issueDate: null, documentNumber: 'N-1', filePath: 'emp-1/nbi/scan.pdf', fileName: 'nbi-scan.pdf', mimeType: 'application/pdf',
  submittedAt: '2026-11-01T01:00:00Z', submittedByName: 'Sup', status: 'pending', rejectedReason: null, decidedAt: null, decidedByName: null,
  selfSubmitted: false, dateWarning: null, lapsedBeforeReview: false, hardCopyPromisedBy: null, hardCopyPromiseKind: null,
  hardCopyCollectedOn: null, hardCopyPromiserRole: null, rev: 1,
}
const rejectedRow = { ...base, id: 's2', status: 'rejected', rejectedReason: 'blurry', decidedAt: '2026-11-02T01:00:00Z', decidedByName: 'Admin' }
const mount = () => render(
  <RenewalsQueueClient
    pending={[base as never]} decided={[rejectedRow as never]} decidedTotal={1} decidedPage={0} decidedPageSize={10}
    decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05"
  />,
)
const SIGNED_OUT = [
  ['the middleware 401 text', () => new Error(SIGNED_OUT_BODY)],
  ['a signed-out digest', () => Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST })],
] as const

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  for (const k of ['approve', 'reject', 'reopen', 'bulk', 'signed'] as const) h[k].mockReset()
  ping = stubPing()
  vi.stubGlobal('open', h.open)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

// Approve and Reject live in the row's "Action ···" menu. The items stay disabled while an earlier transition (e.g. a recovery refresh behind a
// slow probe) is still pending: wait for them, or a click on a loaded machine lands on a disabled item and nothing happens.
async function menuItem(name: string) {
  fireEvent.keyDown(screen.getAllByRole('button', { name: /^Action ··· for / })[0], { key: 'Enter' })
  const item = await screen.findByRole('menuitem', { name })
  await waitFor(() => expect(item.getAttribute('aria-disabled')).not.toBe('true'))
  fireEvent.click(item)
}
const approveRow = () => menuItem('Approve')
async function rejectRow() {
  await menuItem('Reject')
  const dlg = await screen.findByRole('dialog')
  fireEvent.change(within(dlg).getByPlaceholderText('Reason (required)'), { target: { value: 'blurry scan' } })
  fireEvent.click(within(dlg).getByRole('button', { name: 'Reject' }))
}
async function reopenRow() {
  fireEvent.click(screen.getAllByRole('button', { name: 'Reopen' })[0])
  const dlg = await screen.findByRole('dialog')
  fireEvent.click(within(dlg).getByRole('button', { name: 'Reopen' }))
}
function bulkApprove() {
  fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Synthetic Guard NBI Clearance' })[0])
  fireEvent.click(screen.getByRole('button', { name: 'Approve selected' }))
}

const WRITES = [
  { name: 'approve', act: async () => approveRow(), fn: () => h.approve, ok: { ok: true, outcome: 'approved' }, area: 'renewals:approve', text: 'Approve failed — check your connection and try again. It may already be approved.' },
  { name: 'reject', act: rejectRow, fn: () => h.reject, ok: { ok: true, outcome: 'rejected' }, area: 'renewals:reject', text: 'Reject failed — check your connection and try again. It may already be rejected.' },
  { name: 'reopen', act: reopenRow, fn: () => h.reopen, ok: { ok: true, outcome: 'reopened' }, area: 'renewals:reopen', text: 'Reopen failed — check your connection and try again. It may already be reopened.' },
  { name: 'bulk approve', act: async () => bulkApprove(), fn: () => h.bulk, ok: { ok: true, approved: 1, alreadyCurrent: 0, failed: [] }, area: 'renewals:bulk-approve', text: 'Bulk approve failed — check your connection and try again. It may already be applied.' },
] as const

describe.each(WRITES)('RenewalsQueueClient $name', (w) => {
  it('ok: the server revalidated, so NO client refresh and no probe', async () => {
    w.fn().mockResolvedValue(w.ok)
    mount()
    await w.act()
    await waitFor(() => expect(w.fn()).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(h.refresh)
    expect(ping.pings()).toBe(0)
  })

  it('ok with the server unreachable: still no refresh and no connection toast', async () => {
    ping.setReachable(false)
    w.fn().mockResolvedValue(w.ok)
    mount()
    await w.act()
    await waitFor(() => expect(w.fn()).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(h.refresh)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a rejection shows the fixed text (never the exception), leaves a breadcrumb and refreshes once through the probe', async () => {
    w.fn().mockRejectedValue(new Error('boom: internal detail'))
    mount()
    await w.act()
    expect(await screen.findByText(w.text)).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', w.area)
    await expectRefreshed(h.refresh, 1)
  })

  it('a rejection with the server unreachable: the text stays, nothing is refreshed', async () => {
    ping.setReachable(false)
    w.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    mount()
    await w.act()
    expect(await screen.findByText(w.text)).toBeTruthy()
    await waitFor(() => expect(ping.pings()).toBeGreaterThan(0))
    await expectNotRefreshed(h.refresh)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note, no probe, no refresh', async (_n, make) => {
    w.fn().mockRejectedValue(make())
    mount()
    await w.act()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
    expect(ping.pings()).toBe(0)
  })

  it('a redirect shows nothing, records nothing and refreshes nothing', async () => {
    w.fn().mockRejectedValue(nextRedirect())
    mount()
    await w.act()
    await waitFor(() => expect(w.fn()).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(h.refresh)
    expect(h.breadcrumb).not.toHaveBeenCalled()
    expect(screen.queryByText(w.text)).toBeNull()
  })
})

describe('RenewalsQueueClient: returned results', () => {
  it('bulk approve that approved nothing (every one failed) DOES refresh once: no inner revalidate ran', async () => {
    h.bulk.mockResolvedValue({ ok: true, approved: 0, alreadyCurrent: 0, failed: [{ id: 's1', error: 'x' }] })
    mount()
    bulkApprove()
    await expectRefreshed(h.refresh, 1)
  })

  it('bulk approve with only already-current closes still counts as revalidated: no refresh', async () => {
    h.bulk.mockResolvedValue({ ok: true, approved: 0, alreadyCurrent: 1, failed: [] })
    mount()
    bulkApprove()
    await waitFor(() => expect(h.bulk).toHaveBeenCalledTimes(1))
    await expectNotRefreshed(h.refresh)
  })

  it('a returned approve error shows its text and repaints the (possibly stale) row once through the probe', async () => {
    h.approve.mockResolvedValue({ error: 'This submission was already decided.' })
    mount()
    await approveRow()
    expect(await screen.findByText('This submission was already decided.')).toBeTruthy()
    await expectRefreshed(h.refresh, 1)
  })

  // R3-B1: the page could not read the row's revision (rev null). Failure caught: the approval was sent WITHOUT expectedRev, so a renewal rejected and
  // reopened after the page loaded was approved with no refresh. Single and bulk both stop before any call.
  it('a waiting row whose revision could not be read is not approved, single or bulk: a refresh message and no call', async () => {
    render(
      <RenewalsQueueClient
        pending={[{ ...base, rev: null } as never]} decided={[rejectedRow as never]} decidedTotal={1} decidedPage={0} decidedPageSize={10}
        decidedPageSizeOptions={[10, 25]} decidedSort={null as never} canEdit nowMs={Date.parse('2026-11-05T00:00:00Z')} today="2026-11-05"
      />,
    )
    await approveRow()
    expect(await screen.findByText(/version could not be read.*Refresh the page/)).toBeTruthy()
    bulkApprove()
    expect(h.approve).not.toHaveBeenCalled()
    expect(h.bulk).not.toHaveBeenCalled()
  })

  it('a returned reject error refreshes nothing when nothing is owed', async () => {
    h.reject.mockResolvedValue({ error: 'Not allowed.' })
    mount()
    await rejectRow()
    expect(await screen.findByText('Not allowed.')).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })

  it('rejection -> unreachable -> a returned reject error: the owed refresh runs once', async () => {
    ping.setReachable(false)
    h.approve.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    mount()
    await approveRow()
    expect(await screen.findByText(WRITES[0].text)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    ping.setReachable(true)
    h.reject.mockResolvedValueOnce({ error: 'Not allowed.' })
    await rejectRow()
    expect(await screen.findByText('Not allowed.')).toBeTruthy()
    await expectRefreshed(h.refresh, 1)
  })
})

describe('RenewalsQueueClient: scan view / download are reads', () => {
  const READ_FAILED = "Couldn't load the scan — reload and try again."

  it('a rejected view shows the read-failure wording, never the exception, and refreshes nothing', async () => {
    h.signed.mockRejectedValue(new Error('boom: internal detail'))
    mount()
    fireEvent.click(screen.getAllByRole('button', { name: 'View' })[0])
    expect(await screen.findByText(READ_FAILED)).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    await expectNotRefreshed(h.refresh)
  })

  it('a rejected download shows the read-failure wording and refreshes nothing', async () => {
    h.signed.mockRejectedValue(new TypeError('Failed to fetch'))
    mount()
    fireEvent.click(screen.getAllByRole('button', { name: 'Download' })[0])
    expect(await screen.findByText(READ_FAILED)).toBeTruthy()
    await expectNotRefreshed(h.refresh)
  })

  it.each(SIGNED_OUT)('signed out (%s): the signed-out note', async (_n, make) => {
    h.signed.mockRejectedValue(make())
    mount()
    fireEvent.click(screen.getAllByRole('button', { name: 'View' })[0])
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
  })
})
