import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import { useEffect } from 'react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))

const submitSASoundoff = vi.fn()
const deleteSASoundoff = vi.fn()
vi.mock('../../actions', () => ({
  submitSASoundoff: (...a: unknown[]) => submitSASoundoff(...a),
  deleteSASoundoff: (...a: unknown[]) => deleteSASoundoff(...a),
  checkCurrentDutyInspections: vi.fn().mockResolvedValue(1),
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
let online = true
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline: () => online, useOnlineStatus: () => online }))
vi.mock('@/lib/offline/idb', () => ({ idbGetAll: vi.fn().mockResolvedValue([]) }))
vi.mock('@/lib/use-is-super-admin', () => ({ useIsSuperAdmin: () => true }))
vi.mock('@/lib/monitoring/use-submit-telemetry', () => ({
  useSubmitTelemetry: () => () => ({ set: vi.fn(), flush: vi.fn() }),
}))
vi.mock('@/lib/forms/use-controlled-draft', () => ({
  useControlledDraft: () => ({ restored: null, restoredAt: null, clear: vi.fn() }),
}))
vi.mock('@/components/reports/LocationCapture', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => {
  function FakeUploader({ onStateChange }: { onStateChange?: (s: { pending: boolean; hasError: boolean; urls: string[] }) => void }) {
    useEffect(() => { onStateChange?.({ pending: false, hasError: false, urls: ['https://x/photo.jpg'] }) }, [onStateChange])
    return null
  }
  return { default: FakeUploader }
})

import NewSASoundoffForm from '../NewSASoundoffForm'

const NEW_URL = '/dashboard/reports/securityassistant/soundoff/new?flash=deleted'
const DUP = { id: 'dup-1', type: 'start', shift: 'DS', submitted_at: '2026-10-05T01:00:00Z' }

// Fill the form (typed values that must survive a Cancel), submit, and land on the duplicate panel.
async function renderWithDuplicate() {
  const { container } = render(<NewSASoundoffForm cities={['Manila', 'Cebu']} userId="u1" />)
  fireEvent.click(screen.getByLabelText('Start of Duty'))
  fireEvent.click(screen.getByLabelText('Day Shift (DS)'))
  fireEvent.click(screen.getByLabelText('Other (specify)'))
  fireEvent.change(screen.getByPlaceholderText('Type city name…'), { target: { value: 'Baguio' } })
  fireEvent.click(screen.getByLabelText('Cebu'))
  await waitFor(() => expect(container.querySelector('form')).not.toBeNull())
  fireEvent.submit(container.querySelector('form')!)
  fireEvent.click(await screen.findByRole('button', { name: 'Delete & refile' }))
  return container
}
const refileBtn = () => screen.getByRole('button', { name: /Delete & refile|Deleting…/ })

beforeEach(() => {
  submitSASoundoff.mockResolvedValue({ duplicate: DUP })
  deleteSASoundoff.mockRejectedValue(nextRedirect())   // success arrives as a redirect rejection
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks(); online = true })

describe('NewSASoundoffForm "Delete & refile" confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    await renderWithDuplicate()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Delete the existing sound-off?')
    expect(dlg).toHaveTextContent('It moves to Trash — a super-admin can restore it.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(deleteSASoundoff).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and keeps everything typed in the form', async () => {
    await renderWithDuplicate()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(deleteSASoundoff).not.toHaveBeenCalled()
    expect(screen.getByPlaceholderText('Type city name…')).toHaveValue('Baguio')
    expect(screen.getByLabelText('Cebu')).toBeChecked()
    expect(screen.getByLabelText('Start of Duty')).toBeChecked()
    expect(screen.getByLabelText('Day Shift (DS)')).toBeChecked()
    expect(screen.getByText('You already filed a sound-off for this today.')).toBeInTheDocument()
  })

  it('Confirm deletes the duplicate once and, on the success redirect, stays quiet (no toast)', async () => {
    await renderWithDuplicate()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteSASoundoff).toHaveBeenCalledTimes(1))
    expect(deleteSASoundoff).toHaveBeenCalledWith('dup-1', NEW_URL)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.info).not.toHaveBeenCalled()
  })

  it('the payroll-refusal redirect (a different NEXT_REDIRECT) is just as quiet', async () => {
    deleteSASoundoff.mockRejectedValueOnce(Object.assign(new Error('NEXT_REDIRECT'),
      { digest: 'NEXT_REDIRECT;push;/dashboard/reports/securityassistant/soundoff/dup-1?blocked=payroll_submitted;307;' }))
    await renderWithDuplicate()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(deleteSASoundoff).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<never>()
    deleteSASoundoff.mockReturnValueOnce(slow.promise)
    await renderWithDuplicate()
    fireEvent.click(await dialogBtn('Delete'))
    const pending = await dialogBtn('Deleting…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(deleteSASoundoff).toHaveBeenCalledTimes(1)
    slow.reject(nextRedirect())
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, clears the stale duplicate warning, keeps the typed form, and a re-submit then a retry works', async () => {
    deleteSASoundoff.mockRejectedValueOnce(new Error('You do not have permission to delete this sound-off.'))
    const container = await renderWithDuplicate()
    expect(screen.getByText('You already filed a sound-off for this today.')).toBeInTheDocument()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
    expect(toast.error).not.toHaveBeenCalledWith('You do not have permission to delete this sound-off.')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'sa-soundoff:delete-duplicate')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // The warning was local state a refresh cannot repaint: it is dropped, the typed values stay.
    expect(screen.queryByText('You already filed a sound-off for this today.')).toBeNull()
    expect(screen.getByPlaceholderText('Type city name…')).toHaveValue('Baguio')
    expect(refresh).not.toHaveBeenCalled()
    // The next submit re-runs the server's duplicate check, which (here) still finds the row.
    fireEvent.submit(container.querySelector('form')!)
    await screen.findByText('You already filed a sound-off for this today.')
    await clickWhenEnabled(refileBtn)
    await clickWhenEnabled(confirmBtn('Delete'))
    await waitFor(() => expect(deleteSASoundoff).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('a production-redacted server error (digest, no real message) gets the same fixed sentence and also clears the warning', async () => {
    deleteSASoundoff.mockRejectedValueOnce(Object.assign(
      new Error('An error occurred in the Server Components render. The specific message is omitted in production builds.'),
      { digest: '1234567890' }))
    await renderWithDuplicate()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.')
    expect(screen.queryByText('You already filed a sound-off for this today.')).toBeNull()
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    deleteSASoundoff.mockRejectedValueOnce('boom')
    await renderWithDuplicate()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be in Trash.'))
  })
})

describe('NewSASoundoffForm quick-restart confirm', () => {
  const QR = { id: 'end-1', submitted_at: '2026-10-07T07:09:06Z', shift: 'DS', minutes: 0 }

  async function submitStart() {
    const { container } = render(<NewSASoundoffForm cities={['Tarlac']} userId="u1" />)
    fireEvent.click(screen.getByLabelText('Start of Duty'))
    fireEvent.click(screen.getByLabelText('Day Shift (DS)'))
    await waitFor(() => expect(container.querySelector('form')).not.toBeNull())
    fireEvent.submit(container.querySelector('form')!)
  }

  it('shows the warning with inspection links instead of filing a second duty', async () => {
    submitSASoundoff.mockResolvedValueOnce({ quick_restart: QR })
    await submitStart()
    expect(await screen.findByText(/Start a new duty a minute after ending one\?/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: "McDonald's inspection →" })).toHaveAttribute(
      'href', '/dashboard/reports/securityassistant/mcdonalds/inspection/new')
    expect(screen.getByRole('link', { name: 'Planet Sports inspection →' })).toHaveAttribute(
      'href', '/dashboard/reports/securityassistant/planet-sports/inspection/new')
    expect(submitSASoundoff).toHaveBeenCalledTimes(1)
    expect((submitSASoundoff.mock.calls[0][1] as FormData).get('confirm_quick_restart')).toBeNull()
  })

  it('"Start a new duty anyway" resubmits once with the confirm flag', async () => {
    submitSASoundoff.mockResolvedValueOnce({ quick_restart: QR }).mockRejectedValueOnce(nextRedirect())
    await submitStart()
    fireEvent.click(await screen.findByRole('button', { name: 'Start a new duty anyway' }))
    await waitFor(() => expect(submitSASoundoff).toHaveBeenCalledTimes(2))
    expect((submitSASoundoff.mock.calls[1][1] as FormData).get('confirm_quick_restart')).toBe('1')
  })
})

// #761: the End names the open Start the form showed, which proves which duty it closes when the phone's save time cannot.
describe('NewSASoundoffForm End of Duty', () => {
  it('sends the id of the open Start it was shown with', async () => {
    submitSASoundoff.mockResolvedValue({})
    const { container } = render(<NewSASoundoffForm cities={['Cebu']} userId="u1" openDuty={{ id: 'open-1', submitted_at: '2026-10-05T01:00:00Z', shift: 'DS' }} />)
    fireEvent.click(screen.getByLabelText('End of Duty'))
    fireEvent.click(screen.getByLabelText('Day Shift (DS)'))
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(submitSASoundoff).toHaveBeenCalled())
    expect((submitSASoundoff.mock.calls[0][1] as FormData).get('expected_start_id')).toBe('open-1')
  })

  // Catches: a cached page opened offline naming a long-closed Start, so a genuine End is refused.
  it('names no Start on a page opened offline', () => {
    online = false
    const { container } = render(<NewSASoundoffForm cities={['Cebu']} userId="u1" openDuty={{ id: 'open-1', submitted_at: '2026-10-05T01:00:00Z', shift: 'DS' }} />)
    fireEvent.click(screen.getByLabelText('End of Duty'))
    expect(container.querySelector('input[name="expected_start_id"]')).toBeNull()
  })
})

describe('NewSASoundoffForm — which duty an End belongs to', () => {
  const asked = { confirm_start: { id: 'start-9', submitted_at: '2026-10-07T00:00:00Z' }, error: 'We could not tell.' }
  const sentStart = (i: number) => (submitSASoundoff.mock.calls[i][1] as FormData).get('expected_start_id')

  // Catches: a page opened offline, now back online, with no way to answer (the End cannot be filed), or a "Yes" that
  // sends no id (asked for ever).
  it('opened offline then back online: asks, Cancel keeps what was typed, and "Yes, file it" sends the Start id', async () => {
    submitSASoundoff.mockResolvedValue(asked)
    online = false
    const { container } = render(<NewSASoundoffForm cities={['Tarlac']} userId="u1" openDuty={{ id: 'old-start', submitted_at: '2026-10-05T00:00:00Z', shift: 'DS' }} />)
    online = true
    fireEvent.click(screen.getByLabelText('End of Duty'))
    fireEvent.click(screen.getByLabelText('Day Shift (DS)'))
    fireEvent.submit(container.querySelector('form')!)
    expect(await screen.findByText(/Is this its End of Duty\?/)).toHaveTextContent(/Oct 7, 2026.*8:00\s?AM/)
    expect(sentStart(0)).toBeNull()
    expect(screen.queryByText('We could not tell.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText(/Is this its End of Duty\?/)).toBeNull()
    expect(screen.getByLabelText('Day Shift (DS)')).toBeChecked()
    fireEvent.submit(container.querySelector('form')!)
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, file it' }))
    await waitFor(() => expect(submitSASoundoff).toHaveBeenCalledTimes(3))
    expect(sentStart(2)).toBe('start-9')
  })

  // Catches: the answer surviving a change of type, so a later End is sent for a Start the SA did not just confirm.
  it('forgets the answer once the type changes', async () => {
    submitSASoundoff.mockResolvedValueOnce(asked)
    const { container } = render(<NewSASoundoffForm cities={['Tarlac']} userId="u1" />)
    fireEvent.click(screen.getByLabelText('End of Duty'))
    fireEvent.click(screen.getByLabelText('Day Shift (DS)'))
    fireEvent.submit(container.querySelector('form')!)
    submitSASoundoff.mockResolvedValue({ error: 'nope' })
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, file it' }))
    await waitFor(() => expect(submitSASoundoff).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByLabelText('Start of Duty'))
    fireEvent.click(screen.getByLabelText('End of Duty'))
    fireEvent.submit(container.querySelector('form')!)
    await waitFor(() => expect(submitSASoundoff).toHaveBeenCalledTimes(3))
    expect(sentStart(2)).toBeNull()
  })
})
