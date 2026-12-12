import { describe, it, expect } from 'vitest'
import { buildSoundoffCsv, type SoundoffExportRow } from './history-export'

const r = (o: Partial<SoundoffExportRow> & { id: string }): SoundoffExportRow => ({
  type: 'start', shift: 'DS', hours_rendered: null, photo_url: null, photo_source: null, latitude: null, longitude: null,
  submitted_at: '2026-10-02T01:00:00.000Z', detachment_id: 'd', guard_id: 'g',
  edit_reason_code: null, edit_reason_detail: null,
  employees: { full_name: 'Ana', guard_code: 'G1' }, detachments: { name: 'Alpha', client_id: 'c1' }, ...o,
})
const clients = new Map([['c1', 'McDonalds']])

describe('buildSoundoffCsv row mapping', () => {
  it('blanks stay blank — no "—", no nulls, no ids', () => {
    const row = buildSoundoffCsv([r({ id: 'a', employees: null, detachments: null })], clients).split('\r\n')[1]
    expect(row).toBe('"Oct 2, 2026, 9:00:00 AM",,,,,start,DS,,,,,,')
  })
  it('keeps zero coordinates / hours (0 is data, not blank)', () => {
    const row = buildSoundoffCsv([r({ id: 'a', latitude: 0, longitude: 0, hours_rendered: 0 })], clients).split('\r\n')[1]
    expect(row).toContain(',DS,0,0,0,')
  })
  it('edit reason with only a code, only a detail, or neither', () => {
    const col = (o: Partial<SoundoffExportRow>) => buildSoundoffCsv([r({ id: 'a', ...o })], clients).split('\r\n')[1].split(',').pop()
    expect(col({ edit_reason_code: 'typo' })).toBe('typo')
    expect(col({ edit_reason_detail: 'why' })).toBe('why')
    expect(col({})).toBe('')
  })
  it('neutralises formula injection in a guard name and keeps a URL with commas quoted', () => {
    const csv = buildSoundoffCsv([r({ id: 'a', employees: { full_name: '@SUM(A1)', guard_code: null }, photo_url: 'https://h/p.jpg?a=1,2' })], clients)
    expect(csv).toContain("'@SUM(A1)")
    expect(csv).toContain('"https://h/p.jpg?a=1,2"')
  })
  it('says the photo is gone instead of exporting a dead link', () => {
    const lost = buildSoundoffCsv([r({ id: 'a', photo_url: 'https://h/p.jpg', photo_lost_at: '2026-10-09T02:00:00Z' })], clients)
    expect(lost).toContain('Photo no longer available')
    expect(lost).not.toContain('https://h/p.jpg')
    const kept = buildSoundoffCsv([r({ id: 'a', photo_url: 'https://h/p.jpg', photo_lost_at: null })], clients)
    expect(kept).toContain('https://h/p.jpg')
  })
  it('sorts newest first, id as the tiebreak', () => {
    const csv = buildSoundoffCsv([
      r({ id: 'b', submitted_at: '2026-10-02T01:00:00.000Z', employees: { full_name: 'B', guard_code: null } }),
      r({ id: 'a', submitted_at: '2026-10-02T01:00:00.000Z', employees: { full_name: 'A', guard_code: null } }),
      r({ id: 'c', submitted_at: '2026-10-02T09:00:00.000Z', employees: { full_name: 'C', guard_code: null } }),
    ], clients)
    expect(csv.split('\r\n').slice(1).map((l) => /,(A|B|C),/.exec(l)![1])).toEqual(['C', 'A', 'B'])
  })
})
