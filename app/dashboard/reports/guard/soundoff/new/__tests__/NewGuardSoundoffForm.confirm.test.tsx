import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))

const deleteGuardSoundoff = vi.fn()
vi.mock('../../actions', () => ({
  deleteGuardSoundoff: (...a: unknown[]) => deleteGuardSoundoff(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh }),
  useSearchParams: () => new URLSearchParams(),
}))
// Run the form's own online submit directly (no offline queue / IndexedDB).
vi.mock('@/lib/offline/submit-with-offline-fallback', () => ({
  submitWithOfflineFallback: async (opts: { online: () => Promise<void> }) => { await opts.online(); return { queued: false } },
}))
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => true, useOnlineStatus: () => true }))
vi.mock('@/lib/offline/identity', () => ({
  getAdmittedIdentity: vi.fn().mockResolvedValue(null),
  readPrescribedMap: () => null,
}))
vi.mock('@/lib/use-is-super-admin', () => ({ useIsSuperAdmin: () => true }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({
  useSubmitTelemetry: () => () => ({ set: vi.fn(), flush: vi.fn() }),
}))
vi.mock('@/lib/forms/use-controlled-draft', () => ({
  useControlledDraft: () => ({ restored: null, restoredAt: null, clear: vi.fn() }),
}))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
// A plain text input stands in for the picker: it is the "typed value" Cancel must keep.
vi.mock('@/components/reports/DetachmentPicker', () => ({
  default: ({ name, selectedId, onChange }: { name: string; selectedId: string; onChange: (id: string) => void }) => (
    <input aria-label="Detachment" name={name} value={selectedId} onChange={(e) => onChange(e.target.value)} />
  ),
}))

import NewGuardSoundoffForm from '../NewGuardSoundoffForm'

const NEW_URL = '/dashboard/reports/guard/soundoff/new?flash=deleted'
const DUP = { id: 'dup-1', type: 'day_off', shift: null, submitted_at: '2026-10-05T01:00:00Z' }
const action = vi.fn()

// Fill the form (typed values that must survive a Cancel), submit, and land on the duplicate panel.
async function renderWithDuplicate() {
  const { container } = render(
    <NewGuardSoundoffForm
      action={action}
      openStartTime={null}
      staleStartLabel={null}
      detachments={[]}
      defaultDetachmentId={null}
      userId="u1"
      nowMs={Date.parse('2026-10-06T04:00:00Z')}
    />,
  )
  fireEvent.click(screen.getByLabelText('Day-Off'))
  fireEvent.change(await screen.findByLabelText('Detachment'), { target: { value: 'typed-store' } })
  fireEvent.submit(container.querySelector('form')!)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete & refile' }))
  return container
}
const refileBtn = () => screen.getByRole('button', { name: /Delete & refile|Deleting…/ })

beforeEach(() => {
  action.mockResolvedValue({ duplicate: DUP })
  deleteGuardSoundoff.mockRejectedValue(nextRedirect())   // success arrives as a redirect rejection
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('NewGuardSoundoffForm "Delete & refile" confirmation', () => {
  it('opens an in-app alertdialog (Trash copy, not "cannot be undone"), never window.confirm, and does nothing yet', async () => {
    await renderWithDuplicate()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete the existing sound-off?')
    expect(dlg).toHaveTextContent('It moves to Trash — a super-admin can restore it.')
    expect(dlg).not.toHaveTextContent('cannot be undone')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteGuardSoundoff).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and keeps everything typed in the form', async () => {
    await renderWithDuplicate()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteGuardSoundoff).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Detachment')).toHaveValue('typed-store')
    expect(screen.getByLabelText('Day-Off')).toBeChecked()
    expect(screen.getByText('You already filed a sound-off for this today.')).toBeInTheDocument()
  })

  it('Confirm deletes the duplicate once and, on the success redirect, stays quiet (no toast) and closes', async () => {
    await renderWithDuplicate()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteGuardSoundoff).toHaveBeenCalledTimes(1))
    expect(deleteGuardSoundoff).toHaveBeenCalledWith('dup-1', NEW_URL)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<never>()
    deleteGuardSoundoff.mockReturnValueOnce(slow.promise)
    await renderWithDuplicate()
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(deleteGuardSoundoff).toHaveBeenCalledTimes(1)
    slow.reject(nextRedirect())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, clears the stale duplicate warning, keeps the typed form, and a re-submit then a retry works', async () => {
    deleteGuardSoundoff.mockRejectedValueOnce(new Error('You do not have permission to delete this sound-off.'))
    const container = await renderWithDuplicate()
    expect(screen.getByText('You already filed a sound-off for this today.')).toBeInTheDocument()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    expect(toast.error).not.toHaveBeenCalledWith('You do not have permission to delete this sound-off.')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'guard-soundoff:delete-duplicate')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // The warning was local state a refresh cannot repaint: it is dropped, the typed values stay.
    expect(screen.queryByText('You already filed a sound-off for this today.')).toBeNull()
    expect(screen.getByLabelText('Detachment')).toHaveValue('typed-store')
    expect(refresh).not.toHaveBeenCalled()
    // The next submit re-runs the server's duplicate check, which (here) still finds the row.
    fireEvent.submit(container.querySelector('form')!)
    await screen.findByText('You already filed a sound-off for this today.')
    await clickWhenEnabled(refileBtn)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(deleteGuardSoundoff).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a production-redacted server error (digest, no real message) gets the same fixed sentence and also clears the warning', async () => {
    deleteGuardSoundoff.mockRejectedValueOnce(Object.assign(
      new Error('An error occurred in the Server Components render. The specific message is omitted in production builds.'),
      { digest: '1234567890' }))
    await renderWithDuplicate()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.')
    expect(screen.queryByText('You already filed a sound-off for this today.')).toBeNull()
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    deleteGuardSoundoff.mockRejectedValueOnce('boom')
    await renderWithDuplicate()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
  })
})
