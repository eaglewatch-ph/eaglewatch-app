import { describe, it, expect } from 'vitest'
import sharp from 'sharp'
import { PDFDocument, PDFName, PDFDict, PDFRawStream } from 'pdf-lib'
import { renderDmcBuffer, renderSignedDmcBuffer } from '../../render'
import { parseSignatureDataUrl, reencodeSignaturePng } from '../../signature-image'

// The portal action only ever hands react-pdf the server re-encoded PNG
// (lib/dmc/signature-image.ts). Prove that value really renders as an image
// in the signed DMC — not just that the action passes it along.
const PROPS = {
  title: 'Planet Sports Detachment Manhour Chart (BILLING)', rev: 'REV 00-03-20',
  branchName: 'PS Robinsons Place Iloilo', storeGroup: '22', cluster: 'Iloilo',
  periodCode: '2026-09B', periodStartLabel: 'Sep 16, 2026', periodEndLabel: 'Sep 30, 2026',
  dates: [], guards: [], dailyTotals: [], preparedBy: 'A', reviewedBy: 'B', approvedBy: '',
} as never

async function imageCount(buf: Buffer): Promise<number> {
  const pdf = await PDFDocument.load(buf)
  expect(pdf.getPageCount()).toBe(1)
  const xobjects = pdf.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)
  return (xobjects?.keys() ?? []).filter((k) => {
    const obj = xobjects!.lookup(k)
    return obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')
  }).length
}

describe('signed DMC with a re-encoded portal signature', () => {
  it('renders one page carrying exactly one more image than the unsigned sheet (the signature)', async () => {
    const stroke = await sharp({ create: { width: 200, height: 6, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } }).png().toBuffer()
    const pad = await sharp({ create: { width: 420, height: 160, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: stroke, left: 20, top: 40 }]).png().toBuffer()
    const sig = await reencodeSignaturePng(parseSignatureDataUrl('data:image/png;base64,' + pad.toString('base64'))!)
    expect(sig).not.toBeNull()

    const unsigned = await imageCount(await renderDmcBuffer(PROPS))
    const signed = await imageCount(await renderSignedDmcBuffer(PROPS, sig!.dataUrl, 'Juan Dela Cruz'))
    expect(signed).toBe(unsigned + 1)
  })
})
