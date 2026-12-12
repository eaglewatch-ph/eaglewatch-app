// lib/awol/print-pack-server.test.ts
// assemblePrintPack's 500s must carry a fixed sentence, never the renderer's / merger's own exception text.
import { describe, it, expect, vi, beforeEach } from 'vitest'

let renderThrows: Error | null = null
let mergeThrows: Error | null = null

vi.mock('server-only', () => ({}))
vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: async () => { if (renderThrows) throw renderThrows; return Buffer.from('env') },
}))
vi.mock('@/lib/awol/envelope-sheet', () => ({ EnvelopeSheetPdf: () => null }))
vi.mock('@/lib/awol/pack-queries', () => ({ loadPackInputs: async () => ({ notices: [], riders: [] }) }))
vi.mock('@/lib/awol/transmittal-generate', () => ({ generateAndStoreTransmittal: async () => null }))
vi.mock('@/lib/awol/print-pack', () => ({
  buildPackManifest: () => [{ pdfPath: 'b1/c1/1.pdf', name: 'Test Guard', sequence: 1, kind: 'notice' }],
  mergePdfBuffers: async () => { if (mergeThrows) throw mergeThrows; return new Uint8Array([1]) },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'b1', week_of: '2026-10-05', status: 'approved', transmittal_pdf_path: 'b1/t.pdf' } }) }) }),
    }),
    storage: { from: () => ({ download: async () => ({ data: { arrayBuffer: async () => new ArrayBuffer(2) }, error: null }) }) },
  }),
}))

import { assemblePrintPack } from './print-pack-server'

beforeEach(() => {
  renderThrows = null; mergeThrows = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('assemblePrintPack — error text', () => {
  it('an envelope render exception becomes a fixed message and is logged server-side', async () => {
    renderThrows = new Error('Cannot read properties of undefined (reading "x") at /app/node_modules/@react-pdf')
    expect(await assemblePrintPack('b1')).toEqual({ ok: false, status: 500, error: 'Could not render the envelope sheet. Please try again.' })
    expect(console.error).toHaveBeenCalledWith('[awol-print-pack] envelope sheet render failed', { batchId: 'b1', error: renderThrows })
  })

  it('a merge exception becomes a fixed message and is logged server-side', async () => {
    mergeThrows = new Error('Invalid PDF structure at offset 12')
    expect(await assemblePrintPack('b1')).toEqual({ ok: false, status: 500, error: 'Could not merge the print pack PDF. Please try again.' })
    expect(console.error).toHaveBeenCalledWith('[awol-print-pack] pack merge failed', { batchId: 'b1', error: mergeThrows })
  })

  it('success is unchanged', async () => {
    const r = await assemblePrintPack('b1')
    expect(r).toMatchObject({ ok: true, filename: 'awol-print-pack-2026-10-05.pdf' })
  })
})
