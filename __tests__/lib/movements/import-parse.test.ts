import { describe, it, expect } from 'vitest'
import {
  parseImportText,
  parseSheetDate,
  detectDelimiter,
  parseDelimited,
} from '@/lib/movements/import-parse'

const YEAR = 2026

describe('parseSheetDate', () => {
  it('parses month-name dates with the reference year', () => {
    expect(parseSheetDate('May 26', YEAR)).toBe('2026-05-26')
    expect(parseSheetDate('april 28', YEAR)).toBe('2026-04-28')
    expect(parseSheetDate('June 1', YEAR)).toBe('2026-06-01')
  })
  it('parses explicit-year, ISO, and numeric forms', () => {
    expect(parseSheetDate('May 26, 2026', YEAR)).toBe('2026-05-26')
    expect(parseSheetDate('2026-05-26', YEAR)).toBe('2026-05-26')
    expect(parseSheetDate('5/26/2026', YEAR)).toBe('2026-05-26')
    expect(parseSheetDate('5/26', YEAR)).toBe('2026-05-26')
  })
  it('treats blank / Verify / dashes as no date', () => {
    expect(parseSheetDate('', YEAR)).toBeNull()
    expect(parseSheetDate('Verify', YEAR)).toBeNull()
    expect(parseSheetDate('-', YEAR)).toBeNull()
  })
})

describe('parseDelimited', () => {
  it('handles quoted multi-line cells (AWOL info reports)', () => {
    const text = 'a\t"line1\nline2"\tb'
    const rows = parseDelimited(text, '\t')
    expect(rows).toEqual([['a', 'line1\nline2', 'b']])
  })
  it('detects tab vs comma', () => {
    expect(detectDelimiter('a\tb\tc')).toBe('\t')
    expect(detectDelimiter('a,b,c')).toBe(',')
  })
  it('treats a stray mid-field quote as a literal, not a field opener', () => {
    // An encoder typed a lone `"` at the end of a reason cell. The old
    // "any quote opens a quoted field" rule entered quote-mode and swallowed
    // every following cell/row until a closing quote that never came.
    const text = 'reason has a stray quote"\tMay 1\nnext\trow'
    const rows = parseDelimited(text, '\t')
    expect(rows).toEqual([
      ['reason has a stray quote"', 'May 1'],
      ['next', 'row'],
    ])
  })
  it('still honours a properly quote-wrapped cell at field start', () => {
    expect(parseDelimited('"a,b"\tc', '\t')).toEqual([['a,b', 'c']])
    expect(parseDelimited('"say ""hi"""\tc', '\t')).toEqual([['say "hi"', 'c']])
  })
})

describe('parseImportText — a stray quote must not drop the rows below it (2026-06-18)', () => {
  // The real incident: one OUT row's reason ended in a lone `"` and the
  // parser dropped the 10 rows beneath it (only the 4 above survived).
  const sheet = [
    '9000007561\t17210\tSL\tLebaya, Vovodi L.\tMega Town\tnot feeling well\tJune 18\tJune 20',
    '9000006922\t18152\tEL\tZufozu, Yacezu\tEton Centris\tfamily emergency\tJune 18\tJune 20',
    '9000004856\t14495\tEL\tRace Jr, Leguba S.\tCeladon Tower 1\tsevere flank pain were recommended."\tJune 17\tJune 19',
    '9000004119\t16089\tVacation Leave\tCebapu, Bami Marvin\tThomson Reuters\trest and recharge\tJune 18\tJune 29',
    '9000004299\t18297\tAWOL\tGucece, Foya Christian\tMajestic Landscape\tNot reporting June 16\tJune 16\tVerify',
  ].join('\n')
  const { rows } = parseImportText(sheet, YEAR)

  it('recognizes every row, including those after the stray-quote row', () => {
    expect(rows.map((r) => r.name)).toEqual([
      'Lebaya, Vovodi L.',
      'Zufozu, Yacezu',
      'Race Jr, Leguba S.',
      'Cebapu, Bami Marvin',
      'Gucece, Foya Christian',
    ])
  })
  it('keeps the stray-quote row’s own dates intact', () => {
    const race = rows.find((r) => r.name.startsWith('Race'))!
    expect(race.movementType).toBe('on_emergency_leave')
    expect(race.effectiveDate).toBe('2026-06-17')
    expect(race.expectedReturn).toBe('2026-06-19')
  })
})

describe('parseImportText — section awareness (the 2026-05-29 bug)', () => {
  // Mirrors the real sheet: a DEPLOYED section (returns) then an OUT section.
  const sheet = [
    '1. DEPLOYED  (Given assignment order)',
    '9000000280\t4563\tSL\tKatiya, Ragu Rosauro C.\tANZ Libis\tShoulder pain\tMay 26\tMay 28',
    '9000006871\t17151\tVL\tNorano, Noleka Telbasa\tDeltawood\tvisit family\tMay 16\tMay 27',
    'OUT GUARDS',
    '9000003340\t11114\tEL\tNotimi, Ralele C.\tAccenture Vista\tlate mother papers\tMay 26\tVerify',
    '\t\tResigned\tCenono, Puceya\tUP-Ayala TechnoHub\t\tMay 26\tVerify',
  ].join('\n')

  const { rows } = parseImportText(sheet, YEAR)

  it('treats DEPLOYED rows as assignment_order (return to duty), NOT leave', () => {
    const katiya = rows.find((r) => r.name.startsWith('Katiya'))!
    expect(katiya.section).toBe('deployed')
    expect(katiya.movementType).toBe('assignment_order')
    // deployment date = the END column (return date), not the leave start
    expect(katiya.effectiveDate).toBe('2026-05-28')
    expect(katiya.expectedReturn).toBeNull()
    expect(katiya.reason).toContain('Returned from Sick Leave')
  })

  it('treats OUT rows as the actual leave/out movement', () => {
    const notimi = rows.find((r) => r.name.startsWith('Notimi'))!
    expect(notimi.section).toBe('out')
    expect(notimi.movementType).toBe('on_emergency_leave')
    expect(notimi.effectiveDate).toBe('2026-05-26')
    expect(notimi.expectedReturn).toBeNull()
    expect(notimi.parseNote).toBe('No end date') // EL requires an end date
  })

  it('matches code-less resigned rows by leaving guardCode empty for name match', () => {
    const cenono = rows.find((r) => r.name.startsWith('Cenono'))!
    expect(cenono.guardCode).toBe('')
    expect(cenono.movementType).toBe('resigned')
    expect(cenono.section).toBe('out')
  })

  it('skips section-header and legend lines', () => {
    expect(rows).toHaveLength(4) // 2 deployed + 2 out; headers skipped
    expect(rows.every((r) => r.name !== '')).toBe(true)
  })
})

describe('parseImportText — dates survive an extra column (multi-line reason shift)', () => {
  it('finds start/end by scanning, even with a blank column before the dates', () => {
    // Extra empty cell between the reason and the date columns (mimics the
    // layout shift from a long quoted AWOL Information Report).
    const sheet = [
      'OUT GUARDS',
      '9000004299\t18297\tAWOL\tGucece, Foya Christian P.\tMajestic Landscape\t"Information Report\nWHAT: AWOL"\t\tMay 28\tVerify',
    ].join('\n')
    const { rows } = parseImportText(sheet, YEAR)
    const gucece = rows.find((r) => r.name.startsWith('Gucece'))!
    expect(gucece.movementType).toBe('awol_confirmed')
    expect(gucece.effectiveDate).toBe('2026-05-28') // start picked up despite the blank column
    expect(gucece.expectedReturn).toBeNull()         // "Verify" → no end
  })
})

describe('parseImportText — captures the Update/Remarks column (after End)', () => {
  it('reads remarks from the column following the end date', () => {
    const sheet = [
      'OUT GUARDS',
      '\t\tResigned\tCenono, Puceya\tUP-Ayala TechnoHub\t\tMay 26\tVerify\tDELETE NEXT DAY',
      '9000009075\t9093\tVL\tMise, Tiraya\tMajestic Landscape\tgo home\tMay 28\tJune 8\tBTD Request',
    ].join('\n')
    const { rows } = parseImportText(sheet, YEAR)
    expect(rows.find((r) => r.name.startsWith('Cenono'))!.remarks).toBe('DELETE NEXT DAY')
    const mise = rows.find((r) => r.name.startsWith('Mise'))!
    expect(mise.effectiveDate).toBe('2026-05-28')
    expect(mise.expectedReturn).toBe('2026-06-08')
    expect(mise.remarks).toBe('BTD Request')
  })
})

describe('parseImportText — onboarding + unrecognized', () => {
  it('marks NG - INT as skip; rows with an unrecognized status are dropped as junk', () => {
    const sheet = [
      'OUT GUARDS',
      '\t18845\tNG - INT\tZuyavo, Tinofo A.\tAmaia Steps\tOJT\tMay 26\tMay 27',
      '\t999\tFoobar\tNobody X\tDet\treason\tMay 1\tMay 2',
    ].join('\n')
    const { rows, skippedLines } = parseImportText(sheet, YEAR)
    const zuyavo = rows.find((r) => r.name.startsWith('Zuyavo'))!
    expect(zuyavo.movementType).toBe('skip')
    // "Foobar" matches no status synonym → the row can't be located → skipped.
    expect(rows.find((r) => r.name.startsWith('Nobody'))).toBeUndefined()
    expect(skippedLines).toBeGreaterThanOrEqual(2) // section header + the junk row
  })

  it('marks NG-OJT and Duty rows as skip (the 2026-06-10 sheet variants)', () => {
    const sheet = [
      '1. DEPLOYED',
      '9000004115\t18901\tNG-OJT\tZuzumi, Leka Grace A.\tTRAG\tFOR MEDICAL | OJT\tJune 9\tJune 11',
      '96360734\t18899\tDuty\tZugu Guse, Zudise C.\tTRAG\tFOR MEDICAL | OJT',
    ].join('\n')
    const { rows } = parseImportText(sheet, YEAR)
    expect(rows.find((r) => r.name.startsWith('Zuzumi'))!.movementType).toBe('skip')
    expect(rows.find((r) => r.name.startsWith('Zugu Guse'))!.movementType).toBe('skip')
  })
})

describe('parseImportText — Suspension rows with the start date in the reason column', () => {
  // Real layout from the 2026-06-10 sheet: no reason cell — the start date is
  // typed one column early, then a blank, then the end date.
  it('realigns start (reason slot) and end (after the blank column)', () => {
    const sheet = [
      'OUT GUARDS',
      '9000004708\t18330\tSuspension\tDivoba, Fodimi S.\tTRAG\tJune 1\t\tJune 11',
    ].join('\n')
    const { rows } = parseImportText(sheet, YEAR)
    const divoba = rows.find((r) => r.name.startsWith('Divoba'))!
    expect(divoba.movementType).toBe('suspended')
    expect(divoba.effectiveDate).toBe('2026-06-01')
    expect(divoba.expectedReturn).toBe('2026-06-11')
    expect(divoba.reason).toBe('') // the date is NOT a reason
  })
})

describe('parseImportText — DEPLOYED rows never fall back to the leave start date', () => {
  it('leaves effectiveDate null when the return date is "Verify"', () => {
    const sheet = [
      '1. DEPLOYED  (Given assignment order)',
      '9000007968\t18437\tSL\tPunoba, Setigu Wisson R.\tEton WestEnd Square\tBody pain\tMay 9\tVerify',
    ].join('\n')
    const { rows } = parseImportText(sheet, YEAR)
    const punoba = rows.find((r) => r.name.startsWith('Punoba'))!
    expect(punoba.movementType).toBe('assignment_order')
    // The May 9 leave START must not become the return-to-duty date.
    expect(punoba.effectiveDate).toBeNull()
    expect(punoba.parseNote).toBe('No deployment date')
  })
})
