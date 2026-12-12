import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const upload = vi.hoisted(() => vi.fn())
const remove = vi.hoisted(() => vi.fn())
const refresh = vi.hoisted(() => vi.fn())
const breadcrumb = vi.hoisted(() => vi.fn())
vi.mock('../signature-actions', () => ({
  uploadSignature: (...a: unknown[]) => upload(...a),
  removeSignature: (...a: unknown[]) => remove(...a),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))

import SignatureUploadField, { type SignatureFieldValue } from '../SignatureUploadField'

const DATA_URL = 'data:image/jpeg;base64,/9j/AAAA'
const NONE: SignatureFieldValue = { ref: '', previewDataUrl: null, isLegacy: false }
const UPLOADED: SignatureFieldValue = { ref: 'sig:ddo-president/abc.png', previewDataUrl: DATA_URL, isLegacy: false }
const LEGACY: SignatureFieldValue = { ref: '/ddo/old-signature.png', previewDataUrl: DATA_URL, isLegacy: true }

const LABEL = 'President signature'
const input = () => screen.getByLabelText(LABEL) as HTMLInputElement
const uploadBtn = () => screen.getByRole('button', { name: `Upload ${LABEL}` })
const removeBtn = () => screen.getByRole('button', { name: `Remove ${LABEL}` })
const pngFile = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'sig.png', { type: 'image/png' })
const pick = (f: File) => fireEvent.change(input(), { target: { files: [f] } })

function renderField(value: SignatureFieldValue) {
  return render(<SignatureUploadField slot="ddo-president" label={LABEL} value={value} />)
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  upload.mockResolvedValue({ success: true })
  remove.mockResolvedValue({ success: true })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('SignatureUploadField states', () => {
  it('shows the current image, and offers Remove', () => {
    renderField(UPLOADED)
    const img = screen.getByAltText(`Current ${LABEL}`)
    expect(img).toHaveAttribute('src', DATA_URL)
    expect(removeBtn()).toBeEnabled()
    expect(screen.queryByText('Legacy image')).toBeNull()
    expect(screen.queryByText('No signature uploaded')).toBeNull()
  })

  it('with nothing uploaded says so, offers no Remove, and Upload waits for a file', () => {
    renderField(NONE)
    expect(screen.getByText('No signature uploaded')).toBeInTheDocument()
    expect(screen.queryByRole('img')).toBeNull()
    expect(screen.queryByRole('button', { name: `Remove ${LABEL}` })).toBeNull()
    expect(uploadBtn()).toBeDisabled()
  })

  it('flags a legacy image and explains it is served from private storage', () => {
    renderField(LEGACY)
    expect(screen.getByText('Legacy image')).toBeInTheDocument()
    expect(screen.getByText(/served from private storage/)).toBeInTheDocument()
    expect(screen.getByAltText(`Current ${LABEL}`)).toHaveAttribute('src', DATA_URL)
  })

  it('a stored ref whose image cannot be loaded says so and can still be removed', () => {
    renderField({ ref: 'sig:ddo-president/gone.png', previewDataUrl: null, isLegacy: false })
    expect(screen.getByText(/its image could not be loaded/)).toBeInTheDocument()
    expect(screen.queryByText('No signature uploaded')).toBeNull()
    expect(removeBtn()).toBeEnabled()
  })

  it('the file input is accessible by its label, accepts only the three image types, and carries no form name', () => {
    renderField(NONE)
    expect(input()).toHaveAttribute('type', 'file')
    expect(input()).toHaveAttribute('accept', 'image/png,image/jpeg,image/webp')
    expect(input()).not.toHaveAttribute('name')
  })

  it('never submits the surrounding settings form', () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault())
    render(
      <form onSubmit={onSubmit}>
        <SignatureUploadField slot="ddo-president" label={LABEL} value={UPLOADED} />
      </form>,
    )
    pick(pngFile())
    fireEvent.click(uploadBtn())
    fireEvent.click(removeBtn())
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

describe('SignatureUploadField upload', () => {
  it('sends the slot and the picked file, toasts, and clears the picker', async () => {
    renderField(NONE)
    const file = pngFile()
    pick(file)
    expect(uploadBtn()).toBeEnabled()
    fireEvent.click(uploadBtn())
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
    const fd = upload.mock.calls[0][0] as FormData
    expect(fd.get('slot')).toBe('ddo-president')
    expect((fd.get('file') as File).name).toBe('sig.png')
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(`${LABEL} uploaded.`))
    await waitFor(() => expect(uploadBtn()).toBeDisabled())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('refuses a wrong file type or an oversize file before calling the server', async () => {
    renderField(NONE)
    pick(new File(['x'], 'sig.gif', { type: 'image/gif' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('PNG, JPEG or WebP')
    expect(uploadBtn()).toBeDisabled()

    const big = new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' })
    pick(big)
    expect(await screen.findByRole('alert')).toHaveTextContent('2 MB or smaller')
    expect(uploadBtn()).toBeDisabled()
    expect(upload).not.toHaveBeenCalled()
  })

  it('shows and toasts a server refusal, and keeps the file for a retry', async () => {
    upload.mockResolvedValueOnce({ error: 'That file is not a valid PNG, JPEG or WebP image.' })
    renderField(NONE)
    pick(pngFile())
    fireEvent.click(uploadBtn())
    expect(await screen.findByRole('alert')).toHaveTextContent('not a valid PNG, JPEG or WebP image')
    expect(toast.error).toHaveBeenCalledWith('That file is not a valid PNG, JPEG or WebP image.')
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(uploadBtn()).toBeEnabled())
  })

  it('a rejected action shows a fixed line (never the raw text), leaves a breadcrumb and repaints once', async () => {
    upload.mockRejectedValueOnce(new Error('secret internal detail'))
    renderField(NONE)
    pick(pngFile())
    fireEvent.click(uploadBtn())
    expect(await screen.findByRole('alert')).toHaveTextContent('Upload failed — check your connection and try again.')
    expect(document.body.textContent).not.toContain('secret internal detail')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'settings:uploadSignature')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected action with the server unreachable: no refresh (no hard reload), unsaved-edits toast, fixed line stays, buttons unlocked', async () => {
    ping.setReachable(false)
    upload.mockRejectedValueOnce(new Error('secret internal detail'))
    renderField(NONE)
    pick(pngFile())
    fireEvent.click(uploadBtn())
    expect(await screen.findByRole('alert')).toHaveTextContent('Upload failed — check your connection and try again.')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await waitFor(() => expect(uploadBtn()).toBeEnabled())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Upload failed — check your connection and try again.')
  })

  it('a returned refusal after an owed (unreachable) rejection runs the owed refresh', async () => {
    ping.setReachable(false)
    upload.mockRejectedValueOnce(new Error('drop'))
    renderField(NONE)
    pick(pngFile())
    fireEvent.click(uploadBtn())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await waitFor(() => expect(uploadBtn()).toBeEnabled())
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    upload.mockResolvedValueOnce({ error: 'That file is not a valid PNG, JPEG or WebP image.' })
    fireEvent.click(uploadBtn())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('SignatureUploadField remove', () => {
  it('asks for confirmation first: nothing is removed until Remove is confirmed', async () => {
    renderField(UPLOADED)
    fireEvent.click(removeBtn())
    const dlg = await dialog()
    expect(dlg).toHaveTextContent(`Remove ${LABEL}?`)
    expect(remove).not.toHaveBeenCalled()

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(remove).not.toHaveBeenCalled()
  })

  it('confirming removes this slot, closes the dialog and toasts', async () => {
    renderField(UPLOADED)
    fireEvent.click(removeBtn())
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(1))
    const fd = remove.mock.calls[0][0] as FormData
    expect(fd.get('slot')).toBe('ddo-president')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).toHaveBeenCalledWith(`${LABEL} removed.`)
  })

  it('a server refusal closes the dialog and is shown and toasted', async () => {
    remove.mockResolvedValueOnce({ error: 'Could not remove the signature. Try again.' })
    renderField(UPLOADED)
    fireEvent.click(removeBtn())
    fireEvent.click(await dialogBtn('Remove'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not remove the signature. Try again.')
    expect(toast.error).toHaveBeenCalledWith('Could not remove the signature. Try again.')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })
})
