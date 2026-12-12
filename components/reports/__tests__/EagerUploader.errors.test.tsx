/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { cleanup, render, screen, fireEvent } from '@testing-library/react'

const retry = vi.fn()
let items: Array<Record<string, unknown>> = []

vi.mock('@/lib/storage/use-eager-uploads', () => ({
  useEagerUploads: () => ({
    items, urls: [], pending: false, hasError: true, addFiles: vi.fn(), retry, remove: vi.fn(),
  }),
}))

import EagerUploader from '../EagerUploader'

const props = { name: 'photo_url', folder: 'sp', userId: 'u-1' }
const item = (over: Record<string, unknown>) => ({
  id: 'eu1', name: 'p.jpg', status: 'error', progress: 0, isImage: false, ...over,
})

beforeEach(() => { retry.mockReset(); window.localStorage.clear() })
afterEach(cleanup)

describe('EagerUploader Retry on a refused file (R2-F1)', () => {
  it("offers no Retry on a 'rejected' tile (the same file can never upload): its own message and Remove stay", () => {
    items = [item({ error: "This file type isn't allowed — use a photo (JPG, PNG, WebP, HEIC, GIF, BMP, AVIF) or a PDF.", errorCode: 'rejected' })]
    render(<EagerUploader {...props} />)
    expect(screen.getByText(/This file type isn't allowed/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Retry|Ulitin/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Remove p.jpg' })).toBeInTheDocument()
  })

  it('still offers Retry on a network-error tile', () => {
    items = [item({ error: 'x', errorCode: 'network' })]
    render(<EagerUploader {...props} />)
    expect(screen.getByRole('button', { name: /Retry/ })).toBeInTheDocument()
  })
})

describe('EagerUploader stalled / session errors', () => {
  it('shows the English stalled line and a Retry button that retries', () => {
    items = [item({ error: 'Upload stalled.', errorCode: 'stalled' })]
    render(<EagerUploader {...props} />)
    expect(screen.getByText('Upload stalled — it will try again by itself, or tap Retry.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }))
    expect(retry).toHaveBeenCalledWith('eu1')
  })

  it('shows the Taglish stalled line + Ulitin when the guard language is tl', () => {
    window.localStorage.setItem('ew-location-help-lang', 'tl')
    items = [item({ error: 'Upload stalled.', errorCode: 'stalled' })]
    render(<EagerUploader {...props} />)
    expect(screen.getByText('Natigil ang pag-upload — susubukan ulit ito nang kusa, o pindutin ang Ulitin.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Ulitin/ })).toBeInTheDocument()
  })

  it('shows the sign-in lines (EN and TL) for the session code', () => {
    items = [item({ error: 'x', errorCode: 'session' })]
    render(<EagerUploader {...props} />)
    expect(screen.getByText("Couldn't confirm your sign-in — it will try again by itself, or tap Retry. If it keeps happening, reload the page.")).toBeInTheDocument()
    cleanup()
    window.localStorage.setItem('ew-location-help-lang', 'tl')
    render(<EagerUploader {...props} />)
    expect(screen.getByText('Hindi ma-confirm ang sign-in mo — susubukan ulit ito nang kusa, o pindutin ang Ulitin. Kung paulit-ulit, i-reload ang page.')).toBeInTheDocument()
  })

  it('shows the sign-in-again lines (EN and TL) for the signin code, with Retry', () => {
    items = [item({ error: 'x', errorCode: 'signin' })]
    render(<EagerUploader {...props} />)
    expect(screen.getByText("Couldn't confirm your sign-in — sign in again, then tap Retry.")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Retry/ })).toBeInTheDocument()
    cleanup()
    window.localStorage.setItem('ew-location-help-lang', 'tl')
    render(<EagerUploader {...props} />)
    expect(screen.getByText('Hindi ma-confirm ang sign-in mo — mag-sign in ulit, tapos pindutin ang Ulitin.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Ulitin/ })).toBeInTheDocument()
  })

  it('shows the different-account lines (EN and TL) for the account code, with Retry', () => {
    items = [item({ error: 'x', errorCode: 'account' })]
    render(<EagerUploader {...props} />)
    expect(screen.getByText('This phone is now signed in to a different account. Sign in again as the account that took this photo, then tap Retry.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Retry/ })).toBeInTheDocument()
    cleanup()
    window.localStorage.setItem('ew-location-help-lang', 'tl')
    render(<EagerUploader {...props} />)
    expect(screen.getByText(/Ibang account na ang naka-sign in sa phone na ito/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Ulitin/ })).toBeInTheDocument()
  })

  it('after the automatic retries are used up, stalled/session tiles show the manual-Retry lines (EN and TL)', () => {
    items = [item({ error: 'x', errorCode: 'stalled', autoRetryExhausted: true })]
    const { rerender } = render(<EagerUploader {...props} />)
    expect(screen.getByText('Upload stalled — check your signal, then tap Retry.')).toBeInTheDocument()
    expect(screen.queryByText(/by itself/)).toBeNull()
    items = [item({ error: 'x', errorCode: 'session', autoRetryExhausted: true })]
    rerender(<EagerUploader {...props} />)
    expect(screen.getByText("Couldn't confirm your sign-in — tap Retry. If it keeps happening, reload the page.")).toBeInTheDocument()
    cleanup()
    window.localStorage.setItem('ew-location-help-lang', 'tl')
    items = [item({ error: 'x', errorCode: 'stalled', autoRetryExhausted: true })]
    const tl = render(<EagerUploader {...props} />)
    expect(screen.getByText('Natigil ang pag-upload — i-check ang signal, tapos pindutin ang Ulitin.')).toBeInTheDocument()
    items = [item({ error: 'x', errorCode: 'session', autoRetryExhausted: true })]
    tl.rerender(<EagerUploader {...props} />)
    expect(screen.getByText('Hindi ma-confirm ang sign-in mo — pindutin ang Ulitin. Kung paulit-ulit, i-reload ang page.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Ulitin/ })).toBeInTheDocument()
  })

  it('shows the no-connection lines (EN and TL) for the network code, and the manual-Retry lines once exhausted', () => {
    items = [item({ error: 'x', errorCode: 'network' })]
    const { rerender } = render(<EagerUploader {...props} />)
    expect(screen.getByText('No connection — it will try again by itself, or tap Retry.')).toBeInTheDocument()
    items = [item({ error: 'x', errorCode: 'network', autoRetryExhausted: true })]
    rerender(<EagerUploader {...props} />)
    expect(screen.getByText('No connection — check your signal, then tap Retry.')).toBeInTheDocument()
    expect(screen.queryByText(/by itself/)).toBeNull()
    cleanup()
    window.localStorage.setItem('ew-location-help-lang', 'tl')
    items = [item({ error: 'x', errorCode: 'network' })]
    const tl = render(<EagerUploader {...props} />)
    expect(screen.getByText('Walang koneksyon — susubukan ulit ito nang kusa, o pindutin ang Ulitin.')).toBeInTheDocument()
    items = [item({ error: 'x', errorCode: 'network', autoRetryExhausted: true })]
    tl.rerender(<EagerUploader {...props} />)
    expect(screen.getByText('Walang koneksyon — i-check ang signal, tapos pindutin ang Ulitin.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Ulitin/ })).toBeInTheDocument()
  })

  it('other errors keep showing the raw message', () => {
    items = [item({ error: 'File is too large (5.0 MB, max 4 MB).' })]
    render(<EagerUploader {...props} />)
    expect(screen.getByText('File is too large (5.0 MB, max 4 MB).')).toBeInTheDocument()
  })
})
