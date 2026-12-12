// Test helper for the shared ScanPreviewDialog's verified PDF load: the dialog fetches the PDF itself, checks `%PDF-`, parses it with pdf-lib and
// shows a blob URL. These stubs answer that fetch and the two blob URL functions jsdom lacks. Synthetic bytes only.
import { vi } from 'vitest'
import { PDFDocument } from 'pdf-lib'

export type ScanFetchKind = 'ok' | 'expired' | 'html' | 'unreadable'

export async function validPdfBytes(): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  doc.addPage()
  return doc.save()
}

const text = (s: string) => new TextEncoder().encode(s)

/**
 * Stubs `fetch` for every scan URL: `ok` = a real one-page PDF, `expired` = a 403 (an expired signed URL), `html` = a 200 error page served as text/html,
 * `unreadable` = a 200 whose bytes start with %PDF- but cannot be parsed. Returns the fetch mock and the blob URL spies.
 */
export async function stubScanFetch(kind: ScanFetchKind | ((url: string) => ScanFetchKind) = 'ok') {
  const pdf = await validPdfBytes()
  const fetchMock = vi.fn(async (url: string) => {
    const k = typeof kind === 'function' ? kind(url) : kind
    const mk = (status: number, body: Uint8Array, type: string) => ({
      ok: status >= 200 && status < 300, status,
      headers: { get: (n: string) => (n.toLowerCase() === 'content-type' ? type : null) },
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    })
    if (k === 'expired') return mk(403, text('{"error":"expired"}'), 'application/json')
    if (k === 'html') return mk(200, text('<!doctype html><html><body>Not found</body></html>'), 'text/html')
    if (k === 'unreadable') return mk(200, text('%PDF-1.7 this is not a pdf'), 'application/pdf')
    return mk(200, pdf, 'application/pdf')
  })
  const create = vi.fn((_b: Blob) => `blob:scan-${create.mock.calls.length}`)
  const revoke = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
  Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke })
  return { fetchMock, create, revoke }
}
