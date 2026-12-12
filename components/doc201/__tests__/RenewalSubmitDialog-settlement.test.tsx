import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { useState } from 'react'

// RenewalSubmitDialog.onSubmit: a lost response must never delete a scan a saved renewal points at.
//  - upload { error } / throw: the scan was never referenced -> message, x0
//  - submit { error } WITHOUT submissionMayExist (precedes the insert / follows a verified rollback):
//    delete the scan, message, x0
//  - submit { error, submissionMayExist }: the row may survive -> keep the scan, message + "may already
//    be submitted", refresh x1
//  - submit REJECTS (outcome unknown, may be committed): keep the scan, PR B message + breadcrumb, x1
//  - success: dialog is the one refresh owner (onSubmitted never refreshes)
// Exercised through all three mounts' submitAction (supervisor portal default, My Documents, EmployeeProfile).
const { refresh, breadcrumb, upload, remove, portalSubmit, mySubmit, profileSubmit } = vi.hoisted(() => ({
  refresh: vi.fn(), breadcrumb: vi.fn(), upload: vi.fn(), remove: vi.fn(),
  portalSubmit: vi.fn(), mySubmit: vi.fn(), profileSubmit: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ storage: { from: () => ({ upload, remove }) } }) }))
vi.mock('@/lib/employees/document-types', () => ({ listDocumentTypes: () => Promise.resolve([]) }))
vi.mock('@/app/dashboard/supervisors-portal/expiring-files/actions', () => ({ submitDoc201Renewal: portalSubmit, loadRenewalAddress: vi.fn() }))

import RenewalSubmitDialog, { type RenewalActions, type RenewalSubmitFn, type RenewalTarget } from '../RenewalSubmitDialog'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'

const TARGET: RenewalTarget = { guardId: 'g-1', guardName: 'Juan Dela Cruz', docKey: 'neuro_psych', currentExpiry: null }
const SCAN_IN_USE = 'That file is already attached to another submission — choose the file again.'
const REJECT_MSG = 'Submit failed — check your connection and try again. The renewal may already be submitted.'
const submitBtn = () => screen.getByRole('button', { name: /Submit for verification|Uploading…|Submitting…/ })

// The three mounts. `default` passes no submitAction (ExpiringFilesView); the others pass their own.
const MOUNTS: { name: string; action: ReturnType<typeof vi.fn>; props: (onSubmitted: () => void) => { actions?: RenewalActions; onSubmitted?: () => void } }[] = [
  { name: 'supervisor portal (default submitDoc201Renewal)', action: portalSubmit, props: () => ({}) },
  { name: 'My Documents (submitMyDoc201Renewal + onSubmitted banner)', action: mySubmit, props: (onSubmitted) => ({ actions: { submit: mySubmit as unknown as RenewalSubmitFn, loadAddress: vi.fn() }, onSubmitted }) },
  { name: 'EmployeeProfile (submitProfileDoc201Renewal)', action: profileSubmit, props: () => ({ actions: { submit: profileSubmit as unknown as RenewalSubmitFn, loadAddress: vi.fn() } }) },
]

function Harness({ extra, onClose }: { extra: object; onClose: () => void }) {
  const [target, setTarget] = useState<RenewalTarget | null>(TARGET)
  return <RenewalSubmitDialog target={target} onClose={() => { onClose(); setTarget(null) }} {...extra} />
}

async function fillAndSubmit(onClose = vi.fn(), extra: object = {}) {
  const { container } = render(<Harness extra={extra} onClose={onClose} />)
  const file = new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' })
  const fileInput = container.ownerDocument.querySelectorAll('input[type="file"]')
  fireEvent.change(fileInput[1], { target: { files: [file] } })
  fireEvent.change(await screen.findByLabelText('New expiry date'), { target: { value: addDaysPHT(todayPHT(), 200) } })
  await screen.findByText('scan.pdf')
  await waitFor(() => expect(submitBtn()).toBeEnabled())
  fireEvent.click(submitBtn())
  return onClose
}
const settled = () => waitFor(() => expect(submitBtn()).toBeEnabled())

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => {
  vi.resetAllMocks()
  ping = stubPing()
  upload.mockResolvedValue({ error: null })
  remove.mockResolvedValue({ error: null })
})

describe.each(MOUNTS)('RenewalSubmitDialog via $name', ({ action, props }) => {
  const OK = { ok: true, submissionId: 'sub-1' }
  const lastCall = () => action.mock.calls[0][0]

  it('success: refresh x1 (dialog owns it), closes, onSubmitted once, scan kept', async () => {
    action.mockResolvedValue(OK)
    const onSubmitted = vi.fn()
    const onClose = await fillAndSubmit(vi.fn(), props(onSubmitted))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(lastCall()).toMatchObject({ employeeId: 'g-1', docKey: 'neuro_psych', fileName: 'scan.pdf' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(remove).not.toHaveBeenCalled()
    if (props(onSubmitted).onSubmitted) expect(onSubmitted).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('submit { error, submissionMayExist } with the server unreachable: no refresh (a bare one would reload the page and drop the form), the connection toast shows', async () => {
    ping.setReachable(false)
    action.mockResolvedValue({ error: 'Could not save the submission. Please try again.', submissionMayExist: true })
    await fillAndSubmit(vi.fn(), props(vi.fn()))
    await screen.findByText('Could not save the submission. Please try again. The renewal may already be submitted.')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('submit { error } without the flag: scan KEPT (a twin request may own it; the 48h sweeper cleans an orphan), message, refresh x0, retry enabled', async () => {
    action.mockResolvedValue({ error: 'A renewal for this document is already awaiting review.' })
    await fillAndSubmit(vi.fn(), props(vi.fn()))
    await screen.findByText('A renewal for this document is already awaiting review.')
    await settled()
    expect(action).toHaveBeenCalledTimes(1)
    expect(remove).not.toHaveBeenCalled()
    expect(screen.queryByText(/may already be submitted/)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('submit { error, submissionMayExist }: scan KEPT, message + "may already be submitted", refresh x1', async () => {
    action.mockResolvedValue({ error: 'Could not save the submission. Please try again.', submissionMayExist: true })
    await fillAndSubmit(vi.fn(), props(vi.fn()))
    await screen.findByText('Could not save the submission. Please try again. The renewal may already be submitted.')
    await settled()
    expect(action).toHaveBeenCalledTimes(1)
    expect(remove).not.toHaveBeenCalled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('reused scan path refused by the server ({ error, submissionMayExist, scanInUse }): scan KEPT, tells the guard to choose the file again, refresh x1', async () => {
    action.mockResolvedValue({ error: SCAN_IN_USE, submissionMayExist: true, scanInUse: true })
    await fillAndSubmit(vi.fn(), props(vi.fn()))
    await screen.findByText(SCAN_IN_USE)
    await settled()
    expect(screen.queryByText(/may already be submitted/)).toBeNull()
    expect(remove).not.toHaveBeenCalled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('stale-scan refusal (keep-scan flags, message shown verbatim): scan KEPT, no "may already be submitted", refresh x1', async () => {
    const STALE = 'This scan was uploaded too long ago — please upload it again.'
    action.mockResolvedValue({ error: STALE, submissionMayExist: true, scanInUse: true })
    await fillAndSubmit(vi.fn(), props(vi.fn()))
    await screen.findByText(STALE)
    await settled()
    expect(screen.queryByText(/may already be submitted/)).toBeNull()
    expect(remove).not.toHaveBeenCalled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('the flag, not the message text, decides: the same text without scanInUse still gets the generic suffix', async () => {
    action.mockResolvedValue({ error: SCAN_IN_USE, submissionMayExist: true })
    await fillAndSubmit(vi.fn(), props(vi.fn()))
    await screen.findByText(SCAN_IN_USE + ' The renewal may already be submitted.')
    await settled()
    expect(remove).not.toHaveBeenCalled()
  })

  it('committed-but-rejected (lost response): scan KEPT, PR B message, no raw text, breadcrumb, refresh x1', async () => {
    action.mockRejectedValue(new Error('socket hang up'))
    await fillAndSubmit(vi.fn(), props(vi.fn()))
    await screen.findByText(REJECT_MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'doc201:renewal-submit')
    await settled()
    expect(action).toHaveBeenCalledTimes(1)
    expect(remove).not.toHaveBeenCalled()
    // The dialog stays open with the typed form: the repaint is owed to the close, never under it.
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('committed-but-rejected with the server unreachable: no refresh on close, the connection toast shows', async () => {
    ping.setReachable(false)
    action.mockRejectedValue(new Error('socket hang up'))
    await fillAndSubmit(vi.fn(), props(vi.fn()))
    await screen.findByText(REJECT_MSG)
    await settled()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('upload { error }: message, action never called, nothing deleted, refresh x0', async () => {
    upload.mockResolvedValue({ error: { message: 'nope' } })
    await fillAndSubmit(vi.fn(), props(vi.fn()))
    await screen.findByText('Upload failed — check your signal and try again.')
    await settled()
    expect(action).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('upload throws: message, action never called, partial object cleaned (never referenced), refresh x0, no breadcrumb', async () => {
    upload.mockRejectedValue(new Error('offline'))
    await fillAndSubmit(vi.fn(), props(vi.fn()))
    await screen.findByText('Something went wrong sending the file — check your signal and try again.')
    await settled()
    expect(action).not.toHaveBeenCalled()
    expect(remove).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})
