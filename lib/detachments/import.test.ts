import { describe, it, expect } from 'vitest'
import { parseDetachmentImport } from './import'

const dets = [
  { id: 'd1', name: 'McDo Ayala', client_id: 'c1' },
  { id: 'd2', name: 'McDo Makati', client_id: 'c1' },
  { id: 'd3', name: 'Dup Name', client_id: 'c2' },
  { id: 'd4', name: 'Dup Name', client_id: 'c2' },
]

describe('parseDetachmentImport', () => {
  it('matches by detachment_id and builds a patch from tracked columns', () => {
    const csv = 'detachment_id,contact_number\nd1,0917 123 4567'
    const r = parseDetachmentImport(csv, dets as any)
    expect(r.matched).toEqual([{ id: 'd1', name: 'McDo Ayala', patch: { contact_number: '0917 123 4567' } }])
    expect(r.unmatched).toEqual([]); expect(r.ambiguous).toEqual([]); expect(r.invalid).toEqual([])
  })
  it('matches by exact case-insensitive name when no id column', () => {
    const csv = 'name,primary_contact\n mcdo makati ,Juan'
    const r = parseDetachmentImport(csv, dets as any)
    expect(r.matched[0].id).toBe('d2')
  })
  it('flags ambiguous duplicate names', () => {
    const csv = 'name,primary_contact\nDup Name,Juan'
    const r = parseDetachmentImport(csv, dets as any)
    expect(r.ambiguous.map((x) => x.key)).toEqual(['Dup Name'])
  })
  it('flags unmatched rows', () => {
    const csv = 'name,email\nGhost Site,a@x.com'
    const r = parseDetachmentImport(csv, dets as any)
    expect(r.unmatched.map((x) => x.key)).toEqual(['Ghost Site'])
  })
  it('flags validation errors (bad email) without throwing', () => {
    const csv = 'detachment_id,email\nd1,notanemail'
    const r = parseDetachmentImport(csv, dets as any)
    expect(r.invalid[0].id).toBe('d1')
    expect(r.invalid[0].error).toMatch(/valid/i)
  })
  it('M11: a blank end_date cell means "no change": the row\'s other fields still apply', () => {
    const csv = 'detachment_id,contact_number,end_date\nd1,0917 123 4567,'
    const r = parseDetachmentImport(csv, dets as any)
    expect(r.invalid).toEqual([])
    expect(r.matched).toEqual([{ id: 'd1', name: 'McDo Ayala', patch: { contact_number: '0917 123 4567' } }])
    expect('end_date' in r.matched[0].patch).toBe(false)
  })
  it('M11: a filled end_date still flows through; a row with ONLY a blank end_date has nothing to update', () => {
    const ok = parseDetachmentImport('detachment_id,end_date\nd1,2026-09-01', dets as any)
    expect(ok.matched[0].patch).toEqual({ end_date: '2026-09-01' })
    const blankOnly = parseDetachmentImport('detachment_id,end_date\nd1,  ', dets as any)
    expect(blankOnly.matched).toEqual([])
    expect(blankOnly.invalid[0]).toMatchObject({ id: 'd1', error: 'Nothing to update' })
  })
})
