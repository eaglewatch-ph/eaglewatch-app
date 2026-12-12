import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

// updateIncidentStatus / resendIncidentEmailToLastRecipients / reassignIncidents no
// longer revalidatePath — this page's router.refresh() is the ONLY repaint, so it
// must fire exactly once on every path where the action may already have written:
// success, an { error } returned after the email went out / a chunk committed, and a
// rejection (lost response) after earlier work.
const { updateStatus, resendLast, resendForm, reassign, setAudience, refresh, push, toast, statusRef, resendRef } = vi.hoisted(() => ({
  resendForm: vi.fn(),
  resendRef: { action: null as null | ((prev: object, fd: FormData) => Promise<unknown>) },
  setAudience: vi.fn(),
  updateStatus: vi.fn(),
  resendLast: vi.fn(),
  reassign: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() },
  statusRef: { action: null as null | ((prev: object, fd: FormData) => Promise<unknown>) },
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push }) }))
vi.mock('sonner', () => ({ toast }))
vi.mock('../../actions', () => ({
  updateSACriticalIncident: vi.fn(),
  updateIncidentStatus: updateStatus,
  resendIncidentEmail: resendForm,
  resendIncidentEmailToLastRecipients: resendLast,
  reassignIncidents: reassign,
  getIncidentDeliveryStatus: vi.fn().mockResolvedValue({}),
}))
vi.mock('../../assign-actions', () => ({ assignIncident: vi.fn(), setIncidentSharedAudience: setAudience }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteIncidents: vi.fn() }))
vi.mock('@/components/reports/StatusActions', () => ({
  default: (p: { action: (prev: object, fd: FormData) => Promise<unknown> }) => { statusRef.action = p.action; return <div data-testid="status-actions" /> },
}))
vi.mock('@/components/admin/bulk/ReassignDialog', () => ({
  default: (p: { onConfirm: (r: { detachmentId?: string }) => Promise<void> }) => (
    <button type="button" onClick={() => { void p.onConfirm({ detachmentId: 'd1' }) }}>confirm-reassign</button>
  ),
}))
vi.mock('@/components/reports/ResendEmailForm', () => ({
  default: (p: { action: (prev: object, fd: FormData) => Promise<unknown> }) => { resendRef.action = p.action; return <div data-testid="resend-form" /> },
}))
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
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

const incident = {
  id: 'inc-1', incident_ref: 'CI-1', status: 'email_sent', risk_category: 'red', incident_type: 'theft',
  incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', last_emailed_at: '2026-09-02T02:00:00Z',
  last_email_recipients: { to: ['a@x.com'] }, narrative_rev: 0, cctv_requested: false, cctv_given_to_police: false,
  assigned_to: null, owner: null, reviewer_notes: null, detachments: { name: 'Site A' }, security_assistants: { full_name: 'SA One' },
}

function renderDetail() {
  const props = {
        incident, photoUrls: [], videoUrls: [], cctvFormUrl: null, canEdit: false, canResolve: true, isAdmin: true, isSa: false,
        notificationEmails: '', notificationCc: '', notificationBcc: '', alwaysToRecipients: [], clientRecipients: [],
        lastEmailedByName: null, lastEmailError: null, userId: 'u1', assignableUsers: [], uirsBefore: { hidden: true },
        nowMs: Date.parse('2026-09-10T00:00:00Z'),
  } as unknown as React.ComponentProps<typeof CriticalIncidentDetail>
  return render(<CriticalIncidentDetail {...props} />)
}

beforeEach(() => { vi.clearAllMocks(); stubPing(); statusRef.action = null; resendRef.action = null })
afterEach(() => { resetSafeRefresh() })

describe('CriticalIncidentDetail status wrapper (StatusActions action)', () => {
  const fd = () => { const f = new FormData(); f.set('new_status', 'email_sent'); return f }

  it('success: refreshes once and forwards (incident.id, prev, fd)', async () => {
    updateStatus.mockResolvedValueOnce({ success: true })
    renderDetail()
    const f = fd()
    const prev = { marker: 1 }
    let res: unknown
    await act(async () => { res = await statusRef.action!(prev, f) })
    expect(updateStatus).toHaveBeenCalledWith('inc-1', prev, f)
    expect(res).toEqual({ success: true })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error } (email may already be sent): still refreshes once and returns the error', async () => {
    updateStatus.mockResolvedValueOnce({ error: 'flip failed' })
    renderDetail()
    let res: unknown
    await act(async () => { res = await statusRef.action!({}, fd()) })
    expect(res).toEqual({ error: 'flip failed' })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejection: does not escape, returns an error state, refreshes once', async () => {
    updateStatus.mockRejectedValueOnce(new Error('network'))
    renderDetail()
    let res: unknown
    await act(async () => { res = await statusRef.action!({}, fd()) })
    expect(res).toEqual({ error: 'Status change failed — check your connection and try again.' })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejection with the server unreachable: no refresh, the connection toast shows, the error state is returned', async () => {
    stubPing({ reachable: false })
    updateStatus.mockRejectedValueOnce(new Error('network'))
    renderDetail()
    let res: unknown
    await act(async () => { res = await statusRef.action!({}, fd()) })
    expect(res).toEqual({ error: 'Status change failed — check your connection and try again.' })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// The Resend Email FORM (useActionState) feeds resendIncidentEmail, which has no revalidatePath and
// writes notification_settings + last_emailed_*: the page's server-rendered "Last emailed" info is
// stale until a router.refresh(). One refresh on every settled call that may have written; none for
// a pre-write refusal; and a rejection must come back as an error STATE (thrown, it would reach the
// error boundary and replace the page).
describe('CriticalIncidentDetail resend form wrapper (ResendEmailForm action)', () => {
  const fd = () => { const f = new FormData(); f.set('notification_emails', 'a@x.com'); return f }
  const MSG = 'Resend failed — check your connection and try again. The email may already have been sent.'

  it('success: refreshes once and forwards (incident.id, prev, fd)', async () => {
    resendForm.mockResolvedValueOnce({ success: true })
    renderDetail()
    const f = fd(); const prev = { marker: 1 }
    let res: unknown
    await act(async () => { res = await resendRef.action!(prev, f) })
    expect(resendForm).toHaveBeenCalledWith('inc-1', prev, f)
    expect(res).toEqual({ success: true })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('success with emailError: refreshes once (last_emailed_* were written)', async () => {
    resendForm.mockResolvedValueOnce({ success: true, emailError: 'mailbox full' })
    renderDetail()
    let res: unknown
    await act(async () => { res = await resendRef.action!({}, fd()) })
    expect(res).toEqual({ success: true, emailError: 'mailbox full' })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error } from a gate before any write: no refresh', async () => {
    resendForm.mockResolvedValueOnce({ error: 'Admin access required.' })
    renderDetail()
    let res: unknown
    await act(async () => { res = await resendRef.action!({}, fd()) })
    expect(res).toEqual({ error: 'Admin access required.' })
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned { error, wrote } after the settings upsert: refreshes once', async () => {
    resendForm.mockResolvedValueOnce({ error: 'Incident not found.', wrote: true })
    renderDetail()
    await act(async () => { await resendRef.action!({}, fd()) })
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejection: does not escape, returns the error state, refreshes once', async () => {
    resendForm.mockRejectedValueOnce(new Error('network'))
    renderDetail()
    let res: unknown
    await act(async () => { res = await resendRef.action!({}, fd()) })
    expect(res).toEqual({ error: MSG })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('CriticalIncidentDetail reassign confirm', () => {
  const confirmBtn = () => screen.getByRole('button', { name: 'confirm-reassign' })

  it('fully applied: success toast, one refresh', async () => {
    reassign.mockResolvedValueOnce({ updated: 1, skipped: 0, updatedIds: ['inc-1'] })
    renderDetail()
    fireEvent.click(confirmBtn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(reassign).toHaveBeenCalledWith(['inc-1'], { detachmentId: 'd1' })
    expect(toast.success).toHaveBeenCalledWith('Reassigned')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('refused before any write ({ updated: 0, error }): error toast, no refresh', async () => {
    reassign.mockResolvedValueOnce({ updated: 0, skipped: 0, updatedIds: [], error: 'x' })
    renderDetail()
    fireEvent.click(confirmBtn())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('x'))
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('partly applied ({ updated: 1, error }): error toast, no success toast, ONE refresh', async () => {
    reassign.mockResolvedValueOnce({ updated: 1, skipped: 0, updatedIds: ['inc-1'], error: 'chunk 2 failed' })
    renderDetail()
    fireEvent.click(confirmBtn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('chunk 2 failed')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('rejection (a chunk may have committed): error toast and ONE refresh', async () => {
    reassign.mockRejectedValueOnce(new Error('network'))
    renderDetail()
    fireEvent.click(confirmBtn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('Reassign failed — check your connection and try again. Some changes may already be applied.')
    expect(toast.success).not.toHaveBeenCalled()
  })
})

describe('CriticalIncidentDetail "Resend to these same recipients"', () => {
  const btn = () => screen.getByRole('button', { name: /Resend to these same recipients|Resending/ })

  it('success: success toast, one refresh', async () => {
    resendLast.mockResolvedValueOnce({ success: true, to: ['a@x.com'] })
    renderDetail()
    fireEvent.click(btn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).toHaveBeenCalledWith('Resent to 1 recipient(s)')
  })

  it('returned { error }: error toast, one refresh', async () => {
    resendLast.mockResolvedValueOnce({ error: 'The previous recipient list is empty.' })
    renderDetail()
    fireEvent.click(btn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('The previous recipient list is empty.')
  })

  it('rejection (the send may have gone out): error toast, one refresh, button released', async () => {
    resendLast.mockRejectedValueOnce(new Error('network'))
    renderDetail()
    fireEvent.click(btn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(btn()).toBeEnabled())
    expect(btn()).toHaveTextContent('Resend to these same recipients')
  })
})

describe('CriticalIncidentDetail "Share with staff" (handleSetAudience)', () => {
  const select = () => screen.getByRole('combobox', { name: 'Share with staff' })
  const pick = (v: string) => fireEvent.change(select(), { target: { value: v } })
  // Sharing asks first in the in-app dialog (Share confirms) — never window.confirm.
  const confirmShare = async () => fireEvent.click((await dialogBtn('Share')))

  beforeEach(() => { vi.stubGlobal('confirm', () => true) })
  afterEach(() => { vi.unstubAllGlobals() })

  it('ok (share): calls the action with (id, tier), success toast, ONE refresh', async () => {
    setAudience.mockResolvedValueOnce({ ok: true })
    renderDetail()
    pick('admins_sa')
    await confirmShare()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(setAudience).toHaveBeenCalledWith('inc-1', 'admins_sa')
    expect(toast.success).toHaveBeenCalledWith('Shared: Admins and SAs')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('ok (share) with the server unreachable: no refresh, but the select shows the saved audience (the page keeps its old props)', async () => {
    stubPing({ reachable: false })
    setAudience.mockResolvedValueOnce({ ok: true })
    renderDetail()
    pick('admins_sa')
    await confirmShare()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Shared: Admins and SAs'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect((select() as HTMLSelectElement).value).toBe('admins_sa')
  })

  it('a fresh payload that says not shared replaces the painted audience even when its value equals the old props', async () => {
    stubPing({ reachable: false })
    setAudience.mockResolvedValueOnce({ ok: true })
    const { rerender } = renderDetail()
    pick('admins_sa')
    await confirmShare()
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Shared: Admins and SAs'))
    await settleProbes()
    expect((select() as HTMLSelectElement).value).toBe('admins_sa')
    // Someone else stopped sharing before the retry landed: the server's copy is null again (a new object, same audience as the stale props).
    rerender(<CriticalIncidentDetail {...({ incident: { ...incident }, photoUrls: [], videoUrls: [], cctvFormUrl: null, canEdit: false, canResolve: true, isAdmin: true, isSa: false, notificationEmails: '', notificationCc: '', notificationBcc: '', alwaysToRecipients: [], clientRecipients: [], lastEmailedByName: null, lastEmailError: null, userId: 'u1', assignableUsers: [], uirsBefore: { hidden: true }, nowMs: Date.parse('2026-09-10T00:00:00Z') } as unknown as React.ComponentProps<typeof CriticalIncidentDetail>)} />)
    await waitFor(() => expect((select() as HTMLSelectElement).value).toBe(''))
    expect(screen.queryByText(/^Shared:/)).toBeNull()
  })

  it('ok (stop sharing): no confirm needed, calls the action with null, ONE refresh', async () => {
    const confirmSpy = vi.fn(() => true)
    vi.stubGlobal('confirm', confirmSpy)
    setAudience.mockResolvedValueOnce({ ok: true })
    const { rerender } = renderDetail()
    // Start from a shared incident so "Not shared" is a real change.
    rerender(<CriticalIncidentDetail {...({ incident: { ...incident, shared_audience: 'admins_sa' }, photoUrls: [], videoUrls: [], cctvFormUrl: null, canEdit: false, canResolve: true, isAdmin: true, isSa: false, notificationEmails: '', notificationCc: '', notificationBcc: '', alwaysToRecipients: [], clientRecipients: [], lastEmailedByName: null, lastEmailError: null, userId: 'u1', assignableUsers: [], uirsBefore: { hidden: true }, nowMs: Date.parse('2026-09-10T00:00:00Z') } as unknown as React.ComponentProps<typeof CriticalIncidentDetail>)} />)
    pick('')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(setAudience).toHaveBeenCalledWith('inc-1', null)
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith('Stopped sharing with staff')
  })

  it('Cancel in the dialog: nothing is called, no refresh', async () => {
    renderDetail()
    pick('admins_sa')
    fireEvent.click((await dialogBtn('Cancel')))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await act(async () => { await Promise.resolve() })
    expect(setAudience).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('returned { error } (refused before any write): error toast, no refresh', async () => {
    setAudience.mockResolvedValueOnce({ error: 'Only an admin can share a case with staff.' })
    renderDetail()
    pick('admins_sa')
    await confirmShare()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Only an admin can share a case with staff.'))
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('rejection (the single write may have landed): short error toast, ONE refresh, select released', async () => {
    setAudience.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderDetail()
    pick('admins_sa')
    await confirmShare()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('Sharing change failed — check your connection and try again.')
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(select()).toBeEnabled())
  })
})
