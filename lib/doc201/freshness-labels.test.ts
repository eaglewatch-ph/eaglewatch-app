import { describe, it, expect } from 'vitest'
import { computeDoc201Freshness, freshnessFor, staleColumns } from './freshness'
import {
  basisLine,
  joinLabels,
  laggingSentence,
  lastImportLine,
  dataAsOfHeadline,
  importedOnNote,
  dataAsOfText,
  lastImportDataAsOfLabel,
  lastImportCountsLine,
  unfinishedImportNotice,
  countUnfinishedImports,
  droppedColumnsAlert,
  staleColumnsAlert,
  dropRateLabel,
  dropRunLabel,
  historyWindowNote,
  dropHistorySentence,
} from './freshness-labels'
import type { ColumnDropHistory } from './column-history'

// The real shape that motivated all of this: the 2026-08-12 export dropped the
// APE (medical_cert) and Chest PA (chest_xray) columns, so those two types are
// still as of the 2026-08-05 import while the header claims 08-12.
const DROPPED_MEDICAL = computeDoc201Freshness([
  { importDate: '2026-08-12', fileDate: '2026-08-12', absentColumns: ['medical_cert', 'chest_xray'] },
  { importDate: '2026-08-05', fileDate: '2026-08-05', absentColumns: [] },
])

const ALL_CURRENT = computeDoc201Freshness([
  { importDate: '2026-08-12', fileDate: '2026-08-12', absentColumns: [] },
])

const medicalOf = (f: typeof DROPPED_MEDICAL) =>
  f.types.filter((t) => t.key === 'medical_cert' || t.key === 'chest_xray')

describe('joinLabels', () => {
  it('reads as prose for one, two and three types', () => {
    const [a, b, c] = DROPPED_MEDICAL.types
    expect(joinLabels([])).toBe('')
    expect(joinLabels([a])).toBe(a.label)
    expect(joinLabels([a, b])).toBe(`${a.label} and ${b.label}`)
    expect(joinLabels([a, b, c])).toBe(`${a.label}, ${b.label} and ${c.label}`)
  })
})

describe('lastImportLine', () => {
  const same = { asOf: '2026-08-12', importedOn: null }

  it('says "today" rather than "0 days ago"', () => {
    expect(lastImportLine(same, 0, false)).toBe('Data as of Aug 12, 2026 (today)')
  })

  it('singularises one day', () => {
    expect(lastImportLine(same, 1, false)).toContain('(1 day ago)')
    expect(lastImportLine(same, 2, false)).toContain('(2 days ago)')
  })

  it('appends the stale rider only when stale', () => {
    expect(lastImportLine({ asOf: '2026-07-01', importedOn: null }, 44, true)).toContain('— data may be stale')
    expect(lastImportLine(same, 2, false)).not.toContain('stale')
  })

  it('adds the imported-on note only when the import day differs', () => {
    expect(lastImportLine({ asOf: '2026-08-12', importedOn: '2026-08-14' }, 2, false)).toBe(
      'Data as of Aug 12, 2026 (2 days ago) · imported Aug 14, 2026',
    )
    expect(lastImportLine(same, 2, false)).not.toContain('imported')
  })
})

describe('laggingSentence', () => {
  it('is null when every type rode the newest import', () => {
    expect(laggingSentence(ALL_CURRENT)).toBeNull()
  })

  it('names both dropped types and the import their dates really came from', () => {
    const s = laggingSentence(DROPPED_MEDICAL)!
    expect(s).toContain('APE and Chest PA are behind the newest 201 list')
    expect(s).toContain('the Aug 12, 2026 export did not carry those columns')
    expect(s).toContain('still as of Aug 5, 2026')
  })

  it('switches to singular grammar for a lone dropped column', () => {
    const one = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: '2026-08-12', absentColumns: ['lesc'] },
      { importDate: '2026-08-05', fileDate: '2026-08-05', absentColumns: [] },
    ])
    const s = laggingSentence(one)!
    expect(s).toContain('LESC is behind the newest 201 list')
    expect(s).toContain('did not carry that column')
    expect(s).toContain('its dates are still as of')
  })

  // Lagging types usually share one fallback import. When they don't, naming a
  // single date would be wrong for the others.
  it('lists each distinct fallback date when they differ', () => {
    const split = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: null, absentColumns: ['medical_cert', 'chest_xray'] },
      { importDate: '2026-08-05', fileDate: null, absentColumns: ['medical_cert'] },
      { importDate: '2026-07-29', fileDate: null, absentColumns: [] },
    ])
    const s = laggingSentence(split)!
    expect(s).toContain('Jul 29, 2026 / Aug 5, 2026')
  })
})

describe('basisLine', () => {
  it('is null for an empty type scope', () => {
    expect(basisLine([], '2026-08-12')).toBeNull()
  })

  it('reports the no-import state before the first import', () => {
    expect(basisLine(medicalOf(DROPPED_MEDICAL), null)).toBe(
      'Basis: no 201 list has been imported yet.',
    )
  })

  it('groups types sharing an as-of into one clause', () => {
    expect(basisLine(medicalOf(ALL_CURRENT), '2026-08-12')).toBe(
      'Basis: APE and Chest PA as of Aug 12, 2026.',
    )
  })

  it('names the dropped columns and how far behind the counts are', () => {
    const s = basisLine(medicalOf(DROPPED_MEDICAL), '2026-08-12')!
    expect(s).toContain('APE and Chest PA as of Aug 5, 2026')
    expect(s).toContain('the newest 201 list (Aug 12, 2026) did not carry the APE and Chest PA columns')
    expect(s).toContain('these counts are 7 days behind')
  })

  it('says "never imported" for a column no export has ever carried', () => {
    const never = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: null, absentColumns: ['lesc'] },
    ])
    const s = basisLine(never.types.filter((t) => t.key === 'lesc'), '2026-08-12')!
    expect(s).toContain('LESC never imported')
  })
})

describe('droppedColumnsAlert', () => {
  const dropped = freshnessFor(DROPPED_MEDICAL, ['medical_cert', 'chest_xray'])

  it('returns null when the import carried everything', () => {
    expect(
      droppedColumnsAlert({
        dropped: [],
        importedOn: '2026-08-12',
        fileDate: '2026-08-12',
        sourceFilename: 'x.xlsx',
      }),
    ).toBeNull()
  })

  it('names the columns in the title, so the inbox row is readable without opening it', () => {
    const a = droppedColumnsAlert({
      dropped,
      importedOn: '2026-08-12',
      fileDate: '2026-08-12',
      sourceFilename: '201-list-20260812.xlsx',
    })!
    expect(a.title).toBe('201 import did not carry APE and Chest PA')
  })

  it('states what was NOT changed, the fallback import, and the fix at source', () => {
    const a = droppedColumnsAlert({
      dropped,
      importedOn: '2026-08-12',
      fileDate: '2026-08-12',
      sourceFilename: '201-list-20260812.xlsx',
    })!
    expect(a.body).toContain('"201-list-20260812.xlsx"')
    expect(a.body).toContain('file dated Aug 12, 2026')
    expect(a.body).toContain('Nothing was blanked or overwritten')
    expect(a.body).toContain('still as of the Aug 5, 2026 import')
    expect(a.body).toContain('7 days behind this one')
    expect(a.body).toContain('export template')
  })

  it('omits the file-date stamp when the filename carried no date', () => {
    const a = droppedColumnsAlert({
      dropped,
      importedOn: '2026-08-12',
      fileDate: null,
      sourceFilename: 'import.xlsx',
    })!
    expect(a.body).not.toContain('file dated')
  })

  it('counts a run of consecutive exports that dropped the same column', () => {
    const twice = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: null, absentColumns: ['medical_cert'] },
      { importDate: '2026-08-05', fileDate: null, absentColumns: ['medical_cert'] },
      { importDate: '2026-07-29', fileDate: null, absentColumns: [] },
    ])
    const a = droppedColumnsAlert({
      dropped: freshnessFor(twice, ['medical_cert']),
      importedOn: '2026-08-12',
      fileDate: null,
      sourceFilename: 'import.xlsx',
    })!
    expect(a.body).toContain('APE has now been missing from 2 exports in a row.')
  })

  it('says so plainly when no import on record ever carried the column', () => {
    const never = computeDoc201Freshness([
      { importDate: '2026-08-12', fileDate: null, absentColumns: ['lesc'] },
    ])
    const a = droppedColumnsAlert({
      dropped: freshnessFor(never, ['lesc']),
      importedOn: '2026-08-12',
      fileDate: null,
      sourceFilename: 'import.xlsx',
    })!
    expect(a.body).toContain('no import on record has ever carried LESC')
  })
})

describe('staleColumnsAlert', () => {
  const stale = staleColumns(DROPPED_MEDICAL, '2026-09-10', 21)

  it('leads with the worst age in the title', () => {
    const a = staleColumnsAlert(stale, 21)!
    expect(a.title).toBe('201 list: APE and Chest PA not imported in 36 days')
  })

  it('says the ordinary remedy will not work, because imports are arriving', () => {
    const a = staleColumnsAlert(stale, 21)!
    expect(a.body).toContain('running another one will not clear this')
    expect(a.body).toContain("export template")
    expect(a.body).toContain('APE: last carried by the Aug 5, 2026 import — 36 days ago.')
    expect(a.body).toContain('The 1 export since then dropped the column.')
  })

  it('returns null for an empty set, like its sibling', () => {
    expect(staleColumnsAlert([], 21)).toBeNull()
  })

  it('reads in the singular for one column', () => {
    const one = staleColumns(
      computeDoc201Freshness([
        { importDate: '2026-08-12', fileDate: null, absentColumns: ['medical_cert'] },
        { importDate: '2026-08-05', fileDate: null, absentColumns: [] },
      ]),
      '2026-09-10',
      21,
    )
    const a = staleColumnsAlert(one, 21)!
    expect(a.title).toBe('201 list: APE not imported in 36 days')
    expect(a.body).toContain('APE has not been refreshed')
  })
})

describe('drop-history wording', () => {
  const hist = (over: Partial<ColumnDropHistory> = {}): ColumnDropHistory => ({
    key: 'medical_cert', label: 'APE', dropped: 2, considered: 4,
    currentRun: 2, longestRun: 2, marks: [], ...over,
  })

  it('states the bare rate', () => {
    expect(dropRateLabel(hist())).toBe('2 of 4')
  })

  it('distinguishes an active run from a column that has recovered', () => {
    expect(dropRunLabel(hist({ currentRun: 1 }))).toBe('missing from the newest import')
    expect(dropRunLabel(hist({ currentRun: 3 }))).toBe('missing from the last 3 imports in a row')
    // The rate is identical; only this line says whether anyone must act today.
    expect(dropRunLabel(hist({ currentRun: 0 }))).toBe(
      'arrived in the newest import — missing 2 times before that',
    )
    expect(dropRunLabel(hist({ currentRun: 0, dropped: 1 }))).toBe(
      'arrived in the newest import — missing once before that',
    )
  })

  it('explains a short window rather than letting it look like lost imports', () => {
    expect(historyWindowNote(4, 0)).toBe(
      'Based on the last 4 imports that recorded which columns arrived.',
    )
    // The real 2026-08-14 shape.
    expect(historyWindowNote(2, 2)).toBe(
      'Based on the last 2 imports that recorded which columns arrived — 2 earlier imports predate that recording and are not counted.',
    )
    expect(historyWindowNote(1, 1)).toBe(
      'Based on the 1 import that recorded which columns arrived — 1 earlier import predates that recording and is not counted.',
    )
  })

  it('carries its own denominator in the standalone sentence', () => {
    expect(dropHistorySentence(hist({ dropped: 1, considered: 1, currentRun: 1 }))).toBe(
      'APE — missing from 1 of the last 1 import (missing from the newest import)',
    )
    expect(dropHistorySentence(hist())).toBe(
      'APE — missing from 2 of the last 4 imports (missing from the last 2 imports in a row)',
    )
  })
})

describe('lastImportCountsLine', () => {
  it('sums records and licences and groups thousands', () => {
    expect(
      lastImportCountsLine({ rowsRead: 1234, recordsCreated: 10, licensesCreated: 2, recordsUpdated: 300, licensesUpdated: 40 }),
    ).toBe('1,234 rows read · 12 created · 340 updated')
  })

  it('counts missing created / updated counters as 0', () => {
    expect(lastImportCountsLine({ rowsRead: 5 })).toBe('5 rows read · 0 created · 0 updated')
    expect(lastImportCountsLine({ rowsRead: 5, recordsCreated: 1 })).toBe('5 rows read · 1 created · 0 updated')
  })

  it('is null without stats or a numeric rowsRead', () => {
    expect(lastImportCountsLine(null)).toBeNull()
    expect(lastImportCountsLine(undefined)).toBeNull()
    expect(lastImportCountsLine({})).toBeNull()
    expect(lastImportCountsLine({ recordsCreated: 3, recordsUpdated: 4 })).toBeNull()
    expect(lastImportCountsLine({ rowsRead: '12' as unknown as number })).toBeNull()
    expect(lastImportCountsLine({ rowsRead: Number.NaN })).toBeNull()
  })
})

describe('unfinishedImportNotice', () => {
  const HREF = '/dashboard/admin/deployment/expiring-files/import'

  it('is null when nothing is unfinished', () => {
    expect(unfinishedImportNotice({ stopped: 0, superseded: 0 }, true)).toBeNull()
    expect(unfinishedImportNotice({ stopped: 0, superseded: 0 }, false)).toBeNull()
  })

  it('editors get a finish link, singular and plural', () => {
    expect(unfinishedImportNotice({ stopped: 1, superseded: 0 }, true)).toEqual({
      text: "An import didn't finish —", linkText: 'finish it', href: HREF,
    })
    expect(unfinishedImportNotice({ stopped: 3, superseded: 0 }, true)).toEqual({
      text: "3 imports didn't finish —", linkText: 'finish them', href: HREF,
    })
  })

  it('a mixed set counts both and still says finish (a stopped one can be finished)', () => {
    expect(unfinishedImportNotice({ stopped: 1, superseded: 1 }, true)).toEqual({
      text: "2 imports didn't finish —", linkText: 'finish them', href: HREF,
    })
  })

  it('superseded-only says out-of-date and discard', () => {
    expect(unfinishedImportNotice({ stopped: 0, superseded: 1 }, true)).toEqual({
      text: "An out-of-date import didn't finish —", linkText: 'discard it', href: HREF,
    })
    expect(unfinishedImportNotice({ stopped: 0, superseded: 2 }, true)).toEqual({
      text: "2 out-of-date imports didn't finish —", linkText: 'discard them', href: HREF,
    })
  })

  it('viewers get the sentence without a link', () => {
    expect(unfinishedImportNotice({ stopped: 1, superseded: 0 }, false)).toEqual({
      text: "An import didn't finish — someone with edit access can finish it on the Import page",
    })
    expect(unfinishedImportNotice({ stopped: 2, superseded: 0 }, false)).toEqual({
      text: "2 imports didn't finish — someone with edit access can finish them on the Import page",
    })
    expect(unfinishedImportNotice({ stopped: 0, superseded: 1 }, false)).toEqual({
      text: "An out-of-date import didn't finish — someone with edit access can discard it on the Import page",
    })
  })
})

describe('countUnfinishedImports', () => {
  it('ignores saving, treats an absent state as stopped', () => {
    expect(countUnfinishedImports([{ state: 'saving' }, { state: 'saving' }])).toEqual({ stopped: 0, superseded: 0 })
    expect(countUnfinishedImports([{}, { state: 'stopped' }, { state: 'superseded' }, { state: 'saving' }])).toEqual({
      stopped: 2, superseded: 1,
    })
    expect(countUnfinishedImports([])).toEqual({ stopped: 0, superseded: 0 })
  })
})

describe('data-as-of wording (#1763)', () => {
  const differs = { asOf: '2026-11-03', importedOn: '2026-11-05' }
  const same = { asOf: '2026-11-03', importedOn: null }

  it('headlines the as-of date', () => {
    expect(dataAsOfHeadline(differs)).toBe('Data as of Nov 3, 2026')
  })

  it('shows the imported-on note only when the import day differs', () => {
    expect(importedOnNote(differs)).toBe('imported Nov 5, 2026')
    expect(importedOnNote(same)).toBeNull()
  })

  it('one-line text: no secondary when file date == import day', () => {
    expect(dataAsOfText(same)).toBe('Data as of Nov 3, 2026')
  })

  it('one-line text: secondary when they differ', () => {
    expect(dataAsOfText(differs)).toBe('Data as of Nov 3, 2026 · imported Nov 5, 2026')
  })

  it('lastImportDataAsOfLabel: file date != import day, null file date, and no import', () => {
    expect(lastImportDataAsOfLabel({ fileDate: '2026-11-03', importedAt: '2026-11-05T02:00:00Z' })).toBe(
      'Data as of Nov 3, 2026 · imported Nov 5, 2026',
    )
    expect(lastImportDataAsOfLabel({ fileDate: null, importedAt: '2026-11-05T02:00:00Z' })).toBe('Data as of Nov 5, 2026')
    expect(lastImportDataAsOfLabel({ fileDate: '2026-11-05', importedAt: '2026-11-05T02:00:00Z' })).toBe('Data as of Nov 5, 2026')
    expect(lastImportDataAsOfLabel(null)).toBeNull()
  })
})
