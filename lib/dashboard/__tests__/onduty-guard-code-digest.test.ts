import { describe, it, expect } from 'vitest'
import {
  guardCodeFingerprint,
  decideGuardCodeDigest,
  buildGuardCodeDigestMessage,
} from '../onduty-guard-code-digest'

const g = (id: string, name: string | null = id) => ({ id, full_name: name })

describe('guardCodeFingerprint', () => {
  it('is order-independent and de-duplicated', () => {
    expect(guardCodeFingerprint([g('b'), g('a'), g('b')])).toBe('a,b')
  })
  it('is empty for an empty set', () => {
    expect(guardCodeFingerprint([])).toBe('')
  })
})

describe('decideGuardCodeDigest', () => {
  it('fires on first run when the set is non-empty (all ids are new)', () => {
    const d = decideGuardCodeDigest([g('a'), g('b')], '')
    expect(d.fire).toBe(true)
    expect(d.addedIds.sort()).toEqual(['a', 'b'])
    expect(d.count).toBe(2)
    expect(d.fingerprint).toBe('a,b')
  })

  it('does not fire when the set is unchanged', () => {
    const d = decideGuardCodeDigest([g('a'), g('b')], 'a,b')
    expect(d.fire).toBe(false)
    expect(d.addedIds).toEqual([])
  })

  it('does not fire when a guard was FIXED (set shrank, nothing new)', () => {
    const d = decideGuardCodeDigest([g('a')], 'a,b')
    expect(d.fire).toBe(false)
    expect(d.addedIds).toEqual([])
    expect(d.fingerprint).toBe('a')
  })

  it('fires only for the newly-appeared guard when the set grows', () => {
    const d = decideGuardCodeDigest([g('a'), g('c')], 'a,b')
    expect(d.fire).toBe(true)
    expect(d.addedIds).toEqual(['c'])
    expect(d.fingerprint).toBe('a,c')
  })

  it('never fires on an empty current set', () => {
    expect(decideGuardCodeDigest([], 'a,b').fire).toBe(false)
    expect(decideGuardCodeDigest([], '').fire).toBe(false)
  })
})

describe('buildGuardCodeDigestMessage', () => {
  it('names only the newly-appeared guards and reports the new count', () => {
    const guards = [g('a', 'Ana'), g('b', 'Ben'), g('c', 'Cy')]
    const msg = buildGuardCodeDigestMessage(guards, ['b', 'c'])
    expect(msg.title).toBe('On-duty guards without a guard code: 2 new')
    expect(msg.body).toContain('Ben')
    expect(msg.body).toContain('Cy')
    expect(msg.body).not.toContain('Ana')
    expect(msg.body).toContain('3 total')
  })

  it('caps the named list at 5 and shows a +N more suffix', () => {
    const added = ['1', '2', '3', '4', '5', '6', '7']
    const guards = added.map((id) => g(id, `G${id}`))
    const msg = buildGuardCodeDigestMessage(guards, added)
    expect(msg.body).toContain('+2 more')
  })
})
