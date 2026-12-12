// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { renderToBuffer } from '@react-pdf/renderer'
import BringOriginalsPdf from './BringOriginalsPdf'
import type { BringSheetDetachment } from '@/lib/doc201/bring-originals-sheet'

const det = (name: string, guards: number): BringSheetDetachment => ({
  detachmentId: name, detachmentName: name,
  guards: Array.from({ length: guards }, (_, i) => ({ employeeId: `${name}${i}`, name: `Guard ${i}`, guardCode: `C${i}`, items: [{ label: 'NBI', detail: 'promised Nov 5, 4d late (by the guard)', tone: 'red' as const }, { label: 'APE', detail: 'no date promised', tone: 'amber' as const }] })),
  counts: { guards, documents: guards * 2, overdue: guards, unpromised: guards },
})
const pageCount = async (data: Parameters<typeof BringOriginalsPdf>[0]['data']) => {
  const { PDFDocument } = await import('pdf-lib')
  return (await PDFDocument.load(await renderToBuffer(BringOriginalsPdf({ data })))).getPageCount()
}

// Walks the element tree (plain react-pdf host elements; function components such as Letterhead are not expanded) and joins its text.
const textOf = (node: any): string =>
  node == null || typeof node === 'boolean' ? '' : typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(textOf).join('') : textOf(node.props?.children)

describe('BringOriginalsPdf role tag', () => {
  it('prints the role in muted brackets after a non-guard name and nothing after a guard', async () => {
    const d = det('A', 3)
    d.guards[0].name = 'Super Sam'; d.guards[0].roleTag = 'Supervisor'
    d.guards[1].name = 'Guard Gil'
    d.guards[2].name = 'Assistant Ada'; d.guards[2].roleTag = 'SA'
    const data = { generatedOn: 'Nov 9, 2026', paper: 'LETTER' as const, detachments: [d] }
    const text = textOf(BringOriginalsPdf({ data }))
    expect(text).toContain('Super Sam (Supervisor)')
    expect(text).toContain('Assistant Ada (SA)')
    expect(text).toContain('Guard Gil')
    expect(text).not.toContain('Guard Gil (')
    // ...and the tagged sheet still renders.
    const { PDFDocument } = await import('pdf-lib')
    expect((await PDFDocument.load(await renderToBuffer(BringOriginalsPdf({ data })))).getPageCount()).toBe(1)
  }, 20000)
})

describe('BringOriginalsPdf', () => {
  it('renders one page-run per detachment', async () => {
    expect(await pageCount({ generatedOn: 'Nov 9, 2026', paper: 'LETTER', detachments: [det('A', 2), det('B', 3)] })).toBe(2)
  }, 20000)
  it('a long list runs on to further pages', async () => {
    expect(await pageCount({ generatedOn: 'Nov 9, 2026', paper: 'LETTER', detachments: [det('A', 60)] })).toBeGreaterThan(1)
  }, 30000)
  it('prints an explicit empty page when nothing is outstanding', async () => {
    expect(await pageCount({ generatedOn: 'Nov 9, 2026', paper: 'LEGAL', detachments: [] })).toBe(1)
  }, 20000)
})
