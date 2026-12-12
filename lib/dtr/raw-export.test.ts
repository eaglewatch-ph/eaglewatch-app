import { describe, it, expect } from 'vitest'
import { buildDtrRawCsv, filterDtrRawEntries, type DtrRawEntry } from './raw-export'

const e = (o: Partial<DtrRawEntry> & { id: string }): DtrRawEntry => ({
  guard_id: 'g1', detachment_id: 'd1', work_date: '2026-10-01', time_in: null, time_out: null,
  hours_worked: 10, hours_rendered: null, is_extension: false, status: 'present', shift: 'DS',
  confirmed_at: null, confirmed_by: null, manually_edited_at: null,
  edit_reason_code: null, edit_reason_detail: null, flag_type: null, source: null, updated_at: null,
  employees: { full_name: 'Ana Reyes', guard_code: 'G1' }, ...o,
})
const names = new Map([['d1', 'Alpha'], ['d2', 'Bravo']])
const groupLabelById = new Map<string, string | null>([['d1', 'Group 22 · Iloilo'], ['d2', null]])
const labels = { detachmentNameById: names, groupLabelById }
const ctx = { ...labels, actorNameById: new Map([['u1', 'Confirmer']]) }

describe('buildDtrRawCsv row mapping', () => {
  it('maps every column; Hours falls back worked→rendered via dtrEntryHours; PHT stamps', () => {
    const csv = buildDtrRawCsv([e({
      id: 'a', hours_rendered: 12, time_in: '2026-10-01T22:30:00Z', confirmed_at: '2026-10-02T01:00:00Z', confirmed_by: 'u1',
      is_extension: true, flag_type: 'extension', edit_reason_code: 'typo', edit_reason_detail: 'x',
      manually_edited_at: '2026-10-02T02:00:00Z',
    })], ctx)
    const [, row] = csv.split('\r\n')
    expect(row).toContain('2026-10-01,G1,Ana Reyes,Alpha,Group 22 · Iloilo,DS,')
    expect(row).toContain('"Oct 2, 2026, 6:30:00 AM"') // 22:30Z on the 1st is 06:30 PHT on the 2nd
    expect(row).toContain(',12,present,Yes,')
    expect(row).toContain('Confirmer')
    expect(row).toContain('typo: x,extension')
  })
  it('a day-off with stale hours exports 0; blanks stay blank (no "—", no uuid)', () => {
    const csv = buildDtrRawCsv([e({ id: 'b', status: 'day_off', hours_worked: 8, confirmed_by: 'unknown-uuid' })], ctx)
    const row = csv.split('\r\n')[1]
    expect(row).toBe('2026-10-01,G1,Ana Reyes,Alpha,Group 22 · Iloilo,DS,,,0,day_off,No,,,,,')
  })
  it('neutralises formula injection in a guard name', () => {
    const csv = buildDtrRawCsv([e({ id: 'c', employees: { full_name: '=cmd|x', guard_code: null } })], ctx)
    expect(csv.split('\r\n')[1]).toContain("'=cmd|x")
  })
  it('sorts by date, branch, guard', () => {
    const csv = buildDtrRawCsv([
      e({ id: '3', work_date: '2026-10-02' }),
      e({ id: '2', detachment_id: 'd2' }),
      e({ id: '1' }),
    ], ctx)
    expect(csv.split('\r\n').slice(1).map((l) => l.split(',').slice(0, 4).join('|')))
      .toEqual(['2026-10-01|G1|Ana Reyes|Alpha', '2026-10-01|G1|Ana Reyes|Bravo', '2026-10-02|G1|Ana Reyes|Alpha'])
    // an ungrouped branch leaves the Group cell blank
    expect(csv.split('\r\n')[2]).toContain('Bravo,,DS')
  })
})

describe('filterDtrRawEntries mirrors the grid', () => {
  const rows = [
    e({ id: '1', guard_id: 'g1', employees: { full_name: 'Ana', guard_code: '1' } }),
    e({ id: '2', guard_id: 'g1', work_date: '2026-10-02', manually_edited_at: 'x', employees: { full_name: 'Ana', guard_code: '1' } }),
    e({ id: '3', guard_id: 'g2', detachment_id: 'd2', employees: { full_name: 'Ben', guard_code: '2' } }),
  ]
  it('no filters → everything', () => expect(filterDtrRawEntries(rows, labels, {})).toHaveLength(3))
  it("'flagged' also keeps a guard whose only attention item is an OPEN DAR conflict (not a resolved one)", () => {
    expect(filterDtrRawEntries(rows, labels, { status: 'flagged' })).toEqual([])
    const open = new Set(['d2|g2|2026-10-01'])
    expect(filterDtrRawEntries(rows, labels, { status: 'flagged', darOpenConflicts: open }).map((r) => r.id)).toEqual(['3'])
    // the key is per detachment: the same guard/date at another site is not flagged
    expect(filterDtrRawEntries(rows, labels, { status: 'flagged', darOpenConflicts: new Set(['d1|g2|2026-10-01']) })).toEqual([])
  })
  it('chip keeps all of a matching guard-row, not just the matching day', () => {
    expect(filterDtrRawEntries(rows, labels, { status: 'edited' }).map((r) => r.id)).toEqual(['1', '2'])
  })
  it('the same guard in two branches is two grid rows', () => {
    const two = [...rows, e({ id: '4', guard_id: 'g1', detachment_id: 'd2', employees: { full_name: 'Ana', guard_code: '1' } })]
    expect(filterDtrRawEntries(two, labels, { status: 'edited' }).map((r) => r.id)).toEqual(['1', '2'])
  })
  it('q: branch name keeps its guards; guard name keeps theirs', () => {
    expect(filterDtrRawEntries(rows, labels, { q: 'bravo' }).map((r) => r.id)).toEqual(['3'])
    expect(filterDtrRawEntries(rows, labels, { q: 'ANA' }).map((r) => r.id)).toEqual(['1', '2'])
  })
  it('q matches the branch GROUP label too ("iloilo", "group 22"), like the grid', () => {
    expect(filterDtrRawEntries(rows, labels, { q: 'iloilo' }).map((r) => r.id)).toEqual(['1', '2'])
    expect(filterDtrRawEntries(rows, labels, { q: 'GROUP 22' }).map((r) => r.id)).toEqual(['1', '2'])
    expect(filterDtrRawEntries(rows, labels, { q: 'group 9' })).toEqual([])
  })
  it('q "group 2" does NOT keep Group 22 (exact group number, same as the grid)', () => {
    expect(filterDtrRawEntries(rows, labels, { q: 'group 2' })).toEqual([])
    expect(filterDtrRawEntries(rows, labels, { q: 'group 22' }).map((r) => r.id)).toEqual(['1', '2'])
  })
  it('a null snapshot (number-only or no label) just never matches on the name', () => {
    const numberOnly = { ...labels, groupLabelById: new Map<string, string | null>([['d1', 'Group 22'], ['d2', null]]) }
    expect(filterDtrRawEntries(rows, numberOnly, { q: 'iloilo' })).toEqual([])
    expect(filterDtrRawEntries(rows, numberOnly, { q: 'group 22' }).map((r) => r.id)).toEqual(['1', '2'])
  })
  // Failure caught: the Day-off chip kept a guard on screen (a read-only no-post Day-Off under the home site) but the file dropped the
  // whole guard group, worked shifts included, because only own-site rows were exported.
  it('the Day-off chip keeps a guard whose Day-Off is a placed home-store row, with their worked shifts; unconfirmed does not count it', () => {
    const placedOff = e({ id: 'off', guard_id: 'g1', status: 'day_off', work_date: '2026-10-03', homeStoreReadOnly: true, employees: { full_name: 'Ana', guard_code: '1' } })
    const withOff = [rows[0], placedOff]
    expect(filterDtrRawEntries(withOff, labels, { status: 'day_off' }).map((r) => r.id)).toEqual(['1', 'off'])
    expect(filterDtrRawEntries([placedOff], labels, { status: 'unconfirmed' })).toEqual([])
    // without the placed row the guard has no Day-Off and the chip drops them: the pre-fix file
    expect(filterDtrRawEntries([rows[0]], labels, { status: 'day_off' })).toEqual([])
  })
  it('q AND chip both apply', () => {
    expect(filterDtrRawEntries(rows, labels, { q: 'ben', status: 'edited' })).toEqual([])
  })
})
