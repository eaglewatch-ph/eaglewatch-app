import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

const { setAudience, softDelete, refresh, push } = vi.hoisted(() => ({
  setAudience: vi.fn(),
  softDelete: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../../actions', () => ({
  updateSACriticalIncident: vi.fn(),
  updateIncidentStatus: vi.fn(),
  resendIncidentEmail: vi.fn(),
  resendIncidentEmailToLastRecipients: vi.fn(),
  reassignIncidents: vi.fn(),
  getIncidentDeliveryStatus: vi.fn().mockResolvedValue({}),
}))
vi.mock('../../assign-actions', () => ({ assignIncident: vi.fn(), setIncidentSharedAudience: setAudience }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteIncidents: softDelete }))
vi.mock('@/components/reports/StatusActions', () => ({ default: () => null }))
vi.mock('@/components/admin/bulk/ReassignDialog', () => ({ default: () => null }))
vi.mock('@/components/reports/ResendEmailForm', () => ({ default: () => null }))
vi.mock('@/components/reports/AssignOwnerDialog', () => ({ default: () => null }))
vi.mock('@/components/reports/UirsBeforeCard', () => ({ default: () => null }))
vi.mock('@/components/reports/IncidentClassificationSelect', () => ({ default: () => null }))
vi.mock('@/components/reports/RatingSelector', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))
vi.mock('../../CiShareLinkDialog', () => ({ CiShareLinkDialog: () => null }))
vi.mock('../../CiLiveLinkChip', () => ({ CiLiveLinkChip: () => null }))
vi.mock('next/image', () => ({ default: () => null }))

import CriticalIncidentDetail from '../CriticalIncidentDetail'

const LIST = '/dashboard/reports/securityassistant/critical-incident'
const incident = {
  id: 'inc-1', incident_ref: 'CI-1', status: 'email_sent', risk_category: 'red', incident_type: 'theft',
  incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', last_emailed_at: '2026-09-02T02:00:00Z',
  last_email_recipients: { to: ['a@x.com'] }, narrative_rev: 0, cctv_requested: false, cctv_given_to_police: false,
  assigned_to: null, owner: null, reviewer_notes: null, detachments: { name: 'Site A' }, security_assistants: { full_name: 'SA One' },
  shared_audience: null,
}

function renderDetail(over: Record<string, unknown> = {}, inc: Record<string, unknown> = {}) {
  const props = {
    incident: { ...incident, ...inc }, photoUrls: [], videoUrls: [], cctvFormUrl: null, canEdit: false, canResolve: true,
    isAdmin: true, isSa: false, isSuperAdmin: true,
    notificationEmails: '', notificationCc: '', notificationBcc: '', alwaysToRecipients: [], clientRecipients: [],
    lastEmailedByName: null, lastEmailError: null, userId: 'u1', assignableUsers: [], uirsBefore: { hidden: true },
    nowMs: Date.parse('2026-09-10T00:00:00Z'), ...over,
  } as unknown as React.ComponentProps<typeof CriticalIncidentDetail>
  return render(<CriticalIncidentDetail {...props} />)
}


const deleteTrigger = () => screen.getByRole('button', { name: 'Delete' })

beforeEach(() => {
  stubPing()
  softDelete.mockResolvedValue({ ok: true, count: 1 })
  setAudience.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
  window.alert = vi.fn()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('CriticalIncidentDetail delete confirmation', () => {
  const openDelete = async () => fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))

  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    renderDetail()
    await openDelete()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete this critical incident (CI-1)?')
    expect(dlg).toHaveTextContent('It moves to Trash — a super-admin can restore it.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(softDelete).not.toHaveBeenCalled()
  })

  it('omits the ref from the title when the incident has none', async () => {
    renderDetail({}, { incident_ref: null })
    await openDelete()
    expect(await dialog()).toHaveTextContent(/^Delete this critical incident\?/)
  })

  it('Cancel runs nothing', async () => {
    renderDetail()
    await openDelete()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(softDelete).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('Confirm deletes once on this incident, toasts, then navigates to the list', async () => {
    renderDetail()
    await openDelete()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(push).toHaveBeenCalledWith(LIST))
    expect(softDelete).toHaveBeenCalledTimes(1)
    expect(softDelete).toHaveBeenCalledWith(['inc-1'])
    expect(toast.success).toHaveBeenCalledWith('Critical incident moved to Trash')
    expect(toast.success.mock.invocationCallOrder[0]).toBeLessThan(push.mock.invocationCallOrder[0])
    // The action revalidates on success (h21): the push is the only router call.
    expect(refresh).not.toHaveBeenCalled()
    expect(window.alert).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    // Deferred, not never-settling: React entangles async transitions globally.
    const slow = deferred<unknown>()
    softDelete.mockReturnValue(slow.promise)
    renderDetail()
    await openDelete()
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(softDelete).toHaveBeenCalledTimes(1)
    expect(push).not.toHaveBeenCalled()
    slow.resolve({ ok: true, count: 1 })
    await waitFor(() => expect(push).toHaveBeenCalledWith(LIST))
  })

  it('a returned { ok: false } toasts the error, closes, does not navigate, and a retry works', async () => {
    softDelete.mockResolvedValueOnce({ ok: false, error: 'Super-admin only' })
    renderDetail()
    await openDelete()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed: Super-admin only'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(push).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(push).toHaveBeenCalledWith(LIST))
    expect(toast.success).toHaveBeenCalledWith('Critical incident moved to Trash')
  })

  it('a rejected call with the server unreachable does not refresh: the connection toast shows and the fixed sentence stays', async () => {
    stubPing({ reachable: false })
    softDelete.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderDetail()
    await openDelete()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, refreshes once, closes, and a retry works', async () => {
    softDelete.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderDetail()
    await openDelete()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'incident:delete')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(push).not.toHaveBeenCalled()
    await clickWhenEnabled(deleteTrigger)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(push).toHaveBeenCalledWith(LIST))
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    softDelete.mockRejectedValueOnce('boom')
    renderDetail()
    await openDelete()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no navigation by us', async () => {
    softDelete.mockRejectedValueOnce(nextRedirect())
    renderDetail()
    await openDelete()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(softDelete).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('CriticalIncidentDetail "Share with staff" confirmation', () => {
  const select = () => screen.getByRole('combobox', { name: 'Share with staff' }) as HTMLSelectElement
  const pick = (v: string) => fireEvent.change(select(), { target: { value: v } })

  it('opens an in-app alertdialog (never window.confirm) with the audience copy and calls nothing yet', async () => {
    renderDetail()
    pick('admins_sa')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Share this case with admins and sas?')
    expect(dlg).toHaveTextContent('Every admin and Security Assistant will be able to read this case, even if it is not theirs')
    expect(dlg).toHaveTextContent('Use this to publish an example case for training or reference.')
    expect(within(dlg).getByRole('button', { name: 'Share' })).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(setAudience).not.toHaveBeenCalled()
  })

  it('uses the supervisor wording for the wider tier', async () => {
    renderDetail()
    pick('admins_sa_supervisors')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Share this case with admins, sas and supervisors?')
    expect(dlg).toHaveTextContent('Every admin, Security Assistant, and supervisor will be able to read this case')
  })

  it('Cancel runs nothing and the select still shows the server value', async () => {
    renderDetail()
    pick('admins_sa')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(setAudience).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(select().value).toBe('')
  })

  it('Confirm shares with the captured tier once, toasts, refreshes once and closes', async () => {
    renderDetail()
    pick('admins_sa_supervisors')
    fireEvent.click(await dialogBtn('Share'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Shared: Admins, SAs and supervisors'))
    expect(setAudience).toHaveBeenCalledTimes(1)
    expect(setAudience).toHaveBeenCalledWith('inc-1', 'admins_sa_supervisors')
    expect(refresh).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('narrowing to "Not shared" needs no dialog and runs directly', async () => {
    renderDetail({}, { shared_audience: 'admins_sa' })
    pick('')
    await waitFor(() => expect(setAudience).toHaveBeenCalledWith('inc-1', null))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(window.confirm).not.toHaveBeenCalled()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Stopped sharing with staff'))
  })

  it('stays pending on a slow server: Share/Cancel disabled, no second call', async () => {
    const slow = deferred<unknown>()
    setAudience.mockReturnValue(slow.promise)
    renderDetail()
    pick('admins_sa')
    fireEvent.click(await dialogBtn('Share'))
    const pending = await dialogBtn('Sharing…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(setAudience).toHaveBeenCalledTimes(1)
    slow.resolve({ ok: true })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { error } toasts it, closes, no refresh, and a retry works', async () => {
    setAudience.mockResolvedValueOnce({ error: 'Only an admin can share a case with staff.' })
    renderDetail()
    pick('admins_sa')
    fireEvent.click(await dialogBtn('Share'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Only an admin can share a case with staff.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(select()).toBeEnabled())
    pick('admins_sa')
    await clickWhenEnabled(confirmBtn('Share'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Shared: Admins and SAs'))
  })

  it('a rejected call toasts the short error, refreshes once, closes, and a retry works', async () => {
    setAudience.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderDetail()
    pick('admins_sa')
    fireEvent.click(await dialogBtn('Share'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Sharing change failed — check your connection and try again.'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(select()).toBeEnabled())
    pick('admins_sa')
    await clickWhenEnabled(confirmBtn('Share'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Shared: Admins and SAs'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no refresh', async () => {
    setAudience.mockRejectedValueOnce(nextRedirect())
    renderDetail()
    pick('admins_sa')
    fireEvent.click(await dialogBtn('Share'))
    await waitFor(() => expect(setAudience).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
