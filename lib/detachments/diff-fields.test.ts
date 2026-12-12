import { describe, it, expect } from 'vitest'
import { diffFields } from './diff-fields'

describe('diffFields', () => {
  // ── unchanged ─────────────────────────────────────────────────────────────

  it('returns nothing when all values are identical', () => {
    const snap = { email: 'a@b.com', contact_number: '09171234567' }
    expect(diffFields(snap, snap, ['email', 'contact_number'])).toEqual([])
  })

  it('returns nothing when string values are identical copies', () => {
    expect(diffFields(
      { email: 'a@b.com' },
      { email: 'a@b.com' },
      ['email'],
    )).toEqual([])
  })

  it('returns nothing when both values are null', () => {
    expect(diffFields(
      { start_date: null },
      { start_date: null },
      ['start_date'],
    )).toEqual([])
  })

  // ── changed scalars ────────────────────────────────────────────────────────

  it('detects a changed string field', () => {
    expect(diffFields(
      { email: 'old@b.com' },
      { email: 'new@b.com' },
      ['email'],
    )).toEqual([{ field: 'email', before: 'old@b.com', after: 'new@b.com' }])
  })

  it('detects null → value (newly set)', () => {
    expect(diffFields(
      { start_date: null },
      { start_date: '2024-01-01' },
      ['start_date'],
    )).toEqual([{ field: 'start_date', before: null, after: '2024-01-01' }])
  })

  it('detects value → null (cleared)', () => {
    expect(diffFields(
      { primary_contact: 'Juan dela Cruz' },
      { primary_contact: null },
      ['primary_contact'],
    )).toEqual([{ field: 'primary_contact', before: 'Juan dela Cruz', after: null }])
  })

  it('treats null and empty string as different', () => {
    expect(diffFields(
      { contact_number: null },
      { contact_number: '' },
      ['contact_number'],
    )).toHaveLength(1)
  })

  // ── missing keys normalised to null ───────────────────────────────────────

  it('treats a key absent from `before` as null — no change when `after` is also null', () => {
    // key not present in before; after has null → both null → no change
    const before: Record<string, unknown> = {}
    const after: Record<string, unknown> = { start_date: null }
    expect(diffFields(before, after, ['start_date'])).toEqual([])
  })

  it('treats a key absent from `after` as null — no change when `before` is also null', () => {
    expect(diffFields({ start_date: null }, {}, ['start_date'])).toEqual([])
  })

  it('reports null → value when the key was absent before but set after', () => {
    expect(diffFields({}, { email: 'x@y.com' }, ['email'])).toEqual([
      { field: 'email', before: null, after: 'x@y.com' },
    ])
  })

  // ── array equality ─────────────────────────────────────────────────────────

  it('considers two arrays equal when elements match in order', () => {
    const arr = ['a@b.com', 'c@d.com']
    expect(diffFields(
      { client_email_recipients: arr },
      { client_email_recipients: ['a@b.com', 'c@d.com'] },
      ['client_email_recipients'],
    )).toEqual([])
  })

  it('detects an added element', () => {
    const result = diffFields(
      { client_email_recipients: ['a@b.com'] },
      { client_email_recipients: ['a@b.com', 'new@b.com'] },
      ['client_email_recipients'],
    )
    expect(result).toHaveLength(1)
    expect(result[0].field).toBe('client_email_recipients')
    expect(result[0].before).toEqual(['a@b.com'])
    expect(result[0].after).toEqual(['a@b.com', 'new@b.com'])
  })

  it('detects a removed element', () => {
    expect(diffFields(
      { client_email_recipients: ['a@b.com', 'b@c.com'] },
      { client_email_recipients: ['a@b.com'] },
      ['client_email_recipients'],
    )).toHaveLength(1)
  })

  it('detects order change in array as a difference', () => {
    expect(diffFields(
      { client_email_recipients: ['a@b.com', 'c@d.com'] },
      { client_email_recipients: ['c@d.com', 'a@b.com'] },
      ['client_email_recipients'],
    )).toHaveLength(1)
  })

  it('treats two empty arrays as equal', () => {
    expect(diffFields(
      { tags: [] as string[] },
      { tags: [] as string[] },
      ['tags'],
    )).toEqual([])
  })

  it('treats null and an empty array as different', () => {
    expect(diffFields(
      { client_email_recipients: null },
      { client_email_recipients: [] as string[] },
      ['client_email_recipients'],
    )).toHaveLength(1)
  })

  // ── key scoping ────────────────────────────────────────────────────────────

  it('only diffs the keys listed, ignoring others that changed', () => {
    const before = { a: 'x', b: 'y', c: 'z' }
    const after  = { a: 'changed', b: 'y', c: 'also_changed' }
    // only 'a' and 'b' in keys — 'c' is ignored
    const result = diffFields(before, after, ['a', 'b'])
    expect(result).toEqual([{ field: 'a', before: 'x', after: 'changed' }])
  })

  it('returns multiple entries when several fields changed', () => {
    const result = diffFields(
      { email: 'old@b.com', contact_number: '09170000000', primary_contact: null },
      { email: 'new@b.com', contact_number: '09171234567', primary_contact: 'Juan' },
      ['email', 'contact_number', 'primary_contact'],
    )
    expect(result).toHaveLength(3)
    expect(result.map((c) => c.field)).toEqual(['email', 'contact_number', 'primary_contact'])
  })
})
