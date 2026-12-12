import { describe, it, expect } from 'vitest'
import { coalesce, dedupeByKey } from '../normalize'
import type { NormalizedStoreRow } from '../types'

const mk = (over: Partial<NormalizedStoreRow>): NormalizedStoreRow => ({
  store_code: '1', store_name: 'X', region: null, pc: null,
  om_name: null, om_phone: null, om_email: null,
  oc_name: null, oc_phone: null, oc_email: null,
  rgm_name: null, rgm_contact: null, rgm_email: null, ...over,
})

describe('coalesce', () => {
  it('trims and converts blank to null', () => {
    expect(coalesce('  hi ')).toBe('hi')
    expect(coalesce('   ')).toBeNull()
    expect(coalesce(null)).toBeNull()
    expect(coalesce(undefined)).toBeNull()
  })
})

describe('dedupeByKey', () => {
  it('treats whitespace-only name differences as duplicates', () => {
    const { rows: out, warnings } = dedupeByKey(
      [mk({ store_code: '914', store_name: 'Kvethox  Plaza' }), mk({ store_code: '914', store_name: 'Kvethox Plaza' })],
      'flat',
    )
    expect(out).toHaveLength(1)
    expect(warnings).toHaveLength(1)
  })

  it('keeps first of a (code, lower(name)) duplicate and warns', () => {
    const rows = [
      mk({ store_code: '278', store_name: 'Store 171', rgm_name: 'A' }),
      mk({ store_code: '278', store_name: 'store 171', rgm_name: 'B' }),
      mk({ store_code: '100', store_name: 'Other' }),
    ]
    const { rows: out, warnings } = dedupeByKey(rows, 'flat')
    expect(out).toHaveLength(2)
    expect(out[0].rgm_name).toBe('A')                 // first wins
    expect(warnings).toHaveLength(1)
    expect(warnings[0].raw).toContain('278')
  })
  it('does NOT merge different names sharing a code (collision)', () => {
    const rows = [
      mk({ store_code: '928', store_name: 'Store 387' }),
      mk({ store_code: '928', store_name: 'Store 367' }),
    ]
    const { rows: out, warnings } = dedupeByKey(rows, 'flat')
    expect(out).toHaveLength(2)
    expect(warnings).toHaveLength(0)
  })
})

describe('dedupeByKey with leading zeros', () => {
  it('treats "038" and "38" of the same store as a duplicate', () => {
    const { rows, warnings } = dedupeByKey([mk({ store_code: '038', store_name: 'Lacson' }), mk({ store_code: '38', store_name: 'lacson' })], 'flat')
    expect(rows).toHaveLength(1)
    expect(rows[0].store_code).toBe('038')   // first wins, code kept as written
    expect(warnings).toHaveLength(1)
  })
})
