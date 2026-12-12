import { describe, expect, it } from 'vitest'
import { chunkRows, IMPORT_CHUNK_SIZE, MAX_CHUNK_ROWS, matchRatePct, toChunkRow, validateChunk, type ImportChunkRow } from '../chunks'
import { FORMAT_VERSION } from '../desc-sig'
import type { McdoResponseRow } from '../reduce-workbook'

const row = (i: number): ImportChunkRow => ({
  responseId: String(i), storeNumber: '101', dateReported: '2026-10-05', whenDate: null, mcdoType: 'Theft Incident', agency: 'EAGLEWATCH',
  whenTime: null, descSig: null, descNums: null, numsOverflow: false, descFormat: null,
})

describe('chunking', () => {
  it('imports 16 300 rows in at most 9 chunks of at most 2 000', () => {
    const rows = Array.from({ length: 16_300 }, (_, i) => row(i + 1))
    const chunks = chunkRows(rows)
    expect(chunks.length).toBeLessThanOrEqual(9)
    expect(Math.max(...chunks.map((c) => c.length))).toBeLessThanOrEqual(IMPORT_CHUNK_SIZE)
    expect(chunks.flat()).toHaveLength(16_300)
    expect(IMPORT_CHUNK_SIZE).toBeLessThanOrEqual(MAX_CHUNK_ROWS)
  })

  it('toChunkRow keeps only the matching and fingerprint fields, even if the reducer ever returns more', () => {
    const wide = { ...row(1), narrative: 'Another agency report text', who: 'Some Person' } as unknown as McdoResponseRow
    expect(Object.keys(toChunkRow(wide)).sort()).toEqual(
      ['agency', 'dateReported', 'descFormat', 'descNums', 'descSig', 'mcdoType', 'numsOverflow', 'responseId', 'storeNumber', 'whenDate', 'whenTime'],
    )
  })
})

describe('validateChunk', () => {
  it('accepts clean rows', () => {
    const r = validateChunk([row(1), { ...row(2), dateReported: null, mcdoType: null }])
    expect('ok' in r && r.rows).toHaveLength(2)
  })

  it('refuses a chunk whose row carries a narrative or any other extra field', () => {
    for (const extra of ['narrative', 'what', 'description', 'guardName']) {
      const r = validateChunk([row(1), { ...row(2), [extra]: 'text' }])
      expect(r).toEqual({ error: expect.stringContaining('field the import does not accept') })
    }
  })

  it('refuses empty, oversized, and malformed chunks', () => {
    expect(validateChunk([])).toHaveProperty('error')
    expect(validateChunk('rows')).toHaveProperty('error')
    expect(validateChunk(Array.from({ length: MAX_CHUNK_ROWS + 1 }, (_, i) => row(i)))).toHaveProperty('error')
    expect(validateChunk([{ ...row(1), responseId: '' }])).toHaveProperty('error')
    expect(validateChunk([{ ...row(1), responseId: 'x'.repeat(41) }])).toHaveProperty('error')
    expect(validateChunk([{ ...row(1), dateReported: '2026-02-30' }])).toHaveProperty('error')
    expect(validateChunk([{ ...row(1), agency: 'a'.repeat(201) }])).toHaveProperty('error')
    expect(validateChunk([null])).toHaveProperty('error')
  })
})

describe('validateChunk: description fingerprint transport (#2387)', () => {
  // Failure caught: a hostile or buggy client smuggles text, another agency's fingerprint or an out-of-range hash into the database.
  const printed = (o: Partial<ImportChunkRow> = {}): ImportChunkRow => ({
    ...row(1), whenTime: '19:30', descSig: [-2147483648, -5, 0, 7, 2147483647], descNums: ['19:30', '2'], numsOverflow: false, descFormat: FORMAT_VERSION, ...o,
  })

  it('accepts a signature with high-bit (negative) and boundary hashes on an EAGLEWATCH row, as sent, and old rows without the keys', () => {
    const r = validateChunk([printed(), { responseId: '2', storeNumber: '1', dateReported: null, whenDate: null, mcdoType: null, agency: 'eaglewatch ' }])
    expect('ok' in r && r.rows[0]).toMatchObject({ descSig: [-2147483648, -5, 0, 7, 2147483647], descNums: ['19:30', '2'], whenTime: '19:30' })
    expect('ok' in r && r.rows[1]).toMatchObject({ descSig: null, descNums: null, descFormat: null, numsOverflow: false })
  })

  it('refuses a fingerprint on another agency\'s row', () => {
    expect(validateChunk([printed({ agency: 'GRANDEUR' })])).toEqual({ error: expect.stringContaining('agency') })
  })

  it('refuses text where numbers belong, an unsorted or oversized signature, a non-integer or out-of-range hash, and a foreign format', () => {
    const bad: Array<Partial<ImportChunkRow>> = [
      { descNums: ['camera down'] as string[] },
      { descNums: ['2', '19:30'] },
      { descSig: [5, 1] },
      { descSig: [1, 1] },
      { descSig: [1.5] },
      { descSig: [2147483648] },
      { descSig: Array.from({ length: 65 }, (_, i) => i) },
      { descNums: Array.from({ length: 33 }, (_, i) => String(1000 + i)) },
      { descFormat: 1 }, // written under the earlier number-reading rules (R6-B1)
      { descFormat: 3 },
      { whenTime: '8:15 PM' },
      { descFormat: null },
    ]
    for (const b of bad) expect(validateChunk([printed(b)]), JSON.stringify(b).slice(0, 40)).toHaveProperty('error')
  })
})

describe('matchRatePct', () => {
  it('is matched over EAGLEWATCH rows with one decimal, and 0 for none', () => {
    expect(matchRatePct(2, 3)).toBe(66.7)
    expect(matchRatePct(0, 0)).toBe(0)
    expect(matchRatePct(3467, 3467)).toBe(100)
  })
})
