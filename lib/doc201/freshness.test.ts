import { describe, it, expect } from 'vitest'
import {
  computeDoc201Freshness,
  dataAsOf,
  dataAsOfFromImport,
  freshnessFor,
  staleColumns,
  neverCarriedColumns,
  unrecordedColumns,
  type FreshnessBatch,
} from './freshness'
import { DOC201_GRID_KEYS, DOC201_MEDICAL_KEYS } from './expiry'

const pick = (f: ReturnType<typeof computeDoc201Freshness>, key: string) =>
  f.types.find((t) => t.key === key)!

// The real production shape as of 2026-08-13: the 08-12 export dropped the two
// medical columns, the 08-05 import (a 07-23 file) carried everything.
const PROD: FreshnessBatch[] = [
  { importDate: '2026-08-12', fileDate: '2026-08-12', absentColumns: ['medical_cert', 'chest_xray'] },
  { importDate: '2026-08-05', fileDate: '2026-07-23', absentColumns: [] },
  { importDate: '2026-07-27', fileDate: '2026-07-23', absentColumns: null },
]

describe('computeDoc201Freshness', () => {
  it('reports every grid key, in canonical order', () => {
    const f = computeDoc201Freshness(PROD)
    expect(f.types.map((t) => t.key)).toEqual([...DOC201_GRID_KEYS])
  })

  it('dates the five required types from the newest import', () => {
    const f = computeDoc201Freshness(PROD)
    for (const key of ['neuro_psych', 'drug_test', 'nbi_clearance', 'barangay_clearance', 'police_clearance']) {
      const t = pick(f, key)
      expect(t.asOf).toBe('2026-08-12')
      expect(t.lagging).toBe(false)
      expect(t.lagDays).toBe(0)
    }
  })

  it('falls back to the newest import that carried a dropped column', () => {
    const f = computeDoc201Freshness(PROD)
    for (const key of DOC201_MEDICAL_KEYS) {
      const t = pick(f, key)
      expect(t.asOf).toBe('2026-08-05')
      expect(t.fileDate).toBe('2026-07-23')
      expect(t.lagging).toBe(true)
      expect(t.lagDays).toBe(7)
      expect(t.droppedFrom).toBe(1)
    }
  })

  it('treats LESC as current when the newest export carried it', () => {
    expect(pick(computeDoc201Freshness(PROD), 'lesc').lagging).toBe(false)
  })

  it('lists lagging types worst-lag-first', () => {
    const f = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: null, absentColumns: ['medical_cert', 'chest_xray', 'lesc'] },
      { importDate: '2026-08-05', fileDate: null, absentColumns: ['medical_cert'] },
      { importDate: '2026-06-01', fileDate: null, absentColumns: [] },
    ])
    expect(f.lagging.map((t) => t.key)).toEqual(['medical_cert', 'chest_xray', 'lesc'])
    expect(pick(f, 'medical_cert').lagDays).toBe(72)
    expect(pick(f, 'medical_cert').droppedFrom).toBe(2)
    expect(pick(f, 'chest_xray').lagDays).toBe(7)
  })

  it('counts consecutive drops from the newest import only', () => {
    // Dropped in the newest, present in the second — a THIRD, older drop must
    // not inflate the counter (the type is one import behind, not two).
    const f = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: null, absentColumns: ['chest_xray'] },
      { importDate: '2026-08-05', fileDate: null, absentColumns: [] },
      { importDate: '2026-07-01', fileDate: null, absentColumns: ['chest_xray'] },
    ])
    expect(pick(f, 'chest_xray').droppedFrom).toBe(1)
    expect(pick(f, 'chest_xray').asOf).toBe('2026-08-05')
  })

  it('treats an unrecorded absentColumns as "carried everything"', () => {
    // Batches committed before the field was persisted carry null. Assuming
    // "present" is correct: the optional-column concept only exists because a
    // 2026-08-12 export dropped columns that every earlier export carried.
    const f = computeDoc201Freshness([{ importDate: '2026-07-27', fileDate: '2026-07-23', absentColumns: null }])
    expect(f.lagging).toEqual([])
    expect(pick(f, 'medical_cert').asOf).toBe('2026-07-27')
  })

  it('handles a column no recorded import ever carried', () => {
    const f = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: null, absentColumns: ['lesc'] },
      { importDate: '2026-08-05', fileDate: null, absentColumns: ['lesc'] },
    ])
    const t = pick(f, 'lesc')
    expect(t.asOf).toBeNull()
    expect(t.lagging).toBe(true)
    expect(t.lagDays).toBe(0) // nothing to measure against
    expect(t.droppedFrom).toBe(2)
  })

  it('degrades to the empty state before the first import', () => {
    const f = computeDoc201Freshness([])
    expect(f.newestImport).toBeNull()
    expect(f.lagging).toEqual([])
    expect(f.types).toHaveLength(DOC201_GRID_KEYS.length)
    expect(f.types.every((t) => t.asOf === null && !t.lagging)).toBe(true)
  })

  it('never reports a negative lag when two imports land the same day', () => {
    const f = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: null, absentColumns: ['medical_cert'] },
      { importDate: '2026-08-12', fileDate: null, absentColumns: [] },
    ])
    const t = pick(f, 'medical_cert')
    expect(t.lagDays).toBe(0)
    expect(t.lagging).toBe(true) // the drop is what matters, not the date gap
  })
})

describe('freshnessFor', () => {
  it('narrows to the requested keys, keeping canonical order', () => {
    const rows = freshnessFor(computeDoc201Freshness(PROD), DOC201_MEDICAL_KEYS)
    expect(rows.map((t) => t.key)).toEqual(['medical_cert', 'chest_xray'])
  })
})

describe('staleColumns / neverCarriedColumns', () => {
  // Two exports a week apart, the newer one dropping APE. lagDays stays at 7
  // forever under that cadence; daysSinceCarried is what actually grows.
  const droppedApe = () =>
    computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: '2026-08-12', absentColumns: ['medical_cert'] },
      { importDate: '2026-08-05', fileDate: '2026-08-05', absentColumns: [] },
    ])

  it('ages a dropped column against TODAY, not against the newest import', () => {
    const f = droppedApe()
    expect(f.types.find((t) => t.key === 'medical_cert')!.lagDays).toBe(7)
    const stale = staleColumns(f, '2026-09-10', 21)
    expect(stale.map((t) => t.key)).toEqual(['medical_cert'])
    expect(stale[0].daysSinceCarried).toBe(36) // Aug 5 → Sep 10
    expect(stale[0].asOf).toBe('2026-08-05')
    expect(stale[0].droppedFrom).toBe(1)
  })

  it('is silent while the dropped column is still inside the threshold', () => {
    expect(staleColumns(droppedApe(), '2026-08-26', 21)).toEqual([]) // 21d exactly
    expect(staleColumns(droppedApe(), '2026-08-27', 21)).toHaveLength(1) // 22d
  })

  it('ignores types the newest import carried, however old that import is', () => {
    // No column dropped at all — every type is exactly as old as the import,
    // which is the whole-import check's business, not this one's.
    const f = computeDoc201Freshness([
      { importDate: '2026-06-01', fileDate: '2026-06-01', absentColumns: [] },
    ])
    expect(staleColumns(f, '2026-09-10', 21)).toEqual([])
  })

  it('excludes never-carried types from the alarm but reports them separately', () => {
    const f = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: '2026-08-12', absentColumns: ['lesc'] },
      { importDate: '2026-07-01', fileDate: '2026-07-01', absentColumns: ['lesc'] },
    ])
    expect(staleColumns(f, '2026-09-10', 21)).toEqual([])
    expect(neverCarriedColumns(f).map((t) => t.key)).toEqual(['lesc'])
  })

  it('sorts worst first', () => {
    const f = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: null, absentColumns: ['medical_cert', 'chest_xray'] },
      { importDate: '2026-07-20', fileDate: null, absentColumns: ['medical_cert'] },
      { importDate: '2026-06-01', fileDate: null, absentColumns: [] },
    ])
    const stale = staleColumns(f, '2026-09-10', 21)
    // APE fell back to Jun 1 (101d), Chest PA only to Jul 20 (52d).
    expect(stale.map((t) => t.key)).toEqual(['medical_cert', 'chest_xray'])
    expect(stale[0].daysSinceCarried).toBeGreaterThan(stale[1].daysSinceCarried)
  })
})

describe('dataAsOf (#1763: one basis for "how old is this data")', () => {
  it('file date == import day: as-of is that day, no secondary import note', () => {
    expect(dataAsOf({ importDate: '2026-11-05', fileDate: '2026-11-05' })).toEqual({ asOf: '2026-11-05', importedOn: null })
  })

  it('file date differs from the import day: as-of is the file date, the import day is secondary', () => {
    expect(dataAsOf({ importDate: '2026-11-05', fileDate: '2026-11-03' })).toEqual({ asOf: '2026-11-03', importedOn: '2026-11-05' })
  })

  it('a file date LATER than the import day (swapped day/month in the filename) is clamped to the import day, no secondary note', () => {
    expect(dataAsOf({ importDate: '2026-11-11', fileDate: '2026-12-11' })).toEqual({ asOf: '2026-11-11', importedOn: null })
  })

  it('null file date falls back to the import day alone', () => {
    expect(dataAsOf({ importDate: '2026-11-05', fileDate: null })).toEqual({ asOf: '2026-11-05', importedOn: null })
  })

  it('reads the import day from the commit instant in PHT (16:30Z is already the next PHT day)', () => {
    expect(dataAsOfFromImport({ fileDate: '2026-11-03', importedAt: '2026-11-04T16:30:00Z' })).toEqual({
      asOf: '2026-11-03',
      importedOn: '2026-11-05',
    })
    expect(dataAsOfFromImport({ fileDate: null, importedAt: '2026-11-04T16:30:00Z' })).toEqual({
      asOf: '2026-11-05',
      importedOn: null,
    })
  })
})

describe('computeDoc201Freshness - headline basis', () => {
  it('exposes the newest batch on the file-date basis and each type on its carrier\'s', () => {
    const f = computeDoc201Freshness([
      { importDate: '2026-11-05', fileDate: '2026-11-03', absentColumns: ['medical_cert'] },
      { importDate: '2026-10-20', fileDate: '2026-10-18', absentColumns: [] },
    ])
    expect(f.newestData).toEqual({ asOf: '2026-11-03', importedOn: '2026-11-05' })
    const ape = pick(f, 'medical_cert')
    // Import-day fields are untouched (the staleness alarms and cron use them)...
    expect(ape.asOf).toBe('2026-10-20')
    expect(ape.lagDays).toBe(16)
    // ...while the headline-basis fields follow the file dates.
    expect(ape.dataAsOf).toBe('2026-10-18')
    expect(ape.dataLagDays).toBe(16)
    expect(pick(f, 'nbi_clearance').dataAsOf).toBe('2026-11-03')
    expect(pick(f, 'nbi_clearance').dataLagDays).toBe(0)
  })

  it('has no newestData before the first import', () => {
    const f = computeDoc201Freshness([])
    expect(f.newestData).toBeNull()
    expect(pick(f, 'medical_cert').dataAsOf).toBeNull()
  })
})

describe('computeDoc201Freshness — batches that could not record a column', () => {
  // Failure caught: a batch imported before the training certificate existed could never list it as absent, so it counted as a carrier: the
  // Overview chip showed that old import date for Training instead of "never", and the staleness alarm aged a date the column never had.
  const OLD = { fileDate: null, absentColumns: [], unrecordedColumns: ['training_sbr'] }
  it('an old batch is not a carrier of the column it could not record', () => {
    const f = computeDoc201Freshness([{ importDate: '2026-12-01', ...OLD }])
    expect(pick(f, 'training_sbr').asOf).toBeNull()
    expect(pick(f, 'training_sbr').dataAsOf).toBeNull()
    expect(pick(f, 'neuro_psych').asOf).toBe('2026-12-01')
  })

  // Failure caught: a batch whose stats carry no perType map at all (staged before the map existed, so before the certificate) read as
  // "recorded everything" and dated Training from a file that never had it.
  it('unrecordedColumns: a batch with no perType map could not record the certificate; any perType with the key could', () => {
    expect(unrecordedColumns({})).toEqual(['training_sbr'])
    expect(unrecordedColumns({ perType: null })).toEqual(['training_sbr'])
    expect(unrecordedColumns(null)).toEqual(['training_sbr'])
    expect(unrecordedColumns({ perType: { nbi_clearance: {} } })).toEqual(['training_sbr'])
    expect(unrecordedColumns({ perType: { training_sbr: {} } })).toEqual([])
  })

  it('a newer batch that dropped the column does not fall back to the old batch\'s date', () => {
    const f = computeDoc201Freshness([
      { importDate: '2026-12-15', fileDate: null, absentColumns: ['training_sbr'] },
      { importDate: '2026-12-01', ...OLD },
    ])
    expect(pick(f, 'training_sbr').asOf).toBeNull()
    expect(neverCarriedColumns(f).map((t) => t.key)).toEqual(['training_sbr'])
    expect(staleColumns(f, '2027-03-01', 14)).toEqual([])
  })

  it('a batch that read the column is still the carrier, ahead of an old one', () => {
    const f = computeDoc201Freshness([
      { importDate: '2026-12-15', fileDate: null, absentColumns: [], unrecordedColumns: [] },
      { importDate: '2026-12-01', ...OLD },
    ])
    expect(pick(f, 'training_sbr').asOf).toBe('2026-12-15')
    expect(pick(f, 'training_sbr').lagging).toBe(false)
  })
})
