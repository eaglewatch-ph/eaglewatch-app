import { describe, it, expect } from 'vitest'
import { PDFDocument, PDFRawStream, decodePDFRawStream } from 'pdf-lib'
import { renderDmcBuffer } from '../../render'
import { aggregateDmc } from '../../generate'
import { datesInRange } from '../../period'
import type { DmcEntry } from '../../types'
import type { DmcPdfProps } from '../DmcPdf'

/** Every printed text. react-pdf writes the built-in Helvetica as hex bytes inside TJ arrays, one array per word. */
async function printedText(buf: Buffer): Promise<string[]> {
  const pdf = await PDFDocument.load(buf)
  const words = pdf.context.enumerateIndirectObjects().flatMap(([, obj]) => {
    if (!(obj instanceof PDFRawStream)) return []
    const content = Buffer.from(decodePDFRawStream(obj).decode()).toString('latin1')
    return [...content.matchAll(/\[([^\]]*)\]\s*TJ/g)].map((tj) =>
      [...tj[1].matchAll(/<([0-9a-f]*)>/gi)].map((hex) => Buffer.from(hex[1], 'hex').toString('latin1')).join(''))
  })
  // A later word of the same text starts with its space.
  return words.reduce<string[]>((out, w) => (w.startsWith(' ') && out.length > 0 ? [...out.slice(0, -1), out.at(-1) + w] : [...out, w]), [])
}

const dates = datesInRange('2026-09-16', '2026-09-17')
const row = (guard: string, work_date: string, shift: string): DmcEntry => ({
  guard_id: guard, detachment_id: 'd1', work_date, shift, hours_rendered: 12, hours_worked: 12, status: 'present', is_extension: false,
  employees: { guard_code: guard, first_name: 'Test', middle_name: null, last_name: 'Guard' + guard, shift: 'DS' },
})

function chart(): DmcPdfProps {
  const a = aggregateDmc([
    row('A', '2026-09-16', 'DS'), row('A', '2026-09-17', 'NS'),
    row('B', '2026-09-16', 'NS'), row('B', '2026-09-17', 'DS'),
  ], dates)
  return {
    title: 'Test Detachment Manhour Chart (PAYROLL)', branchName: 'Test Branch', storeGroup: '1', cluster: 'Test City',
    periodCode: '2026-09B', periodStartLabel: 'Sep 16, 2026', periodEndLabel: 'Sep 17, 2026',
    dates, guards: a.guards, dailyTotals: a.dailyTotals, preparedBy: 'A', reviewedBy: 'B', approvedBy: '',
  }
}

describe('DMC PDF Day and Night sections', () => {
  it('a both-shift site prints both sections, both rows of each guard, and the grand sums', async () => {
    const text = await printedText(await renderDmcBuffer(chart()))
    expect(text).toEqual(expect.arrayContaining(['DAY SHIFT', 'NIGHT SHIFT', 'Day total', 'Night total', '48.00', 'Grand Total']))
    expect(text.filter((t) => t === 'GuardA')).toHaveLength(2)
    expect(text.filter((t) => t === 'GuardB')).toHaveLength(2)
  })

  it('a chart saved before shiftByDate reprints as one list with the old last row', async () => {
    const props = chart()
    const saved = { ...props, guards: props.guards.map(({ shiftByDate: _omit, ...g }) => ({ ...g, shift: 'DS' as const })) }
    const text = await printedText(await renderDmcBuffer(saved))
    expect(text.filter((t) => t === 'GuardA')).toHaveLength(1)
    expect(text).toContain('Grand Total')
    for (const added of ['DAY SHIFT', 'NIGHT SHIFT', 'Day total', 'Night total', '48.00']) expect(text).not.toContain(added)
  })
})
