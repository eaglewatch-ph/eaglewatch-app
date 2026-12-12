import { describe, it, expect } from 'vitest'
import { boundFilenameDate, checkFileDate, conflictWorsened, type CommittedBatchSummary } from './file-date-check'

const b = (fileDate: string | null, importedAt: string, name = 'list.xls'): CommittedBatchSummary => ({
  fileDate,
  importedAt,
  sourceFilename: name,
})

// The live history as of 2026-08-12 — two batches share 2026-07-23.
const LIVE: CommittedBatchSummary[] = [
  b('2026-08-12', '2026-08-12T09:09:34.980Z', 'guard_masterlist_201expiration_20260812.xls'),
  b('2026-07-23', '2026-08-05T08:08:58.932Z', 'guard_masterlist_201expiration_20260723 (2).xls'),
  b('2026-07-23', '2026-07-27T10:09:28.917Z', 'guard_masterlist_201expiration_20260723 (1).xls'),
  b('2026-07-16', '2026-07-20T10:21:24.095Z', 'guard_masterlist_201expiration_20260716.xls'),
]

describe('checkFileDate', () => {
  it('passes a newer, unseen as-of date', () => {
    expect(checkFileDate('2026-08-26', LIVE)).toBeNull()
  })

  it('passes when nothing has been committed yet', () => {
    expect(checkFileDate('2026-08-26', [])).toBeNull()
  })

  it('says nothing about an undated filename (its own notice covers that)', () => {
    expect(checkFileDate(null, LIVE)).toBeNull()
  })

  it('flags a date already committed, newest commit first', () => {
    const r = checkFileDate('2026-07-23', LIVE)!
    expect(r.kind).toBe('duplicate')
    if (r.kind !== 'duplicate') throw new Error('narrowing')
    expect(r.matches.map((m) => m.importedOn)).toEqual(['2026-08-05', '2026-07-27'])
    expect(r.matches[0].sourceFilename).toBe('guard_masterlist_201expiration_20260723 (2).xls')
  })

  it('would have caught the 08-05 re-upload of the 07-23 list', () => {
    // The batch that created the duplicate. At the time it was uploaded the
    // history held one 07-23 import, so the notice fires on a single match.
    const before = LIVE.filter((x) => Date.parse(x.importedAt) < Date.parse('2026-08-05T00:00:00Z'))
    const r = checkFileDate('2026-07-23', before)!
    expect(r.kind).toBe('duplicate')
    if (r.kind !== 'duplicate') throw new Error('narrowing')
    expect(r.matches).toHaveLength(1)
    expect(r.matches[0].importedOn).toBe('2026-07-27')
  })

  it('flags a file that falls behind the newest committed as-of date', () => {
    const r = checkFileDate('2026-08-01', LIVE)!
    expect(r.kind).toBe('older')
    if (r.kind !== 'older') throw new Error('narrowing')
    expect(r.latestFileDate).toBe('2026-08-12')
    expect(r.latest.importedOn).toBe('2026-08-12')
  })

  it('ranks duplicate above older when both describe the same file', () => {
    const r = checkFileDate('2026-07-16', LIVE)!
    // 07-16 is both already committed AND behind 08-12; the shared date is the
    // one that survives into the trend, so it is the one named.
    expect(r.kind).toBe('duplicate')
  })

  it('identifies same-day commits apart by their raw timestamp', () => {
    // Two batches committed on one PHT day — importedOn cannot tell them apart,
    // which is what the commit-time re-check keys on.
    const sameDay = [
      b('2026-09-01', '2026-09-02T01:00:00.000Z'),
      b('2026-09-01', '2026-09-02T07:00:00.000Z'),
    ]
    const r = checkFileDate('2026-09-01', sameDay)!
    if (r.kind !== 'duplicate') throw new Error('narrowing')
    expect(r.matches.map((m) => m.importedOn)).toEqual(['2026-09-02', '2026-09-02'])
    expect(new Set(r.matches.map((m) => m.importedAt)).size).toBe(2)
  })

  it('reads an undated committed batch by its PHT commit date', () => {
    // 2026-07-01T18:00Z is 2026-07-02 in Manila — the date it plots on.
    const committed = [b(null, '2026-07-01T18:00:00.000Z')]
    expect(checkFileDate('2026-07-02', committed)?.kind).toBe('duplicate')
    expect(checkFileDate('2026-07-01', committed)?.kind).toBe('older')
    expect(checkFileDate('2026-07-03', committed)).toBeNull()
  })
})

describe('conflictWorsened', () => {
  // The preview verdict the admin read, versus the verdict at Confirm.
  const seen = checkFileDate('2026-07-23', LIVE.slice(2)) // one 07-23 commit
  const now = checkFileDate('2026-07-23', LIVE) // a second one appeared

  it('lets an unchanged verdict through', () => {
    expect(conflictWorsened(seen, seen)).toBe(false)
    expect(conflictWorsened(null, null)).toBe(false)
  })

  it('lets a conflict the admin already accepted through', () => {
    // Same single match at preview and at commit — they chose to proceed.
    expect(conflictWorsened(seen, checkFileDate('2026-07-23', LIVE.slice(2)))).toBe(false)
  })

  it('catches a duplicate that appeared while the preview sat open', () => {
    expect(conflictWorsened(null, now)).toBe(true)
    expect(conflictWorsened(seen, now)).toBe(true)
  })

  it('never blocks when the later check is clean', () => {
    expect(conflictWorsened(seen, null)).toBe(false)
  })

  it('catches a newer batch landing behind an out-of-order file', () => {
    const before = checkFileDate('2026-07-20', LIVE.slice(1)) // newest as-of is 07-23
    const after = checkFileDate('2026-07-20', LIVE) // 08-12 now committed too
    expect(before?.kind).toBe('older')
    expect(conflictWorsened(before, after)).toBe(true)
    expect(conflictWorsened(after, after)).toBe(false)
  })

  it('catches a change of kind', () => {
    const dup = checkFileDate('2026-07-23', LIVE)
    const older = checkFileDate('2026-08-01', LIVE)
    expect(conflictWorsened(older, dup)).toBe(true)
    expect(conflictWorsened(dup, older)).toBe(true)
  })
})

describe('boundFilenameDate', () => {
  const TODAY = '2026-11-11'

  it('drops a future filename date to null and reports it (swapped day/month)', () => {
    expect(boundFilenameDate('2026-12-11', TODAY)).toEqual({ fileDate: null, ignoredFutureDate: '2026-12-11' })
  })

  it('drops tomorrow, the smallest future date', () => {
    expect(boundFilenameDate('2026-11-12', TODAY)).toEqual({ fileDate: null, ignoredFutureDate: '2026-11-12' })
  })

  it("keeps today's date", () => {
    expect(boundFilenameDate('2026-11-11', TODAY)).toEqual({ fileDate: '2026-11-11', ignoredFutureDate: null })
  })

  it('keeps a past date', () => {
    expect(boundFilenameDate('2026-10-01', TODAY)).toEqual({ fileDate: '2026-10-01', ignoredFutureDate: null })
  })

  it('passes a filename with no date through untouched', () => {
    expect(boundFilenameDate(null, TODAY)).toEqual({ fileDate: null, ignoredFutureDate: null })
  })
})
