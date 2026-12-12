import { describe, it, expect } from 'vitest'
import { buildRosterCsv, rosterCsvFilename } from './roster-csv'
import type { GuardRow } from './types'

function guard(overrides: Partial<GuardRow>): GuardRow {
  return {
    id: 'g1',
    fullName: 'DELA CRUZ, JUAN',
    guardCode: '12345',
    position: 'Security Guard',
    roleLabel: null,
    status: 'on_duty',
    effectiveStatus: null,
    effectiveSourceLeaveType: null,
    derivedStatus: 'active',
    leaveType: null,
    leaveStart: null,
    leaveEnd: null,
    latest3rdDayStatus: null,
    latest3rdDayDate: null,
    latestBackToDutyStatus: null,
    contactNumber: null,
    contactNumbers: [],
    city: null,
    residence: null,
    height: null,
    age: null,
    education: null,
    startDate: null,
    endDate: null,
    reason: null,
    remarks: null,
    remarksUpdatedAt: null,
    detachmentId: 'd1',
    detachmentName: 'Ayala North Exchange',
    hasFlaggedMovement: false,
    borrowedFromName: null,
    awol_notice_sequence: null,
    outSince: null,
    arrival: null,
    hireDateLabel: null,
    ewTenureLabel: null,
    detachmentSinceLabel: null,
    detachmentTenureLabel: null,
    detachmentTenureEstimated: false,
    offenseCount: 0,
    offenses: [],
    warningCount: 0,
    doc201Expired: [],
    doc201Expiring: [],
    ...overrides,
  } as GuardRow
}

describe('buildRosterCsv', () => {
  it('emits a header row + one CRLF-separated line per guard', () => {
    const csv = buildRosterCsv([guard({}), guard({ id: 'g2', fullName: 'SANTOS, MARIA' })])
    const lines = csv.split('\r\n')
    expect(lines[0]).toBe('Guard Code,Name,Position,Status,Detachment,Start,End,Reason,Contact,Remarks,EW Hire Date,EW Tenure,Det Since,Det Tenure,# Offenses,Offenses,# Warnings,# Expired 201,Expired 201 Files,# Expiring 201 (30d),Expiring 201 Files')
    expect(lines).toHaveLength(3)
    // The name contains a comma, so it must be RFC-4180 quoted.
    expect(lines[1]).toContain('"DELA CRUZ, JUAN"')
  })

  it('quotes cells containing commas or quotes (RFC-4180)', () => {
    const csv = buildRosterCsv([guard({ remarks: 'late, again', fullName: 'A "Ace" B' })])
    const row = csv.split('\r\n')[1]
    expect(row).toContain('"late, again"')
    expect(row).toContain('"A ""Ace"" B"')
  })

  it('prefers effectiveStatus over stored status and formats it', () => {
    const csv = buildRosterCsv([guard({ status: 'on_sick_leave', effectiveStatus: 'awol_unverified' })])
    const row = csv.split('\r\n')[1]
    // formatStatus turns the key into a human label; the AWOL key must win.
    expect(row.toLowerCase()).toContain('awol')
    expect(row.toLowerCase()).not.toContain('sick')
  })

  it('joins multiple contact numbers with " / "', () => {
    const csv = buildRosterCsv([guard({ contactNumbers: ['0917', '0928'] })])
    expect(csv.split('\r\n')[1]).toContain('0917 / 0928')
  })

  it('emits the 201 doc lines with their humanized labels and counts', () => {
    const csv = buildRosterCsv([guard({
      doc201Expired: [
        { key: 'nbi_clearance', expiryLabel: 'Mar 3, 2025', daysOverdue: 480, overdueLabel: '1y 4m overdue' },
        { key: 'drug_test', expiryLabel: 'Jun 1, 2026', daysOverdue: 55, overdueLabel: '55d overdue' },
      ],
      doc201Expiring: [
        { key: 'police_clearance', expiryLabel: 'Aug 7, 2026', daysLeft: 12, dueLabel: 'in 12d' },
      ],
    })])
    const row = csv.split('\r\n')[1]
    // The expiry labels contain commas, so each doc cell is RFC-4180 quoted;
    // the joined content still reads as one " | "-separated list.
    expect(row).toContain('"NBI — Mar 3, 2025 · 1y 4m overdue | Drug Test — Jun 1, 2026 · 55d overdue"')
    expect(row).toContain('"Police — Aug 7, 2026 · in 12d"')
    // Counts precede their doc-list column: 2 expired, then 1 expiring.
    expect(row).toContain('2,"NBI — Mar 3, 2025')
    expect(row).toContain('1,"Police — Aug 7, 2026')
    // Overdue days are NOT emitted raw once humanized — the label is the source.
    expect(row).not.toContain('480')
  })

  it('leaves both 201 columns empty for a clean guard', () => {
    const csv = buildRosterCsv([guard({})])
    const row = csv.split('\r\n')[1]
    // …,# Warnings=0,# Expired 201=0,Expired 201 Files='',# Expiring=0,Expiring=''
    expect(row.endsWith('0,0,,0,')).toBe(true)
  })
})

describe('rosterCsvFilename', () => {
  it('slugifies the detachment name and appends the date', () => {
    expect(rosterCsvFilename('Ayala North Exchange', '2026-06-21')).toBe('roster-ayala-north-exchange-2026-06-21.csv')
  })
  it('falls back to "roster" when the name is empty or symbol-only', () => {
    expect(rosterCsvFilename('', '2026-06-21')).toBe('roster-roster-2026-06-21.csv')
    expect(rosterCsvFilename('***', '2026-06-21')).toBe('roster-roster-2026-06-21.csv')
  })
})
