import { describe, it, expect } from 'vitest'
import {
  parseWorkExperienceCsv,
  matchRowsToEmployees,
  normalizeName,
  type MatchMaps,
} from './work-experience-import'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function csvOf(rows: string[], header = true): string {
  const headerRow = 'guard_code,full_name,employer_name,position_title,start_date,end_date,is_security_related'
  const lines = header ? [headerRow, ...rows] : rows
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// parseWorkExperienceCsv
// ---------------------------------------------------------------------------

describe('parseWorkExperienceCsv', () => {
  it('parses a minimal valid row', () => {
    const csv = csvOf(['GC001,Juan dela Cruz,SecureCo,,,,no'])
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(errors).toHaveLength(0)
    expect(rows).toHaveLength(1)
    expect(rows[0].guardCode).toBe('GC001')
    expect(rows[0].fullName).toBe('Juan dela Cruz')
    expect(rows[0].employerName).toBe('SecureCo')
    expect(rows[0].positionTitle).toBeNull()
    expect(rows[0].startDate).toBeNull()
    expect(rows[0].endDate).toBeNull()
    expect(rows[0].isSecurityRelated).toBe(false)
  })

  it('parses header regardless of column order', () => {
    const csv = [
      'is_security_related,employer_name,end_date,start_date,position_title,full_name,guard_code',
      'yes,SecureCo,2023-12-31,2022-01-01,Guard,Juan dela Cruz,GC001',
    ].join('\n')
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(errors).toHaveLength(0)
    expect(rows[0].guardCode).toBe('GC001')
    expect(rows[0].isSecurityRelated).toBe(true)
    expect(rows[0].startDate).toBe('2022-01-01')
    expect(rows[0].endDate).toBe('2023-12-31')
  })

  it('handles a quoted-comma field in employer_name', () => {
    const csv = csvOf(['GC002,Maria Santos,"Santos, Inc.",Security Officer,2021-03-01,,yes'])
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(errors).toHaveLength(0)
    expect(rows[0].employerName).toBe('Santos, Inc.')
    expect(rows[0].positionTitle).toBe('Security Officer')
  })

  it('handles escaped double-quotes inside a quoted field', () => {
    // RFC 4180: inner double-quotes are escaped as "" (two consecutive quotes)
    // The CSV field is: """Alpha"" Security Co." which decodes to: "Alpha" Security Co.
    const csv = csvOf(['GC003,Jose Reyes,"""Alpha"" Security Co.",,,,no'])
    const { rows } = parseWorkExperienceCsv(csv)
    expect(rows[0].employerName).toBe('"Alpha" Security Co.')
  })

  describe('is_security_related coercion', () => {
    it.each([
      ['yes', true],
      ['YES', true],
      ['Yes', true],
      ['true', true],
      ['TRUE', true],
      ['1', true],
      ['y', true],
      ['Y', true],
      ['no', false],
      ['false', false],
      ['0', false],
      ['', false],
    ])('coerces "%s" → %s', (input, expected) => {
      const csv = csvOf([`GC001,Test Guard,TestCo,,,,${input}`])
      const { rows } = parseWorkExperienceCsv(csv)
      expect(rows[0]?.isSecurityRelated).toBe(expected)
    })
  })

  it('emits an error for a bad start_date', () => {
    const csv = csvOf(['GC001,Juan dela Cruz,SecureCo,,01/15/2022,,yes'])
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(rows).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(/start_date/)
    expect(errors[0]).toMatch(/line 2/)
  })

  it('emits an error for a rolled-over date (2026-02-30)', () => {
    const csv = csvOf(['GC001,Juan dela Cruz,SecureCo,,2026-02-30,,yes'])
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(rows).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(/start_date/)
  })

  it('emits an error for a bad end_date', () => {
    const csv = csvOf(['GC001,Juan dela Cruz,SecureCo,,2022-01-01,Dec 2023,yes'])
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(rows).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(/end_date/)
  })

  it('emits an error when employer_name is missing', () => {
    const csv = csvOf(['GC001,Juan dela Cruz,,,,,yes'])
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(rows).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(/employer_name is required/)
  })

  it('emits an error when both guard_code and full_name are missing', () => {
    const csv = csvOf([',,SecureCo,,,,yes'])
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(rows).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(/guard_code or full_name/)
  })

  it('collects errors but still returns valid rows from other lines', () => {
    const csv = csvOf([
      'GC001,Juan dela Cruz,SecureCo,,,,no',   // valid
      'GC002,Maria Santos,,,,,yes',             // missing employer_name
      'GC003,Jose Reyes,OtherCorp,,,,yes',     // valid
    ])
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(rows).toHaveLength(2)
    expect(errors).toHaveLength(1)
    expect(rows.map((r) => r.guardCode)).toEqual(['GC001', 'GC003'])
  })

  it('skips blank lines without error', () => {
    const csv = csvOf([
      'GC001,Juan dela Cruz,SecureCo,,,,no',
      '',
      '',
      'GC002,Maria Santos,OtherCorp,,,,yes',
    ])
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(errors).toHaveLength(0)
    expect(rows).toHaveLength(2)
  })

  it('returns a header-not-found error when columns are missing', () => {
    const csv = 'name,company\nJuan,SecureCo'
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(rows).toHaveLength(0)
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(/No valid header row/)
  })

  it('treats a present-but-empty end_date as null (ongoing)', () => {
    const csv = csvOf(['GC001,Juan dela Cruz,SecureCo,,2020-01-01,,yes'])
    const { rows } = parseWorkExperienceCsv(csv)
    expect(rows[0].endDate).toBeNull()
  })

  it('accepts a case-insensitive header', () => {
    const csv = [
      'Guard_Code,Full_Name,Employer_Name,Position_Title,Start_Date,End_Date,Is_Security_Related',
      'GC001,Juan dela Cruz,SecureCo,,,,yes',
    ].join('\n')
    const { rows, errors } = parseWorkExperienceCsv(csv)
    expect(errors).toHaveLength(0)
    expect(rows).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------
// matchRowsToEmployees
// ---------------------------------------------------------------------------

describe('matchRowsToEmployees', () => {
  const maps: MatchMaps = {
    byGuardCode: new Map([
      ['GC001', 'emp-uuid-1'],
      ['GC002', 'emp-uuid-2'],
    ]),
    byName: new Map([
      [normalizeName('Maria Santos'), 'emp-uuid-2'],
      [normalizeName('Jose Reyes'), 'emp-uuid-3'],
    ]),
  }

  it('matches by guard_code first (exact match)', () => {
    const row = {
      guardCode: 'GC001',
      fullName: 'Somebody Else',
      employerName: 'TestCo',
      positionTitle: null,
      startDate: null,
      endDate: null,
      isSecurityRelated: false,
    }
    const { matched, unmatched } = matchRowsToEmployees([row], maps)
    expect(matched).toHaveLength(1)
    expect(matched[0].employeeId).toBe('emp-uuid-1')
    expect(unmatched).toHaveLength(0)
  })

  it('falls back to full_name when guard_code is absent', () => {
    const row = {
      guardCode: null,
      fullName: 'Maria Santos',
      employerName: 'OtherCorp',
      positionTitle: null,
      startDate: null,
      endDate: null,
      isSecurityRelated: true,
    }
    const { matched } = matchRowsToEmployees([row], maps)
    expect(matched).toHaveLength(1)
    expect(matched[0].employeeId).toBe('emp-uuid-2')
  })

  it('falls back to full_name when guard_code does not match', () => {
    const row = {
      guardCode: 'GC999',  // not in map
      fullName: 'Jose Reyes',
      employerName: 'Corp',
      positionTitle: null,
      startDate: null,
      endDate: null,
      isSecurityRelated: false,
    }
    const { matched } = matchRowsToEmployees([row], maps)
    expect(matched).toHaveLength(1)
    expect(matched[0].employeeId).toBe('emp-uuid-3')
  })

  it('uses guard_code match precedence even when full_name also matches a different employee', () => {
    // GC002 → emp-uuid-2, but "Maria Santos" also → emp-uuid-2 — same employee, guard_code wins
    // Set up a case where guard_code points to emp-uuid-1 but name points to emp-uuid-2
    const altMaps: MatchMaps = {
      byGuardCode: new Map([['GC001', 'emp-uuid-1']]),
      byName: new Map([[normalizeName('Maria Santos'), 'emp-uuid-2']]),
    }
    const row = {
      guardCode: 'GC001',
      fullName: 'Maria Santos',
      employerName: 'TestCo',
      positionTitle: null,
      startDate: null,
      endDate: null,
      isSecurityRelated: false,
    }
    const { matched } = matchRowsToEmployees([row], altMaps)
    // guard_code takes precedence
    expect(matched[0].employeeId).toBe('emp-uuid-1')
  })

  it('puts unmatched rows in unmatched array', () => {
    const row = {
      guardCode: 'GC999',
      fullName: 'Unknown Person',
      employerName: 'NoMatch Corp',
      positionTitle: null,
      startDate: null,
      endDate: null,
      isSecurityRelated: false,
    }
    const { matched, unmatched } = matchRowsToEmployees([row], maps)
    expect(matched).toHaveLength(0)
    expect(unmatched).toHaveLength(1)
    expect(unmatched[0].guardCode).toBe('GC999')
  })

  it('normalizes name whitespace when matching', () => {
    const normMaps: MatchMaps = {
      byGuardCode: new Map(),
      byName: new Map([[normalizeName('Juan  Dela   Cruz'), 'emp-uuid-4']]),
    }
    const row = {
      guardCode: null,
      fullName: '  Juan  Dela   Cruz  ',  // extra spaces
      employerName: 'TestCo',
      positionTitle: null,
      startDate: null,
      endDate: null,
      isSecurityRelated: false,
    }
    const { matched } = matchRowsToEmployees([row], normMaps)
    expect(matched).toHaveLength(1)
    expect(matched[0].employeeId).toBe('emp-uuid-4')
  })
})
