import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import ScanPreviewDialog, { isPdfMime } from '../ScanPreviewDialog'
import { stubScanFetch } from './scan-fetch'
import { SCAN_LOAD_FAILED_TEXT } from '@/lib/doc201/renewal-address'

beforeEach(async () => { await stubScanFetch('ok') })

describe('ScanPreviewDialog', () => {
  it('renders nothing while closed (and no actions slot)', () => {
    render(<ScanPreviewDialog preview={null} onClose={vi.fn()} actions={<p>FOOTER</p>} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText('FOOTER')).toBeNull()
  })

  it('shows an image in an <img> and a verified PDF in an <iframe> from a blob URL', async () => {
    const { rerender } = render(<ScanPreviewDialog preview={{ url: 'https://s.example/a.png', isPdf: false, title: 'a.png' }} onClose={vi.fn()} />)
    expect(screen.getByAltText('a.png').getAttribute('src')).toBe('https://s.example/a.png')
    rerender(<ScanPreviewDialog preview={{ url: 'https://s.example/a.pdf', isPdf: true, title: 'a.pdf' }} onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByTitle('a.pdf').tagName).toBe('IFRAME'))
    expect(screen.getByTitle('a.pdf').getAttribute('src')).toMatch(/^blob:/)
    expect(screen.getByTitle('a.pdf').getAttribute('data-content-type')).toBe('application/pdf')
  })

  it('Download appears only with a handler, disables while preparing, and close calls onClose', () => {
    const onClose = vi.fn(); const onDownload = vi.fn()
    const p = { url: 'u', isPdf: false, title: 't' }
    const { rerender } = render(<ScanPreviewDialog preview={p} onClose={onClose} />)
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull()
    rerender(<ScanPreviewDialog preview={p} onClose={onClose} onDownload={onDownload} />)
    fireEvent.click(screen.getByRole('button', { name: 'Download' }))
    expect(onDownload).toHaveBeenCalledTimes(1)
    rerender(<ScanPreviewDialog preview={p} onClose={onClose} onDownload={onDownload} downloading />)
    expect((screen.getByRole('button', { name: 'Preparing…' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }))
    expect(onClose).toHaveBeenCalled()
  })

  it('renders the optional actions slot under the file', () => {
    render(<ScanPreviewDialog preview={{ url: 'u', isPdf: false, title: 't' }} onClose={vi.fn()} actions={<button type="button">Approve</button>} />)
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy()
  })

  // The scan gate of the renewals address check: "loaded" must mean the content was really shown. Each case is a way a browser iframe would
  // still fire its load event (or show a blank frame) and let an approver tick "the address matches" without having seen the scan.
  describe('PDF content verification', () => {
    const pdfPreview = { url: 'https://s.example/a.pdf', isPdf: true, title: 'a.pdf' }
    const open = (cb: { onContentLoad?: () => void; onContentError?: () => void }, p = pdfPreview) =>
      render(<ScanPreviewDialog preview={p} onClose={vi.fn()} {...cb} />)

    it('a valid PDF reports onContentLoad once and never onContentError', async () => {
      const cb = { onContentLoad: vi.fn(), onContentError: vi.fn() }
      open(cb)
      await waitFor(() => expect(cb.onContentLoad).toHaveBeenCalledTimes(1))
      expect(cb.onContentError).not.toHaveBeenCalled()
    })

    it.each([
      ['an expired signed URL (403)', 'expired'],
      ['a 200 HTML error page', 'html'],
      ['bytes with a %PDF- header that pdf-lib cannot read', 'unreadable'],
    ] as const)('%s shows the failure text, no frame, and reports onContentError only', async (_n, kind) => {
      await stubScanFetch(kind)
      const cb = { onContentLoad: vi.fn(), onContentError: vi.fn() }
      open(cb)
      await waitFor(() => expect(cb.onContentError).toHaveBeenCalledTimes(1))
      expect(screen.getByText(SCAN_LOAD_FAILED_TEXT)).toBeTruthy()
      expect(screen.queryByTitle('a.pdf')).toBeNull()
      expect(cb.onContentLoad).not.toHaveBeenCalled()
    })

    it('a network error fails the same way', async () => {
      const { fetchMock } = await stubScanFetch('ok')
      fetchMock.mockRejectedValueOnce(new TypeError('network'))
      const cb = { onContentLoad: vi.fn(), onContentError: vi.fn() }
      open(cb)
      await waitFor(() => expect(cb.onContentError).toHaveBeenCalledTimes(1))
      expect(cb.onContentLoad).not.toHaveBeenCalled()
    })

    it('a load that finishes after the preview moved on marks nothing and its blob URL is revoked', async () => {
      const { fetchMock, create } = await stubScanFetch('ok')
      let release: (v: unknown) => void = () => {}
      const real = fetchMock.getMockImplementation()!
      fetchMock.mockImplementationOnce(((u: string) => new Promise((res) => { release = () => res(real(u)) })) as never)
      const cb = { onContentLoad: vi.fn(), onContentError: vi.fn() }
      const { rerender } = open(cb)
      rerender(<ScanPreviewDialog preview={null} onClose={vi.fn()} {...cb} />) // closed while the first scan is still loading
      release(null)
      await new Promise((r) => setTimeout(r, 30))
      expect(cb.onContentLoad).not.toHaveBeenCalled()
      expect(create).not.toHaveBeenCalled()
    })

    it('closing revokes the blob URL it showed', async () => {
      const { revoke } = await stubScanFetch('ok')
      const cb = { onContentLoad: vi.fn() }
      const { rerender } = open(cb)
      await waitFor(() => expect(cb.onContentLoad).toHaveBeenCalled())
      rerender(<ScanPreviewDialog preview={null} onClose={vi.fn()} {...cb} />)
      expect(revoke).toHaveBeenCalledWith(expect.stringMatching(/^blob:/))
    })

    it('an image that fails to load shows the failure text and reports onContentError; one that loads reports onContentLoad', () => {
      const cb = { onContentLoad: vi.fn(), onContentError: vi.fn() }
      const { rerender } = render(<ScanPreviewDialog preview={{ url: 'https://s.example/ok.png', isPdf: false, title: 'ok.png' }} onClose={vi.fn()} {...cb} />)
      fireEvent.load(screen.getByAltText('ok.png'))
      expect(cb.onContentLoad).toHaveBeenCalledTimes(1)
      rerender(<ScanPreviewDialog preview={{ url: 'https://s.example/bad.png', isPdf: false, title: 'bad.png' }} onClose={vi.fn()} {...cb} />)
      fireEvent.error(screen.getByAltText('bad.png'))
      expect(cb.onContentError).toHaveBeenCalledTimes(1)
      expect(screen.getByText(SCAN_LOAD_FAILED_TEXT)).toBeTruthy()
      expect(screen.queryByAltText('bad.png')).toBeNull()
    })
  })

  it('isPdfMime', () => {
    expect(isPdfMime('application/pdf')).toBe(true)
    expect(isPdfMime('image/jpeg')).toBe(false)
    expect(isPdfMime(null)).toBe(false)
  })
})
