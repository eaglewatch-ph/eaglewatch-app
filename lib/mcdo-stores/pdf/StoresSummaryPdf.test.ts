// @vitest-environment node
// Render smoke + label pins for the McDonald's Stores PDF Document (mirrors PsStoresSummaryPdf.test.ts).
import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import type { ReactNode } from 'react'
import { StoresSummaryPdf } from './StoresSummaryPdf'
import type { StoresPdfData } from '@/lib/store-shifts/pdf/build'
import { deltaText } from '@/lib/store-shifts/delta-cell'

const data: StoresPdfData = {
  refDate: '2026-10-05',
  authAsOf: '2026-09-01',
  authIsToday: false,
  totals: { posts: 20, stores: 10, storesListed: 11, day: 8, night: 12, manHours: 220, relievers: '5.5', vacancies: 1, slots: '2/3' },
  matrix: [{ region: 'NCR', hours: 12, shift: 'Dayshift', count: 1, regionTotal: 1 }],
  manHours: [{ region: 'NCR', scheduled: 100, authorized: 90, delta: 10, weekly: 700 }],
  relievers: [{ region: 'NCR', day: '1', night: '1', total: '2' }],
  recon: [{ region: 'NCR', schedDay: 4, idofDay: 3, schedNight: 5, idofNight: 2 }],
  stores: [],
  dq: [],
  filterNote: null,
  tempNote: 'Not included: −1 temporary reduction · 1 store',
  coverageNote: 'Scheduled fully covers 3 of 4 stores. 1 can be filled in bulk',
  closedNote: 'Includes 2 stores closed since this date.',
}

// Every string in the (un-rendered) element tree.
function textsOf(node: ReactNode, out: string[] = []): string[] {
  if (typeof node === 'string' || typeof node === 'number') out.push(String(node))
  else if (Array.isArray(node)) node.forEach((n) => textsOf(n, out))
  else if (node && typeof node === 'object' && 'props' in node) textsOf((node.props as { children?: ReactNode }).children, out)
  return out
}

describe('StoresSummaryPdf', () => {
  it('uses the shared authorization labels, the weekly reconciliation caption and both notes', () => {
    const texts = textsOf(StoresSummaryPdf({ data, generatedAt: 'x' }))
    expect(texts).toContain('Authorized man-hrs (IDOF ledger)')
    expect(texts).toContain('Scheduled (duty windows)')
    expect(texts).not.toContain('Authorized (IDOF)')
    expect(texts).toContain('Scheduled vs IDOF-authorized')
    expect(texts).toContain('IDOF posts in the week of Sep 1, 2026')
    expect(texts).toContain(data.tempNote)
    expect(texts).toContain(data.coverageNote)
    expect(texts).toContain(data.closedNote)
  })

  it('renders the coverage note right after the temporary note, and omits it when null', () => {
    const texts = textsOf(StoresSummaryPdf({ data, generatedAt: 'x' }))
    expect(texts.indexOf(data.coverageNote as string)).toBe(texts.indexOf(data.tempNote as string) + 1)
    const none = textsOf(StoresSummaryPdf({ data: { ...data, coverageNote: null }, generatedAt: 'x' }))
    expect(none.some((t) => t.startsWith('Scheduled fully covers'))).toBe(false)
  })

  it('man-hours Δ cells use the shared deltaText (thousands grouping, rounded)', () => {
    const deltas = [1234.6, -2500]
    const manHours = deltas.map((delta, i) => ({ region: `Area ${i}`, scheduled: 0, authorized: 0, delta, weekly: 0 }))
    const texts = textsOf(StoresSummaryPdf({ data: { ...data, manHours }, generatedAt: 'x' }))
    for (const d of deltas) expect(texts).toContain(deltaText(d))
    expect(texts).toContain('+1,235')
    expect(texts).toContain('-2,500')
  })

  it('the meta row reads "Stores with a post" with "X of N" against the whole list', () => {
    // The meta rows travel as the Letterhead's `meta` prop, not as children, so find that element.
    const metaOf = (node: ReactNode): { label: string; value: string }[] | null => {
      if (Array.isArray(node)) { for (const n of node) { const m = metaOf(n); if (m) return m } return null }
      if (node && typeof node === 'object' && 'props' in node) {
        const p = node.props as { meta?: { label: string; value: string }[]; children?: ReactNode }
        return p.meta ?? metaOf(p.children)
      }
      return null
    }
    const meta = metaOf(StoresSummaryPdf({ data, generatedAt: 'x' }))!
    expect(meta).toContainEqual({ label: 'Stores with a post', value: '10 of 11' })
    expect(meta.some((m) => m.label === 'Stores')).toBe(false)
  })

  it('renders neither the temporary nor the closed-stores note when both are null', () => {
    const texts = textsOf(StoresSummaryPdf({ data: { ...data, tempNote: null, closedNote: null }, generatedAt: 'x' }))
    expect(texts.some((t) => t.startsWith('Not included'))).toBe(false)
    expect(texts.some((t) => t.startsWith('Includes '))).toBe(false)
  })

  // The built-in Helvetica is WinAnsi-only and cannot show Δ (the man-hours header, rendered because data.manHours has a row) or ≠
  // (the hours-drift data-quality detail). An embedded TrueType subset (/FontFile2) is the signal that Arimo was registered AND applied.
  it('renders to a real PDF with the notes present, embedding a real font for Δ and ≠', async () => {
    const withDq: StoresPdfData = { ...data, dq: [{ store: 'McDo Ayala', region: 'NCR', detail: 'IDOF 10h ≠ window 12h' }] }
    expect(withDq.dq.some((d) => d.detail.includes('≠'))).toBe(true) // fixture really carries the glyph
    const buf = await renderToBuffer(StoresSummaryPdf({ data: withDq, generatedAt: 'Oct 5, 2026, 6:00 PM' }))
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(buf.toString('latin1')).toContain('/FontFile2')
  }, 20000)
})
