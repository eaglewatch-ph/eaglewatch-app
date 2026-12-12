import { describe, it, expect } from 'vitest'
import {
  decideDoc201ImportReminder,
  decideDoc201ColumnStaleness,
  columnStalenessFingerprint,
  formatColumnStalenessCursor,
  parseColumnStalenessCursor,
  daysBetween,
  RENUDGE_DAYS,
} from '@/lib/doc201/import-reminder'
import { computeDoc201Freshness } from '@/lib/doc201/freshness'
import { DOC201_IMPORT_STALE_DAYS } from '@/lib/doc201/expiry'

describe('daysBetween', () => {
  it('counts whole days noon-anchored', () => {
    expect(daysBetween('2026-01-01', '2026-01-01')).toBe(0)
    expect(daysBetween('2026-01-01', '2026-01-22')).toBe(21)
    expect(daysBetween('2026-01-22', '2026-01-01')).toBe(-21)
  })
})

describe('decideDoc201ImportReminder', () => {
  it('daysSince exactly at the threshold (21) is still fresh', () => {
    const d = decideDoc201ImportReminder({
      lastImportedAt: '2026-07-01',
      lastNudgeDate: '',
      today: '2026-07-22', // 21 days later
    })
    expect(d.kind).toBe('fresh')
    expect(d.daysSince).toBe(21)
  })

  it('daysSince one over the threshold (22) nudges', () => {
    const d = decideDoc201ImportReminder({
      lastImportedAt: '2026-07-01',
      lastNudgeDate: '',
      today: '2026-07-23', // 22 days later
    })
    expect(d.kind).toBe('nudge')
    expect(d.daysSince).toBe(22)
    expect(d.neverImported).toBe(false)
  })

  it('never imported (null) nudges with neverImported set', () => {
    const d = decideDoc201ImportReminder({
      lastImportedAt: null,
      lastNudgeDate: '',
      today: '2026-07-24',
    })
    expect(d.kind).toBe('nudge')
    expect(d.daysSince).toBeNull()
    expect(d.neverImported).toBe(true)
  })

  it('empty cursor + stale nudges', () => {
    const d = decideDoc201ImportReminder({
      lastImportedAt: '2026-01-01',
      lastNudgeDate: '',
      today: '2026-07-24',
    })
    expect(d.kind).toBe('nudge')
  })

  it('cursor 3 days ago + stale skips the re-nudge', () => {
    const d = decideDoc201ImportReminder({
      lastImportedAt: '2026-01-01',
      lastNudgeDate: '2026-07-21',
      today: '2026-07-24', // 3 days after the cursor
    })
    expect(d.kind).toBe('skip_renudge')
    if (d.kind === 'skip_renudge') {
      expect(d.lastNudgeDate).toBe('2026-07-21')
    }
  })

  it('cursor exactly RENUDGE_DAYS (7) ago + stale re-nudges', () => {
    const d = decideDoc201ImportReminder({
      lastImportedAt: '2026-01-01',
      lastNudgeDate: '2026-07-17',
      today: '2026-07-24', // exactly 7 days after the cursor
    })
    expect(d.kind).toBe('nudge')
  })

  it('uses the shared DOC201_IMPORT_STALE_DAYS threshold', () => {
    const fresh = decideDoc201ImportReminder({
      lastImportedAt: '2026-01-01',
      lastNudgeDate: '',
      today: daysAdd('2026-01-01', DOC201_IMPORT_STALE_DAYS),
    })
    expect(fresh.kind).toBe('fresh')
    const stale = decideDoc201ImportReminder({
      lastImportedAt: '2026-01-01',
      lastNudgeDate: '',
      today: daysAdd('2026-01-01', DOC201_IMPORT_STALE_DAYS + 1),
    })
    expect(stale.kind).toBe('nudge')
  })
})

function daysAdd(date: string, n: number): string {
  const dt = new Date(`${date}T12:00:00Z`)
  dt.setUTCDate(dt.getUTCDate() + n)
  return dt.toISOString().slice(0, 10)
}

// Sanity: RENUDGE_DAYS is the constant this test file exercises above.
describe('RENUDGE_DAYS', () => {
  it('is 7', () => {
    expect(RENUDGE_DAYS).toBe(7)
  })
})

describe('decideDoc201ColumnStaleness', () => {
  // APE dropped by the Aug 12 export; its dates fall back to Aug 5.
  const freshness = computeDoc201Freshness([
    { importDate: '2026-08-12', fileDate: '2026-08-12', absentColumns: ['medical_cert'] },
    { importDate: '2026-08-05', fileDate: '2026-08-05', absentColumns: [] },
  ])
  const base = { freshness, importStale: false, cursor: '', today: '2026-09-10' }

  it('clears while every lagging column is inside the threshold', () => {
    const d = decideDoc201ColumnStaleness({ ...base, today: '2026-08-26' })
    expect(d.kind).toBe('clear')
    expect(d.stale).toEqual([])
  })

  it('nudges once the dropped column is past the threshold', () => {
    const d = decideDoc201ColumnStaleness(base)
    expect(d.kind).toBe('nudge')
    expect(d.stale.map((t) => t.label)).toEqual(['APE'])
    expect(d).toMatchObject({ fingerprint: 'medical_cert' })
  })

  it('holds back the notify when no import at all is overdue either', () => {
    // Two problems, one silence: the admin's first move is to run an import,
    // and the column complaint would just be a second line about the same gap.
    const d = decideDoc201ColumnStaleness({ ...base, importStale: true })
    expect(d.kind).toBe('suppressed_import_stale')
    // Still REPORTED — this is what keeps the degraded verdict lit.
    expect(d.stale.map((t) => t.label)).toEqual(['APE'])
  })

  it('skips a re-nudge inside the window when the same columns are stale', () => {
    const d = decideDoc201ColumnStaleness({
      ...base,
      cursor: `2026-09-08|medical_cert`,
    })
    expect(d.kind).toBe('skip_renudge')
    expect(d).toMatchObject({ lastNudgeDate: '2026-09-08' })
  })

  it('re-nudges once the window elapses', () => {
    const d = decideDoc201ColumnStaleness({
      ...base,
      cursor: `2026-09-03|medical_cert`, // 7 days = RENUDGE_DAYS
    })
    expect(d.kind).toBe('nudge')
    expect(RENUDGE_DAYS).toBe(7)
  })

  it('re-nudges IMMEDIATELY when a new column joins the stale set', () => {
    const both = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: null, absentColumns: ['medical_cert', 'chest_xray'] },
      { importDate: '2026-08-05', fileDate: null, absentColumns: ['medical_cert'] },
      { importDate: '2026-06-01', fileDate: null, absentColumns: [] },
    ])
    const d = decideDoc201ColumnStaleness({
      freshness: both,
      importStale: false,
      cursor: '2026-09-09|medical_cert', // nudged yesterday, well inside the window
      today: '2026-09-10',
    })
    expect(d.kind).toBe('nudge')
    expect(d).toMatchObject({ fingerprint: 'chest_xray,medical_cert' })
  })

  it('nudges on a legacy bare-date cursor (no fingerprint), so a pre-existing stale column gets announced', () => {
    const d = decideDoc201ColumnStaleness({ ...base, cursor: '2026-09-09' })
    expect(d.kind).toBe('nudge')
  })

  it('never alarms on a column no batch in the window carried', () => {
    const neverLesc = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: null, absentColumns: ['lesc'] },
      { importDate: '2026-06-01', fileDate: null, absentColumns: ['lesc'] },
    ])
    const d = decideDoc201ColumnStaleness({ ...base, freshness: neverLesc })
    expect(d.kind).toBe('clear')
    expect(d.neverCarried).toEqual(['LESC'])
  })
})

describe('column-staleness cursor', () => {
  it('round-trips date + fingerprint', () => {
    const raw = formatColumnStalenessCursor('2026-09-10', 'chest_xray,medical_cert')
    expect(raw).toBe('2026-09-10|chest_xray,medical_cert')
    expect(parseColumnStalenessCursor(raw)).toEqual({
      date: '2026-09-10',
      fingerprint: 'chest_xray,medical_cert',
    })
  })

  it('reads an empty or bare-date cursor as an unknown fingerprint', () => {
    expect(parseColumnStalenessCursor('')).toEqual({ date: '', fingerprint: '' })
    expect(parseColumnStalenessCursor('2026-09-10')).toEqual({ date: '2026-09-10', fingerprint: '' })
  })

  it('fingerprints a set independent of order', () => {
    const a = [{ key: 'chest_xray' }, { key: 'medical_cert' }] as never
    const b = [{ key: 'medical_cert' }, { key: 'chest_xray' }] as never
    expect(columnStalenessFingerprint(a)).toBe(columnStalenessFingerprint(b))
  })
})
