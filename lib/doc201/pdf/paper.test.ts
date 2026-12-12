import { describe, it, expect } from 'vitest'
import { parsePaperParam, PAPER_LABELS, PAPER_WIDTH_PT, DEFAULT_PAPER } from './paper'

describe('parsePaperParam', () => {
  it('defaults to LETTER when absent, blank or unrecognised', () => {
    // The routes must degrade to a valid sheet rather than 4xx — same contract
    // as parseDocTypesParam next door.
    expect(parsePaperParam(null)).toBe('LETTER')
    expect(parsePaperParam(undefined)).toBe('LETTER')
    expect(parsePaperParam('')).toBe('LETTER')
    expect(parsePaperParam('  ')).toBe('LETTER')
    expect(parsePaperParam('a4')).toBe('LETTER')
    expect(parsePaperParam('LEGAL; DROP TABLE')).toBe('LETTER')
    expect(DEFAULT_PAPER).toBe('LETTER')
  })

  it('accepts legal case-insensitively and with surrounding space', () => {
    expect(parsePaperParam('legal')).toBe('LEGAL')
    expect(parsePaperParam('LEGAL')).toBe('LEGAL')
    expect(parsePaperParam(' Legal ')).toBe('LEGAL')
  })

  it('pins that both sizes share one width', () => {
    // THE load-bearing fact of this whole feature: LETTER 612x792 and LEGAL
    // 612x1008 differ only in height, so one set of column widths serves both
    // and there is no second layout to maintain. If @react-pdf ever changed a
    // size, or someone added A4 (595pt) to this union, every column assertion
    // in Detachment201Pdf.test.ts would silently be measuring the wrong page.
    expect(PAPER_WIDTH_PT).toBe(612)
  })

  it("labels both options in the operator's words, not the renderer's", () => {
    expect(PAPER_LABELS.LETTER).toMatch(/Letter/)
    expect(PAPER_LABELS.LEGAL).toMatch(/Long bond/)
  })
})
