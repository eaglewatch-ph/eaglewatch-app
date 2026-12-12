import { describe, it, expect } from 'vitest'
import { flattenAuditRowsToEntries, type AuditFlattenRow } from './audit-flatten'

const STATIC_AT = '2026-06-24T10:00:00.000Z'

// Minimal row builder.
function row(overrides: Partial<AuditFlattenRow> = {}): AuditFlattenRow {
  return {
    actor_id: 'user-1',
    actor_email: 'editor@eagle.com',
    created_at: STATIC_AT,
    metadata: null,
    ...overrides,
  }
}

// Simple resolver that echoes the email for testing.
function emailResolver(r: AuditFlattenRow): string {
  return r.actor_email ?? 'System'
}

describe('flattenAuditRowsToEntries', () => {
  it('returns an empty list for an empty rows array', () => {
    expect(flattenAuditRowsToEntries([], emailResolver)).toEqual([])
  })

  it('emits one entry per change when changes array is present', () => {
    const r = row({
      metadata: {
        fields: ['email', 'contact_number'],
        changes: [
          { field: 'email', before: 'old@a.com', after: 'new@a.com' },
          { field: 'contact_number', before: null, after: '09171234567' },
        ],
      },
    })
    const entries = flattenAuditRowsToEntries([r], emailResolver)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ field: 'email', before: 'old@a.com', after: 'new@a.com' })
    expect(entries[1]).toMatchObject({ field: 'contact_number', before: null, after: '09171234567' })
  })

  it('emits a sentinel entry when metadata.changes is absent (legacy row)', () => {
    const r = row({ metadata: { fields: ['email'] } })
    const entries = flattenAuditRowsToEntries([r], emailResolver)
    expect(entries).toHaveLength(1)
    expect(entries[0].field).toBe('email')
    expect(entries[0].before).toBeUndefined()
    expect(entries[0].after).toBeUndefined()
  })

  it('emits sentinel with field "—" when metadata has no fields array either', () => {
    const r = row({ metadata: null })
    const entries = flattenAuditRowsToEntries([r], emailResolver)
    expect(entries).toHaveLength(1)
    expect(entries[0].field).toBe('—')
  })

  it('emits sentinel with field "—" when changes is an empty array', () => {
    const r = row({ metadata: { changes: [], fields: [] } })
    const entries = flattenAuditRowsToEntries([r], emailResolver)
    expect(entries).toHaveLength(1)
    expect(entries[0].field).toBe('—')
  })

  it('uses the resolver result for byName', () => {
    const r = row({ metadata: { changes: [{ field: 'f', before: null, after: 'x' }] } })
    const entries = flattenAuditRowsToEntries([r], () => 'Alex Cruz')
    expect(entries[0].byName).toBe('Alex Cruz')
  })

  it('formats at as a non-empty string (not the raw ISO)', () => {
    const r = row({ metadata: { changes: [{ field: 'f', before: null, after: 'x' }] } })
    const entries = flattenAuditRowsToEntries([r], emailResolver)
    expect(typeof entries[0].at).toBe('string')
    expect(entries[0].at.length).toBeGreaterThan(0)
    expect(entries[0].at).not.toBe(STATIC_AT)
  })

  it('flattens multiple rows in order (row-desc order preserved)', () => {
    const r1 = row({
      created_at: '2026-06-24T10:00:00.000Z',
      metadata: { changes: [{ field: 'email', before: 'a', after: 'b' }] },
    })
    const r2 = row({
      created_at: '2026-06-23T08:00:00.000Z',
      metadata: { changes: [{ field: 'contact_number', before: null, after: '09' }] },
    })
    const entries = flattenAuditRowsToEntries([r1, r2], emailResolver)
    expect(entries).toHaveLength(2)
    expect(entries[0].field).toBe('email')
    expect(entries[1].field).toBe('contact_number')
  })

  it('expands multiple changes within a single row, all sharing the same at + byName', () => {
    const r = row({
      actor_email: 'batch@a.com',
      metadata: {
        changes: [
          { field: 'city', before: 'Manila', after: 'Quezon City' },
          { field: 'area', before: 'NCR', after: 'NCR' },
          { field: 'email', before: null, after: 'site@a.com' },
        ],
      },
    })
    const entries = flattenAuditRowsToEntries([r], (row) => row.actor_email ?? 'System')
    expect(entries).toHaveLength(3)
    for (const e of entries) {
      expect(e.byName).toBe('batch@a.com')
      expect(e.at).toBeTruthy()
    }
    expect(entries.map((e) => e.field)).toEqual(['city', 'area', 'email'])
  })
})
