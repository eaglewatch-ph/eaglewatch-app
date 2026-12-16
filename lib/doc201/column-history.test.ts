import { describe, it, expect } from 'vitest'
import { computeColumnDropHistory, type ColumnHistoryBatch } from './column-history'

/** Newest-first, like getCommittedBatches returns. */
function batch(
  importDate: string,
  absentColumns: string[] | null,
  fileDate: string | null = importDate,
): ColumnHistoryBatch {
  return { importDate, fileDate, absentColumns }
}

describe('computeColumnDropHistory', () => {
  it('returns nothing when no column was ever dropped', () => {
    const h = computeColumnDropHistory([batch('2026-08-12', []), batch('2026-08-05', [])])
    expect(h.columns).toEqual([])
    expect(h.considered).toBe(2)
    expect(h.unrecorded).toBe(0)
  })

  it('counts only imports that recorded column presence', () => {
    // The real 2026-08-14 prod shape: 4 committed batches, 2 of which predate
    // absentOptionalColumns being recorded. The honest rate is 1-of-2, not 1-of-4.
    const h = computeColumnDropHistory([
      batch('2026-08-12', ['medical_cert', 'chest_xray']),
      batch('2026-08-05', []),
      batch('2026-07-27', null),
      batch('2026-07-20', null),
    ])
    expect(h.considered).toBe(2)
    expect(h.unrecorded).toBe(2)
    const ape = h.columns.find((c) => c.key === 'medical_cert')!
    expect(ape.dropped).toBe(1)
    expect(ape.considered).toBe(2)
  })

  it('excludes unrecorded batches from the marks strip entirely', () => {
    const h = computeColumnDropHistory([
      batch('2026-08-12', ['lesc']),
      batch('2026-07-27', null),
    ])
    // One recorded batch → one mark. An unrecorded batch must not appear as a
    // "carried" dot, which would read as evidence it arrived.
    expect(h.columns[0].marks).toEqual([
      { importDate: '2026-08-12', fileDate: '2026-08-12', dropped: true },
    ])
  })

  it('omits columns that were never dropped', () => {
    const h = computeColumnDropHistory([batch('2026-08-12', ['medical_cert'])])
    expect(h.columns.map((c) => c.key)).toEqual(['medical_cert'])
  })

  it('measures the current run from the newest recorded import', () => {
    const h = computeColumnDropHistory([
      batch('2026-08-12', ['medical_cert']),
      batch('2026-08-05', ['medical_cert']),
      batch('2026-07-29', []),
      batch('2026-07-22', ['medical_cert']),
    ])
    const ape = h.columns[0]
    expect(ape.dropped).toBe(3)
    expect(ape.currentRun).toBe(2)
    expect(ape.longestRun).toBe(2)
  })

  it('reports currentRun 0 when the newest import carried the column again', () => {
    const h = computeColumnDropHistory([
      batch('2026-08-12', []),
      batch('2026-08-05', ['chest_xray']),
      batch('2026-07-29', ['chest_xray']),
    ])
    const chest = h.columns[0]
    expect(chest.currentRun).toBe(0)
    expect(chest.longestRun).toBe(2)
    expect(chest.dropped).toBe(2)
  })

  it('ranks an actively-missing column above a more frequently dropped one', () => {
    // LESC dropped 3 times but arrived in the newest import; APE dropped twice
    // and is missing right now. APE is the live problem.
    const h = computeColumnDropHistory([
      batch('2026-08-12', ['medical_cert']),
      batch('2026-08-05', ['medical_cert', 'lesc']),
      batch('2026-07-29', ['lesc']),
      batch('2026-07-22', ['lesc']),
    ])
    expect(h.columns.map((c) => c.key)).toEqual(['medical_cert', 'lesc'])
    expect(h.columns[0].currentRun).toBe(2)
    expect(h.columns[0].dropped).toBe(2)
    expect(h.columns[1].currentRun).toBe(0)
    expect(h.columns[1].dropped).toBe(3)
  })

  it('orders columns dropped together alphabetically, so the row order is stable', () => {
    const h = computeColumnDropHistory([batch('2026-08-12', ['medical_cert', 'chest_xray'])])
    expect(h.columns.map((c) => c.label)).toEqual(['APE', 'Chest PA'])
  })

  it('handles no batches, and batches that all predate recording', () => {
    expect(computeColumnDropHistory([])).toEqual({ considered: 0, unrecorded: 0, columns: [] })
    const h = computeColumnDropHistory([batch('2026-07-27', null), batch('2026-07-20', null)])
    expect(h).toEqual({ considered: 0, unrecorded: 2, columns: [] })
  })

  it('treats an undefined absentColumns the same as null', () => {
    const h = computeColumnDropHistory([
      { importDate: '2026-08-12', fileDate: null },
      batch('2026-08-05', ['lesc']),
    ])
    expect(h.considered).toBe(1)
    expect(h.unrecorded).toBe(1)
  })

  it('ignores keys outside the requested set', () => {
    const h = computeColumnDropHistory(
      [batch('2026-08-12', ['medical_cert', 'chest_xray'])],
      ['chest_xray'],
    )
    expect(h.columns.map((c) => c.key)).toEqual(['chest_xray'])
  })

  // Failure caught: batches imported before the training certificate existed could not list it as absent, so the drop rate counted them as
  // carrying it (or, were they read as misses, reported Training missing from every earlier export).
  it('leaves a batch that could not record a column out of that column\'s counts', () => {
    const old = (d: string): ColumnHistoryBatch => ({ importDate: d, fileDate: d, absentColumns: [], unrecordedColumns: ['training_sbr'] })
    const h = computeColumnDropHistory([
      batch('2026-12-15', ['training_sbr']),
      old('2026-12-01'),
      old('2026-11-17'),
    ])
    const training = h.columns.find((c) => c.key === 'training_sbr')!
    expect(training.dropped).toBe(1)
    expect(training.considered).toBe(1)
    expect(training.marks).toHaveLength(1)
  })
})
