'use client'

// components/doc201/ScanPreviewDialog.tsx
//
// The inline scan preview of the 201 screens (an <img> for images, an <iframe> for a PDF) with "Open in new tab", "Download" and a close
// button. Extracted from the renewals queue so the Renewed guards table opens a scan in the very same dialog. Plain data in: the caller
// owns the signed URL and what Download does (the queue signs a download URL with the file name, see RenewalsQueueClient). `actions` is an
// optional footer slot: the queue puts its correction fields and Approve / Reject there; the Renewed table leaves it empty.
//
// "The scan loaded" is only reported once the content is VERIFIED (onContentLoad / onContentError), because the queue's address check lets the approver
// tick "the address matches" only after the scan was really on screen. An image reports through its own load / error events. No PDF viewer here has a
// success callback (an iframe's load event also fires for an error page), so a PDF is fetched by the dialog itself: 2xx, bytes starting with %PDF-, and a
// pdf-lib parse with at least one page (pdf-lib only by dynamic import, when a PDF preview opens); then those same bytes are shown from a blob URL (no
// second request). Anything else (an expired signed URL, an HTML error page, unreadable bytes, a network error) shows SCAN_LOAD_FAILED_TEXT instead of
// the frame. The response content-type is recorded on the frame (data-content-type) but is not a refusal.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { SCAN_LOAD_FAILED_TEXT } from '@/lib/doc201/renewal-address'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogClose } from '@/components/ui/dialog'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type ScanPreview = {
  /** Signed URL of the file. */
  url: string
  /** PDF (iframe) or an image (img). */
  isPdf: boolean
  /** Heading and alt text: the file name, else a label of the document. */
  title: string
}

/** A PDF by its stored mime type (the same test the renewals queue always used). */
export const isPdfMime = (mimeType: string | null | undefined): boolean => (mimeType ?? '').includes('pdf')

type PdfLoad = { url: string; status: 'ready'; blobUrl: string; contentType: string } | { url: string; status: 'failed' }

export default function ScanPreviewDialog({
  preview, onClose, onDownload, downloading = false, actions, onContentLoad, onContentError,
}: {
  /** null = closed. */
  preview: ScanPreview | null
  onClose: () => void
  /** Download button handler; omit to hide the button. */
  onDownload?: () => void
  /** The caller is minting the download URL: the button reads "Preparing…" and is disabled. */
  downloading?: boolean
  /** Optional footer under the file (rendered only while the preview is open). */
  actions?: ReactNode
  /** The scan's content was verified and is on screen (an image loaded; a PDF fetched, checked and shown). Fires once per opened preview. */
  onContentLoad?: () => void
  /** The scan could not be loaded (failed image, expired URL, an error page or unreadable bytes). Fires once per opened preview. */
  onContentError?: () => void
}) {
  // The latest callbacks, read when a load finishes (the load effect itself depends only on the file).
  const callbacks = useRef({ onContentLoad, onContentError })
  useEffect(() => { callbacks.current = { onContentLoad, onContentError } })
  const [pdf, setPdf] = useState<PdfLoad | null>(null)
  const [imageFailedFor, setImageFailedFor] = useState<string | null>(null)
  const url = preview?.url
  const isPdf = !!preview?.isPdf

  useEffect(() => {
    if (!url || !isPdf) return
    const ctrl = new AbortController()
    let live = true
    let blobUrl: string | null = null
    void (async () => {
      try {
        const res = await fetch(url, { cache: 'no-store', signal: ctrl.signal })
        if (!res.ok) throw new Error('scan fetch not ok')
        const bytes = new Uint8Array(await res.arrayBuffer())
        if (new TextDecoder().decode(bytes.subarray(0, 5)) !== '%PDF-') throw new Error('not a pdf')
        const { PDFDocument } = await import('pdf-lib')
        const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
        if (doc.getPageCount() < 1) throw new Error('empty pdf')
        // A completion for a preview that is no longer the open one never marks anything.
        if (!live) return
        blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }))
        setPdf({ url, status: 'ready', blobUrl, contentType: res.headers?.get?.('content-type') ?? '' })
        callbacks.current.onContentLoad?.()
      } catch {
        if (!live) return
        setPdf({ url, status: 'failed' })
        callbacks.current.onContentError?.()
      }
    })()
    return () => { live = false; ctrl.abort(); if (blobUrl) URL.revokeObjectURL(blobUrl); setPdf(null) }
  }, [url, isPdf])

  const pdfState = pdf && pdf.url === url ? pdf : null
  const failed = !!preview && (preview.isPdf ? pdfState?.status === 'failed' : imageFailedFor === preview.url)
  return (
    <Dialog open={!!preview} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent showCloseButton={false} aria-describedby={undefined}
        className="flex h-[90dvh] md:h-[85dvh] w-[96vw] md:w-[92vw] max-w-5xl flex-col gap-0 p-0 sm:max-w-5xl">
        <DialogHeader className="flex-row items-center justify-between gap-3 space-y-0 border-b px-4 py-2.5">
          <DialogTitle className="truncate text-sm font-medium">
            {preview?.title}
          </DialogTitle>
          <div className="flex shrink-0 items-center gap-2">
            {preview && (
              <a href={preview.url} target="_blank" rel="noopener noreferrer"
                className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded border border-gray-300 px-2.5 py-1.5 text-xs text-gray-700 hover:bg-gray-50')}>
                Open in new tab
              </a>
            )}
            {preview && onDownload && (
              <button type="button" onClick={onDownload} disabled={downloading}
                className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded border border-gray-300 px-2.5 py-1.5 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50')}>
                {downloading ? 'Preparing…' : 'Download'}
              </button>
            )}
            <DialogClose
              className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center rounded p-2 -m-0.5 hover:bg-gray-100')}
              aria-label="Close preview"
            >✕</DialogClose>
          </div>
        </DialogHeader>
        {preview && (failed ? (
          <div className="min-h-0 flex-1 bg-muted rounded-b-lg flex items-start justify-center p-4">
            <p role="alert" className="text-sm text-red-700">{SCAN_LOAD_FAILED_TEXT}</p>
          </div>
        ) : preview.isPdf ? (
          pdfState?.status === 'ready' ? (
            <iframe src={pdfState.blobUrl} title={preview.title} data-content-type={pdfState.contentType}
              className="min-h-0 flex-1 rounded-b-lg bg-muted" />
          ) : (
            <div className="min-h-0 flex-1 bg-muted rounded-b-lg flex items-start justify-center p-4">
              <p role="status" className="text-sm text-muted-foreground">Loading the scan…</p>
            </div>
          )
        ) : (
          <div className="min-h-0 flex-1 overflow-auto bg-gray-100 rounded-b-lg flex items-start justify-center p-4">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={preview.url} alt={preview.title} className="max-w-full h-auto"
              onLoad={() => callbacks.current.onContentLoad?.()}
              onError={() => { setImageFailedFor(preview.url); callbacks.current.onContentError?.() }} />
          </div>
        ))}
        {preview && actions}
      </DialogContent>
    </Dialog>
  )
}
