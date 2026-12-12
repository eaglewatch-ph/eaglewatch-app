import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'
import { analyzeFile } from '@/__tests__/helpers/action-calls'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: (...a: unknown[]) => refresh(...a), push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const REJECTED = 'Remove failed — check your connection and try again. It may already be removed.'

const removeClientLogo = vi.fn()
const setClientLogo = vi.fn()
vi.mock('@/app/dashboard/admin/clients/companies/logos/actions', () => ({
  removeClientLogo: (...a: unknown[]) => removeClientLogo(...a),
  setClientLogo: (...a: unknown[]) => setClientLogo(...a),
}))
const uploadWithProgress = vi.fn()
vi.mock('@/lib/storage/upload-photo-xhr', () => ({ uploadWithProgress: (...a: unknown[]) => uploadWithProgress(...a) }))
vi.mock('@/components/clients/ClientLogo', () => ({
  default: ({ logoUrl }: { logoUrl: string | null }) => <span data-testid="logo">{logoUrl ?? 'monogram'}</span>,
}))

import ClientLogoUpload from '../ClientLogoUpload'

const LOGO = 'https://x.supabase.co/storage/v1/object/public/client-logos/c1/1.png'
const onChanged = vi.fn()
const renderUpload = (extra?: { onSubmit?: () => void }) => {
  const el = <ClientLogoUpload clientId="c1" name="Acme" logoUrl={LOGO} onChanged={onChanged} />
  return render(extra?.onSubmit ? <form onSubmit={extra.onSubmit}>{el}</form> : el)
}
// While the dialog is open the page behind it is aria-hidden, so look the trigger up with hidden:true.
const removeTrigger = () => screen.getByRole('button', { name: 'Remove', hidden: true })
const dropzone = () => screen.getByRole('button', { name: 'Upload logo for Acme', hidden: true })
const openRemove = () => { renderUpload(); fireEvent.click(removeTrigger()) }

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  removeClientLogo.mockResolvedValue({ ok: true })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('ClientLogoUpload remove confirmation', () => {
  it('opens an in-app alertdialog naming the client, never window.confirm, and does nothing yet', async () => {
    openRemove()
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent('Remove the Acme logo?')
    expect(dlg).toHaveTextContent('The colored-initials monogram will show instead.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(removeClientLogo).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and keeps the logo', async () => {
    openRemove()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(removeClientLogo).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()
    expect(screen.getByTestId('logo')).toHaveTextContent(LOGO)
  })

  it('Confirm removes the logo, shows the monogram, notifies the parent and toasts', async () => {
    openRemove()
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Logo removed'))
    expect(removeClientLogo).toHaveBeenCalledTimes(1)
    expect(removeClientLogo).toHaveBeenCalledWith('c1')
    expect(onChanged).toHaveBeenCalledWith(null)
    expect(screen.getByTestId('logo')).toHaveTextContent('monogram')
    expect(screen.queryByRole('button', { name: 'Remove', hidden: true })).toBeNull()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call, and the dropzone + Replace are locked while removing', async () => {
    const slow = deferred<{ ok: true }>()
    removeClientLogo.mockReturnValue(slow.promise)
    const inputClick = vi.spyOn(HTMLInputElement.prototype, 'click')
    renderUpload()
    fireEvent.click(removeTrigger())
    fireEvent.click(await dialogBtn('Remove'))
    const pending = await dialogBtn('Removing…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(removeClientLogo).toHaveBeenCalledTimes(1)
    // The dropzone is locked while removing: click, keyboard and drop all do nothing, Replace is disabled.
    fireEvent.click(dropzone())
    fireEvent.keyDown(dropzone(), { key: 'Enter' })
    fireEvent.drop(dropzone(), { dataTransfer: { files: [new File(['x'], 'logo.png', { type: 'image/png' })] } })
    expect(inputClick).not.toHaveBeenCalled()
    expect(uploadWithProgress).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Replace', hidden: true })).toBeDisabled()
    expect(onChanged).not.toHaveBeenCalled()
    slow.resolve({ ok: true })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Logo removed'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('the dropzone is usable again after a failed removal', async () => {
    removeClientLogo.mockResolvedValueOnce({ error: 'Client not found' })
    const inputClick = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})
    renderUpload()
    fireEvent.click(removeTrigger())
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Client not found'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Replace' })).toBeEnabled())
    fireEvent.click(dropzone())
    expect(inputClick).toHaveBeenCalledTimes(1)
  })

  it('a returned error shows inline AND toasts, closes, keeps the logo, and a retry works', async () => {
    removeClientLogo.mockResolvedValueOnce({ error: 'Client not found' })
    openRemove()
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Client not found'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Client not found', { selector: 'p' })).toBeInTheDocument()
    expect(screen.getByTestId('logo')).toHaveTextContent(LOGO)
    expect(onChanged).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
    await clickWhenEnabled(removeTrigger)
    await clickWhenEnabled(confirmBtn('Remove'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Logo removed'))
    expect(removeClientLogo).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('Client not found')).toBeNull()
    expect(onChanged).toHaveBeenCalledWith(null)
  })

  it.each([
    ['an Error with a message', new Error('Failed to fetch')],
    ['a non-Error rejection', 'boom'],
    ['an Error with no message', new Error('')],
  ])('a REJECTED call (%s): fixed text inline AND toast, raw absent, breadcrumb, ONE refresh, logo kept, dialog closed, retry works', async (_n, rejection) => {
    removeClientLogo.mockRejectedValueOnce(rejection)
    openRemove()
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REJECTED))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(removeClientLogo).toHaveBeenCalledWith('c1')
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(screen.getByText(REJECTED, { selector: 'p' })).toBeInTheDocument()
    const raw = typeof rejection === 'string' ? rejection : rejection.message
    if (raw) {
      expect(toast.error).not.toHaveBeenCalledWith(raw)
      expect(screen.queryByText(raw)).toBeNull()
    }
    expect(breadcrumb).toHaveBeenCalledTimes(1)
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'clients:remove-logo')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('logo')).toHaveTextContent(LOGO)
    expect(onChanged).not.toHaveBeenCalled()
    await clickWhenEnabled(removeTrigger)
    await clickWhenEnabled(confirmBtn('Remove'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Logo removed'))
    expect(removeClientLogo).toHaveBeenCalledTimes(2)
    expect(screen.queryByText(REJECTED)).toBeNull()
    expect(refresh).toHaveBeenCalledTimes(1) // success is server-revalidated: no client refresh (pinned below)
  })

  it('a REJECTED call with the server unreachable: no refresh, the connection toast is shown, the fixed text stays; a definite returned error after it still refreshes once (owed)', async () => {
    ping.setReachable(false)
    removeClientLogo.mockRejectedValueOnce(new Error('Failed to fetch'))
    openRemove()
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(REJECTED, { selector: 'p' })).toBeInTheDocument()
    expect(screen.getByTestId('logo')).toHaveTextContent(LOGO)
    // the server is back; the retry comes back with a definite refusal (nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    removeClientLogo.mockResolvedValueOnce({ error: 'Client not found' })
    await clickWhenEnabled(removeTrigger)
    await clickWhenEnabled(confirmBtn('Remove'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Client not found'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a RETURNED uncertain error: server text inline AND toast, ONE refresh, no breadcrumb, logo kept, retry works', async () => {
    removeClientLogo.mockResolvedValueOnce({ error: REJECTED, uncertain: true })
    openRemove()
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REJECTED))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText(REJECTED, { selector: 'p' })).toBeInTheDocument()
    expect(refresh).toHaveBeenCalledTimes(1)   // the action returned before revalidateLogoSurfaces
    expect(breadcrumb).not.toHaveBeenCalled()
    expect(screen.getByTestId('logo')).toHaveTextContent(LOGO)
    expect(onChanged).not.toHaveBeenCalled()
    await clickWhenEnabled(removeTrigger)
    await clickWhenEnabled(confirmBtn('Remove'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Logo removed'))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // R2: the refresh delivers the truth as a NEW PROP; state seeded once from props would keep the stale tile.
  it('after a rejected remove, the refresh re-renders the parent with logoUrl:null and the tile follows it', async () => {
    removeClientLogo.mockRejectedValueOnce(new Error('Failed to fetch'))
    const { rerender } = renderUpload()
    fireEvent.click(removeTrigger())
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('logo')).toHaveTextContent(LOGO)            // nothing has changed the prop yet
    rerender(<ClientLogoUpload clientId="c1" name="Acme" logoUrl={null} onChanged={onChanged} />)
    expect(screen.getByTestId('logo')).toHaveTextContent('monogram')      // what router.refresh() delivers
  })
  it('a re-render with the SAME logoUrl keeps the tile a local upload/remove produced', async () => {
    const { rerender } = renderUpload()
    fireEvent.click(removeTrigger())
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Logo removed'))
    rerender(<ClientLogoUpload clientId="c1" name="Acme" logoUrl={LOGO} onChanged={onChanged} />)
    expect(screen.getByTestId('logo')).toHaveTextContent('monogram')      // prop did not CHANGE, so no resync clobber
  })

  it('a NEXT_REDIRECT rejection toasts nothing, shows no inline error, keeps the logo and closes the dialog', async () => {
    removeClientLogo.mockRejectedValueOnce(nextRedirect())
    openRemove()
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(removeClientLogo).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByText(/NEXT_REDIRECT/)).toBeNull()
    expect(screen.getByTestId('logo')).toHaveTextContent(LOGO)
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('inside a parent <form> (ClientsTable edit form), opening/confirming/cancelling the dialog never submits the form', async () => {
    const onSubmit = vi.fn((e?: unknown) => { (e as { preventDefault?: () => void } | undefined)?.preventDefault?.() })
    renderUpload({ onSubmit })
    fireEvent.click(removeTrigger())
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    fireEvent.click(removeTrigger())
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Logo removed'))
    expect(removeClientLogo).toHaveBeenCalledTimes(1)
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

// R8 — removeClientLogo revalidates (revalidateLogoSurfaces → revalidatePath), so the component has no success
// refresh. If a later PR drops the revalidate this goes red and the component's success refresh must come back.
describe('ClientLogoUpload — who repaints on success', () => {
  it('removeClientLogo reaches revalidatePath (through revalidateLogoSurfaces)', () => {
    expect(
      analyzeFile('app/dashboard/admin/clients/companies/logos/actions.ts').reaches('removeClientLogo', 'revalidatePath'),
      "removeClientLogo no longer revalidates: add router.refresh() to ClientLogoUpload's success branch, then flip this pin",
    ).toBe(true)
  })
})

// A rejected setClientLogo (network drop, deploy) must not leave the control locked behind a progress overlay with no message: the file is
// already uploaded, the logo row may have been written, and "Retry save" must stay on offer.
describe('ClientLogoUpload — a rejected setClientLogo / retry save', () => {
  const SAVE_REJECTED = 'Save failed — check your connection and try again. It may already be saved.'
  const pickFile = () => {
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(['x'], 'logo.png', { type: 'image/png' })] } })
  }
  const retryBtn = () => screen.getByRole('button', { name: 'Retry save' })

  beforeEach(() => { uploadWithProgress.mockResolvedValue({ ok: true }) })

  it('a REJECTED upload save unlocks the control, shows the fixed sentence, offers Retry save, refreshes once, and the retry then works', async () => {
    setClientLogo.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderUpload()
    pickFile()
    expect(await screen.findByText(SAVE_REJECTED, { selector: 'p' })).toBeInTheDocument()
    expect(screen.queryByText(/Failed to fetch/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'clients:set-logo')
    expect(screen.queryByText('0%')).toBeNull()
    expect(screen.getByRole('button', { name: 'Replace' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Remove' })).toBeEnabled()
    expect(retryBtn()).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // the retry reuses the already-uploaded path
    const uploadedPath = setClientLogo.mock.calls[0][1]
    setClientLogo.mockResolvedValueOnce({ ok: true, url: 'https://x.supabase.co/new.png' })
    fireEvent.click(retryBtn())
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith('https://x.supabase.co/new.png'))
    expect(setClientLogo).toHaveBeenLastCalledWith('c1', uploadedPath)
    expect(screen.queryByRole('button', { name: 'Retry save' })).toBeNull()
  })

  it('a REJECTED upload save with the server unreachable: unlocked, sentence + Retry save stay, the connection toast is shown, no refresh', async () => {
    ping.setReachable(false)
    setClientLogo.mockRejectedValueOnce(new Error('network'))
    renderUpload()
    pickFile()
    expect(await screen.findByText(SAVE_REJECTED, { selector: 'p' })).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Replace' })).toBeEnabled()
    expect(screen.getByText(SAVE_REJECTED, { selector: 'p' })).toBeInTheDocument()
    expect(retryBtn()).toBeInTheDocument()
    expect(onChanged).not.toHaveBeenCalled()
  })

  // Issue 2103: a Remove that overlaps a Retry save could delete the object the retry is recording (and the retry's lost response would then re-arm
  // Retry save for a deleted object). While the retry is in flight Remove / Replace / the dropzone are disabled and the button says so.
  it('while Retry save is in flight Remove, Replace and the dropzone are locked and the button reads Retrying…; they unlock when it settles', async () => {
    setClientLogo.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderUpload()
    pickFile()
    await screen.findByText(SAVE_REJECTED, { selector: 'p' })
    const slow = deferred<{ ok: true; url: string }>()
    setClientLogo.mockReturnValueOnce(slow.promise)
    const inputClick = vi.spyOn(HTMLInputElement.prototype, 'click')
    fireEvent.click(retryBtn())
    expect(await screen.findByRole('button', { name: 'Retrying…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Remove' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Replace' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    fireEvent.click(dropzone())
    expect(inputClick).not.toHaveBeenCalled()
    uploadWithProgress.mockClear()
    pickFile() // a file chosen while the retry runs is ignored too
    expect(uploadWithProgress).not.toHaveBeenCalled()
    slow.resolve({ ok: true, url: 'https://x.supabase.co/new.png' })
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith('https://x.supabase.co/new.png'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove' })).toBeEnabled())
    expect(screen.getByRole('button', { name: 'Replace' })).toBeEnabled()
  })

  it('a REJECTED retry save shows the fixed sentence, keeps Retry save, and refreshes once', async () => {
    setClientLogo.mockResolvedValueOnce({ error: 'Could not record the logo.' })
    renderUpload()
    pickFile()
    expect(await screen.findByText('Could not record the logo.', { selector: 'p' })).toBeInTheDocument()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled() // a returned error with nothing owed repaints nothing
    setClientLogo.mockRejectedValueOnce(new Error('Failed to fetch'))
    fireEvent.click(retryBtn())
    expect(await screen.findByText(SAVE_REJECTED, { selector: 'p' })).toBeInTheDocument()
    expect(screen.queryByText(/Failed to fetch/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'clients:set-logo')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(retryBtn()).toBeInTheDocument()
    expect(onChanged).not.toHaveBeenCalled()
  })

  it('a REJECTED retry save with the server unreachable: sentence + Retry save stay, the connection toast is shown, no refresh', async () => {
    setClientLogo.mockResolvedValueOnce({ error: 'Could not record the logo.' })
    renderUpload()
    pickFile()
    expect(await screen.findByText('Could not record the logo.', { selector: 'p' })).toBeInTheDocument()
    ping.setReachable(false)
    setClientLogo.mockRejectedValueOnce(new Error('network'))
    fireEvent.click(retryBtn())
    expect(await screen.findByText(SAVE_REJECTED, { selector: 'p' })).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(retryBtn()).toBeInTheDocument()
  })

  it('a NEXT_REDIRECT rejection on the upload save unlocks the control and shows no message', async () => {
    setClientLogo.mockRejectedValueOnce(nextRedirect())
    renderUpload()
    pickFile()
    await waitFor(() => expect(setClientLogo).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Replace' })).toBeEnabled())
    expect(screen.queryByText(SAVE_REJECTED)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry save' })).toBeNull()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  // R2-B1: Retry save records a URL without checking the object exists, so it must not outlive a removal of that object.
  it.each([
    ['succeeds', () => removeClientLogo.mockResolvedValueOnce({ ok: true })],
    ['may have landed (returned uncertain error)', () => removeClientLogo.mockResolvedValueOnce({ error: 'Could not confirm', uncertain: true })],
    ['is REJECTED (may have landed)', () => removeClientLogo.mockRejectedValueOnce(new Error('Failed to fetch'))],
  ])('after a rejected save, a removal that %s hides Retry save', async (_label, arrange) => {
    setClientLogo.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderUpload()
    pickFile()
    expect(await screen.findByText(SAVE_REJECTED, { selector: 'p' })).toBeInTheDocument()
    expect(retryBtn()).toBeInTheDocument()
    arrange()
    fireEvent.click(removeTrigger())
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(removeClientLogo).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry save' })).toBeNull())
  })

  it('after a rejected save, a DEFINITE removal refusal (nothing deleted) keeps Retry save', async () => {
    setClientLogo.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderUpload()
    pickFile()
    expect(await screen.findByText(SAVE_REJECTED, { selector: 'p' })).toBeInTheDocument()
    removeClientLogo.mockResolvedValueOnce({ error: 'Not allowed' })
    fireEvent.click(removeTrigger())
    fireEvent.click(await dialogBtn('Remove'))
    expect(await screen.findByText('Not allowed', { selector: 'p' })).toBeInTheDocument()
    expect(retryBtn()).toBeInTheDocument()
  })

  it('after a rejected save, a refreshed logoUrl that already points at the pending path hides Retry save and the sentence', async () => {
    setClientLogo.mockRejectedValueOnce(new Error('Failed to fetch'))
    const { rerender } = renderUpload()
    pickFile()
    expect(await screen.findByText(SAVE_REJECTED, { selector: 'p' })).toBeInTheDocument()
    const uploadedPath = setClientLogo.mock.calls[0][1] as string
    // an unrelated refreshed logo does not confirm the save
    rerender(<ClientLogoUpload clientId="c1" name="Acme" logoUrl={LOGO.replace('1.png', '2.png')} onChanged={onChanged} />)
    expect(retryBtn()).toBeInTheDocument()
    rerender(<ClientLogoUpload clientId="c1" name="Acme" logoUrl={`https://x.supabase.co/storage/v1/object/public/client-logos/${uploadedPath}`} onChanged={onChanged} />)
    expect(screen.queryByRole('button', { name: 'Retry save' })).toBeNull()
    expect(screen.queryByText(SAVE_REJECTED)).toBeNull()
  })
})
