import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { analyzeFile } from '@/__tests__/helpers/action-calls'

// SiteEmailEditor passes { revalidate: false } to patchDetachmentFields and router.refresh()es
// itself: one render per click. A returned { error } is a single-row failure that wrote nothing
// (no refresh); a rejection may follow a committed write, so it repaints once.
const { patch, update, refresh, breadcrumb } = vi.hoisted(() => ({
  patch: vi.fn(),
  update: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({ updateClientCiEmails: update }))
vi.mock('@/app/dashboard/admin/clients/detachments/maintenance/data-completeness/actions', () => ({
  patchDetachmentFields: patch,
}))

import { ClientEmailEditor, SiteEmailEditor } from '../CoverageEditors'
import type { ClientCoverageRow, SiteCoverageRow } from '@/lib/reports/ci-coverage'

const ROW: SiteCoverageRow = {
  id: 'det-1', name: 'Alpha', status: 'operational', clientId: 'c1', clientName: 'Acme',
  ownRecipients: [], inherited: false, effectiveRecipients: [], detachmentEmail: null,
  incidents: 0, lastIncidentAt: null, toReachable: false,
}
const CLIENT_ROW: ClientCoverageRow = {
  id: 'c1', name: 'Acme', covered: false, recipients: [], cc: [], bcc: [], invalid: [],
  activeSites: 2, uncoveredSites: 2, sitesWithOwnList: 0, incidents: 0, incidentsAtUncovered: 0, lastIncidentAt: null,
}
const CLIENT_MSG = 'Save failed — check your connection and try again. The emails may already be saved.'
const MSG = 'Save failed — check your connection and try again. The email may already be saved.'
const saveBtn = () => screen.getByRole('button', { name: 'Save' })

beforeEach(() => { vi.resetAllMocks() })

function renderEditor() {
  const { container } = render(<SiteEmailEditor row={ROW} canWrite />)
  fireEvent.change(container.querySelector('input[type="email"]')!, { target: { value: 'site@x.ph' } })
}
async function clickSave() {
  fireEvent.click(saveBtn())
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1))
  expect(patch).toHaveBeenCalledWith('det-1', { email: 'site@x.ph' }, { revalidate: false })
}
const settled = () => waitFor(() => expect(saveBtn()).toBeEnabled())

// The recovery refresh probes /api/public/ping first (useSafeRefresh): the server answers unless a test flips it.
let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('SiteEmailEditor — one render per save', () => {
  it('success: passes { revalidate: false }, shows Saved, refresh x1', async () => {
    patch.mockResolvedValue({ ok: true })
    renderEditor()
    await clickSave()
    await screen.findByText('Saved ✓')
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('returned { error }: message shown, refresh x0', async () => {
    patch.mockResolvedValue({ error: 'Not a valid email' })
    renderEditor()
    await clickSave()
    await screen.findByText('Not a valid email')
    await settled()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByText('Saved ✓')).toBeNull()
  })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, button re-enabled', async () => {
    patch.mockRejectedValue(new Error('socket hang up'))
    renderEditor()
    await clickSave()
    await screen.findByText(MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'ci-email-coverage:save')
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('server unreachable (rejects, ping fails): no refresh, connection toast shown, the fixed text stays', async () => {
    ping.setReachable(false)
    patch.mockRejectedValue(new Error('socket hang up'))
    renderEditor()
    await clickSave()
    await screen.findByText(MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'ci-email-coverage:save')
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything())
  })
})

// ClientEmailEditor: updateClientCiEmails no longer revalidates (/companies is dynamic and the
// refresh clears the router cache), so the editor's router.refresh() is the one render. Rule S:
// success x1; returned { error } x0 (single UPDATE, nothing written); a rejection may follow a
// committed write -> fixed message, breadcrumb, x1; no raw exception text.
describe('ClientEmailEditor — one render per save', () => {
  function renderClient() {
    render(<ClientEmailEditor row={CLIENT_ROW} canWrite />)
    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'a@x.ph' } })
  }
  async function clickClientSave() {
    fireEvent.click(saveBtn())
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1))
    expect(update).toHaveBeenCalledWith('c1', { recipients: 'a@x.ph', cc: '', bcc: '' })
  }

  it('success: shows Saved, refresh x1', async () => {
    update.mockResolvedValue({ ok: true })
    renderClient()
    await clickClientSave()
    await screen.findByText('Saved ✓')
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('returned { error }: message shown, refresh x0', async () => {
    update.mockResolvedValue({ error: '1 invalid recipient address(es): nope' })
    renderClient()
    await clickClientSave()
    await screen.findByText('1 invalid recipient address(es): nope')
    await settled()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.queryByText('Saved ✓')).toBeNull()
  })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, button re-enabled and usable again', async () => {
    update.mockRejectedValue(new Error('socket hang up'))
    renderClient()
    await clickClientSave()
    await screen.findByText(CLIENT_MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'ci-email-coverage:save-client')
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // busy reset in finally: a second save goes through
    update.mockResolvedValue({ ok: true })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2))
  })

  it('server unreachable (rejects, ping fails): no refresh, connection toast shown, the fixed text stays', async () => {
    ping.setReachable(false)
    update.mockRejectedValue(new Error('socket hang up'))
    renderClient()
    await clickClientSave()
    await screen.findByText(CLIENT_MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'ci-email-coverage:save-client')
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything())
    // busy reset in finally: a second save goes through
    update.mockResolvedValue({ ok: true })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(update).toHaveBeenCalledTimes(2))
  })
})

// The refresh above is only the single render if the action does NOT also revalidate. Pin the
// call shape structurally so a regex-proof edit (comment, rename, spread) cannot drop the flag.
describe('CoverageEditors.tsx — patchDetachmentFields call sites', () => {
  it('every call or by-reference use passes an inline { revalidate: false }', () => {
    const m = analyzeFile('app/dashboard/admin/reports/ci-email-coverage/CoverageEditors.tsx')
    const calls = m.actions.flatMap((a) => m.callsTo(a, 'patchDetachmentFields'))
    expect(calls.length).toBeGreaterThan(0)
    for (const c of calls) expect(c.revalidateFalse).toBe(true)
  })
})
