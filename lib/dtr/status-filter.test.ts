import { describe, it, expect } from 'vitest'
import { dtrCellMatchesStatusFilter, dtrRowMatchesSearch, type DtrStatusFilterCell } from './status-filter'
import { dtrRawExportHref } from './raw-export-href'

const cell = (o: Partial<DtrStatusFilterCell> = {}): DtrStatusFilterCell =>
  ({ confirmed: true, isExtension: false, flagType: null, edited: false, status: 'present', ...o })

describe('dtrCellMatchesStatusFilter (the pivot page chips)', () => {
  it('"All" keeps everything, even an empty cell', () => {
    expect(dtrCellMatchesStatusFilter(null, '')).toBe(true)
  })
  it('any chip drops an empty cell', () => {
    expect(dtrCellMatchesStatusFilter(null, 'edited')).toBe(false)
  })
  it.each([
    ['unconfirmed', cell({ confirmed: false }), cell()],
    ['extension', cell({ isExtension: true }), cell()],
    ['flagged', cell({ flagType: 'mismatch' }), cell({ flagType: 'extension' })],
    ['edited', cell({ edited: true }), cell()],
    ['day_off', cell({ status: 'day_off' }), cell()],
  ])('%s keeps the matching cell and drops the other', (chip, yes, no) => {
    expect(dtrCellMatchesStatusFilter(yes, chip)).toBe(true)
    expect(dtrCellMatchesStatusFilter(no, chip)).toBe(false)
  })
  // Failure caught: a no-post Day-Off the supervisor cannot confirm/edit stays in the Unconfirmed list forever (the counters say 0).
  it('a read-only home-store Day-Off is kept by "All" and "Day-off" only, never by unconfirmed / flagged / edited', () => {
    const ro = cell({ status: 'day_off', confirmed: false, flagType: 'day_off_conflict', edited: true, readOnly: true })
    expect(dtrCellMatchesStatusFilter(ro, '')).toBe(true)
    expect(dtrCellMatchesStatusFilter(ro, 'day_off')).toBe(true)
    for (const chip of ['unconfirmed', 'flagged', 'edited']) expect(dtrCellMatchesStatusFilter(ro, chip)).toBe(false)
  })
  it('an unknown chip keeps the cell (page behaviour)', () => {
    expect(dtrCellMatchesStatusFilter(cell(), 'bogus')).toBe(true)
  })
})

describe('dtrRawExportHref', () => {
  it('carries the period always and only the filters that are set', () => {
    expect(dtrRawExportHref('/x/export', { periodStart: '2026-10-01', periodEnd: '2026-10-15' }))
      .toBe('/x/export?periodStart=2026-10-01&periodEnd=2026-10-15')
  })
  it('encodes sa / status / q', () => {
    const href = dtrRawExportHref('/x/export', { periodStart: 'a', periodEnd: 'b', sa: 'e1', status: 'edited', q: 'mc donald&co' })
    const p = new URL(href, 'http://h').searchParams
    expect(p.get('sa')).toBe('e1')
    expect(p.get('status')).toBe('edited')
    expect(p.get('q')).toBe('mc donald&co')
  })
})

describe('dtrRowMatchesSearch (shared by the pivot and the raw export)', () => {
  const row = { detachmentName: 'Branch Alpha', groupLabel: 'Group 22 · Iloilo', guardName: 'Ana Reyes' }
  it('empty q keeps every row', () => expect(dtrRowMatchesSearch('', row)).toBe(true))
  it.each([['alpha'], ['iloilo'], ['group 22'], ['ana r']])('matches %s (branch, group label or guard)', (q) => {
    expect(dtrRowMatchesSearch(q, row)).toBe(true)
  })
  it('does not match something in none of them, and a missing group label is just empty', () => {
    expect(dtrRowMatchesSearch('cebu', row)).toBe(false)
    expect(dtrRowMatchesSearch('group', { ...row, groupLabel: null })).toBe(false)
  })
})

describe('dtrRowMatchesSearch — a group NUMBER matches exactly', () => {
  const row = (groupLabel: string | null, detachmentName = 'Branch', guardName = 'Ana Reyes') =>
    ({ detachmentName, groupLabel, guardName })
  it('"group 3" keeps Group 3 (with or without a name) but not Group 30–39 or Group 13', () => {
    expect(dtrRowMatchesSearch('group 3', row('Group 3'))).toBe(true)
    expect(dtrRowMatchesSearch('group 3', row('Group 3 · Bacolod'))).toBe(true)
    expect(dtrRowMatchesSearch('group 3', row('Group 30'))).toBe(false)
    expect(dtrRowMatchesSearch('group 3', row('Group 39 · Iloilo'))).toBe(false)
    expect(dtrRowMatchesSearch('3', row('Group 13'))).toBe(false)
    expect(dtrRowMatchesSearch('3', row('Group 3'))).toBe(true)
  })
  it('a later exact occurrence still counts ("group 3" vs "Group 30 · Group 3 annex")', () => {
    expect(dtrRowMatchesSearch('group 3', row('Group 30 · Group 3 annex'))).toBe(true)
  })
  it('text that does not end/start in a digit stays a substring match', () => {
    expect(dtrRowMatchesSearch('iloilo', row('Group 22 · Iloilo'))).toBe(true)
    expect(dtrRowMatchesSearch('grou', row('Group 22'))).toBe(true)
    expect(dtrRowMatchesSearch('group ', row('Group 22'))).toBe(true)
  })
  it('branch and guard names keep the plain substring rule', () => {
    expect(dtrRowMatchesSearch('ayala 3', row(null, 'Ayala 30'))).toBe(true)
    expect(dtrRowMatchesSearch('rey', row(null))).toBe(true)
    expect(dtrRowMatchesSearch('', row(null))).toBe(true)
  })
})
