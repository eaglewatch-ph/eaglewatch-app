// lib/employees/combined-pdf.ts
// Pure core of the 201 Files "download selected as one PDF": a cover page (guard code, the files included, the files skipped, when it was
// made) followed by each selected scan in the order given. PDFs are merged page by page, JPEG / PNG / WebP scans become one page each (a
// WebP is re-encoded to JPEG with sharp first); anything else, or a file that will not open, is skipped and named on the cover. No
// storage or database I/O: the route reads the objects and passes the bytes in.
// Server only: sharp must never reach a client bundle (the build then fails), so the file limit the tab shows lives in ./document-file.
import 'server-only'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'

// A PNG is decoded pixel by pixel by pdf-lib and a WebP by sharp (JPEG data is embedded as is), so the decoded pixels of one pack are
// capped, read from each header.
const MAX_DECODED_PIXELS = 40_000_000
// signature, then the first chunk: length 13, type IHDR
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]
/** Width x height from the IHDR chunk (bytes 16 to 23); null when the file does not start like a PNG. */
const pngPixels = (b: Uint8Array) => {
  if (b.length < 24 || PNG_HEAD.some((x, i) => b[i] !== x)) return null
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  return v.getUint32(16) * v.getUint32(20)
}

/** RIFF container holding a WebP. sharp picks its decoder from the bytes, so a file only LABELLED image/webp (an SVG, a TIFF) must not reach it. */
const isWebp = (b: Uint8Array) => b.length >= 12 && String.fromCharCode(...b.subarray(0, 4), ...b.subarray(8, 12)) === 'RIFFWEBP'

/** `note`: a plain warning printed beside the label on the cover. */
export type CombinedPdfItem = { label: string; mimeType: string | null; bytes: Uint8Array; note?: string }
export type CombinedPdfSkipped = { label: string; reason: string }

// Standard fonts draw WinAnsi only: anything else would throw mid-document.
const safe = (s: string) => s.replace(/[^\x20-\x7e]/g, '?')

const PAGE_W = 595.28
const PAGE_H = 841.89
const MARGIN = 40

/** Pages and the names of what could not be added. `included` lists labels in page order. */
export async function buildCombinedPdf(input: {
  guardCode: string | null
  generatedAtText: string
  items: CombinedPdfItem[]
  /** Files the caller could not read at all (missing object): named on the cover with the rest. */
  unreadable?: CombinedPdfSkipped[]
}): Promise<{ bytes: Uint8Array; included: string[]; skipped: CombinedPdfSkipped[] }> {
  const body = await PDFDocument.create()
  const included: string[] = []
  const notes = new Map<number, string>()
  const skipped: CombinedPdfSkipped[] = [...(input.unreadable ?? [])]

  let decodedPixels = 0
  /** Counts an image's pixels against the pack's cap before it is decoded; false = skipped and named. */
  const fits = (label: string, pixels: number) => {
    if (decodedPixels + pixels > MAX_DECODED_PIXELS) {
      skipped.push({ label, reason: pixels > MAX_DECODED_PIXELS ? 'Image too large to merge' : 'Total size limit reached: download it on its own' })
      return false
    }
    decodedPixels += pixels
    return true
  }
  for (const it of input.items) {
    try {
      if (it.mimeType === 'application/pdf') {
        const src = await PDFDocument.load(it.bytes)
        for (const p of await body.copyPages(src, src.getPageIndices())) body.addPage(p)
      } else if (it.mimeType === 'image/jpeg' || it.mimeType === 'image/png' || it.mimeType === 'image/webp') {
        let bytes = it.bytes
        if (it.mimeType === 'image/png') {
          const pixels = pngPixels(bytes)
          if (pixels === null) throw new Error('not a PNG')
          if (!fits(it.label, pixels)) continue
        } else if (it.mimeType === 'image/webp') {
          if (!isWebp(bytes)) throw new Error('not a WebP')
          const sharp = (await import('sharp')).default
          const photo = sharp(bytes)
          const { width, height } = await photo.metadata() // header only: nothing is decoded yet
          if (!width || !height) throw new Error('not an image')
          if (!fits(it.label, width * height)) continue
          bytes = await photo.rotate().flatten({ background: '#ffffff' }).jpeg({ quality: 85 }).toBuffer()
        }
        const img = it.mimeType === 'image/png' ? await body.embedPng(bytes) : await body.embedJpg(bytes)
        const scale = Math.min((PAGE_W - 2 * MARGIN) / img.width, (PAGE_H - 2 * MARGIN) / img.height, 1)
        const w = img.width * scale
        const h = img.height * scale
        const page = body.addPage([PAGE_W, PAGE_H])
        page.drawImage(img, { x: (PAGE_W - w) / 2, y: (PAGE_H - h) / 2, width: w, height: h })
      } else {
        skipped.push({ label: it.label, reason: 'File type cannot be merged' })
        continue
      }
      included.push(it.label)
      if (it.note) notes.set(included.length - 1, it.note)
    } catch {
      skipped.push({ label: it.label, reason: 'File could not be read' })
    }
  }

  const out = await PDFDocument.create()
  const font = await out.embedFont(StandardFonts.Helvetica)
  const bold = await out.embedFont(StandardFonts.HelveticaBold)
  let page = out.addPage([PAGE_W, PAGE_H])
  let y = PAGE_H - MARGIN
  const line = (text: string, o: { size?: number; bold?: boolean } = {}) => {
    const size = o.size ?? 11
    if (y < MARGIN + size) { page = out.addPage([PAGE_W, PAGE_H]); y = PAGE_H - MARGIN }
    y -= size + 4
    page.drawText(safe(text).slice(0, 95), { x: MARGIN, y, size, font: o.bold ? bold : font, color: rgb(0, 0, 0) })
  }
  line('201 Files: combined documents', { size: 18, bold: true })
  line(`Guard code: ${input.guardCode ?? 'not set'}`)
  line(`Generated: ${input.generatedAtText}`)
  line('')
  line(`Included (${included.length})`, { bold: true })
  // a long document name must not push the reason or warning off the line
  const entry = (label: string, detail: string) => {
    const text = `- ${label}: ${detail}`
    if (text.length <= 95) line(text)
    else { line(`- ${label}:`); line(`  ${detail}`) }
  }
  included.forEach((l, i) => { const note = notes.get(i); if (note) entry(l, note); else line(`- ${l}`) })
  if (included.length === 0) line('Nothing could be included.')
  if (skipped.length > 0) {
    line('')
    line(`Skipped (${skipped.length})`, { bold: true })
    for (const s of skipped) entry(s.label, s.reason)
  }
  if (body.getPageCount() > 0) for (const p of await out.copyPages(body, body.getPageIndices())) out.addPage(p)
  return { bytes: await out.save(), included, skipped }
}
