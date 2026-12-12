import { describe, it, expect } from 'vitest'
import {
  strongSetFingerprint,
  decideRematchDigest,
  buildRematchDigestMessage,
  type StrongRowLite,
} from '@/lib/slot-linking/rematch-digest-pure'

const row = (over: Partial<StrongRowLite>): StrongRowLite => ({
  rowId: 'd1:5', typedLabel: '9000003182', storeName: 'McDo Sindalan',
  candidateName: 'Pulera, Voseya M.', ...over,
})

describe('strongSetFingerprint', () => {
  it('is order-independent and deduped', () => {
    expect(strongSetFingerprint([row({ rowId: 'b' }), row({ rowId: 'a' }), row({ rowId: 'b' })])).toBe('a,b')
  })
})

describe('decideRematchDigest', () => {
  it('first run treats every strong row as new', () => {
    const d = decideRematchDigest([row({ rowId: 'a' }), row({ rowId: 'b' })], '')
    expect(d.fire).toBe(true)
    expect(d.addedRowIds.sort()).toEqual(['a', 'b'])
  })

  it('steady state stays silent', () => {
    const d = decideRematchDigest([row({ rowId: 'a' })], 'a')
    expect(d.fire).toBe(false)
    expect(d.fingerprint).toBe('a')
  })

  it('a row LEAVING the set (linked/cleared) never re-nudges, and the cursor shrinks', () => {
    const d = decideRematchDigest([], 'a,b')
    expect(d.fire).toBe(false)
    expect(d.fingerprint).toBe('')
  })

  it('a newly-strong row fires and names only the new one', () => {
    const d = decideRematchDigest([row({ rowId: 'a' }), row({ rowId: 'c' })], 'a,b')
    expect(d.fire).toBe(true)
    expect(d.addedRowIds).toEqual(['c'])
    expect(d.count).toBe(2)
  })
})

describe('buildRematchDigestMessage', () => {
  it('names the newly-strong rows with their candidate', () => {
    const { title, body } = buildRematchDigestMessage([row({})], ['d1:5'])
    expect(title).toContain('1 new confirmed match')
    expect(body).toContain('9000003182 @ McDo Sindalan → Pulera, Voseya M.')
  })

  it('caps the list at 5 and counts the rest', () => {
    const rows = Array.from({ length: 7 }, (_, i) => row({ rowId: `r${i}`, typedLabel: `t${i}` }))
    const { body } = buildRematchDigestMessage(rows, rows.map((r) => r.rowId))
    expect(body).toContain('+2 more')
  })
})
