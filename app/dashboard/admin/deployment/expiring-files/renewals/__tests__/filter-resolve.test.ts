import { describe, expect, it } from 'vitest'
import { docSelectionParam, resolveRenewalDocFilter, resolveRenewalSaScope } from '../filter-resolve'

const VALID = ['neuro_psych', 'nbi_clearance', 'security_license', 'ntc_permit']

describe('the Renewals document filter', () => {
  // Catches: the Renewals tab ignoring the Overview's ?types= (a pick made there not applying here), or sending the grid's 'lesc' to the view, which names it security_license.
  it('reads the Overview ?types= and maps the grid key lesc to the security_license document key', () => {
    const r = resolveRenewalDocFilter({ types: 'lesc,nbi_clearance', validKeys: VALID })
    expect(r.filter).toEqual({ include: ['nbi_clearance', 'security_license'] })
    expect(docSelectionParam(r.selection)).toBe('nbi_clearance,lesc')
  })

  // Catches: ticking "Other 201 documents" next to a narrowed selection hiding the renewals of documents outside the grid.
  it('a selection with other keeps non-grid documents by excluding only the unticked grid ones', () => {
    const r = resolveRenewalDocFilter({ types: 'nbi_clearance,other', validKeys: VALID })
    expect(r.filter).toEqual({ exclude: expect.arrayContaining(['neuro_psych', 'security_license']) })
    expect((r.filter as { exclude: string[] }).exclude).not.toContain('nbi_clearance')
  })

  // Catches: the retired ?rdoc= link silently showing every document after the picker replaced it.
  it('a legacy ?rdoc=<key> still filters when ?types= is absent, and ?types= wins when both are there', () => {
    expect(resolveRenewalDocFilter({ rdoc: 'nbi_clearance', validKeys: VALID }).filter).toEqual({ include: ['nbi_clearance'] })
    expect(docSelectionParam(resolveRenewalDocFilter({ rdoc: 'security_license', validKeys: VALID }).selection)).toBe('lesc')
    // a document outside the grid has no picker form but still filters
    expect(resolveRenewalDocFilter({ rdoc: 'ntc_permit', validKeys: VALID }).filter).toEqual({ include: ['ntc_permit'] })
    expect(resolveRenewalDocFilter({ types: 'neuro_psych', rdoc: 'nbi_clearance', validKeys: VALID }).filter).toEqual({ include: ['neuro_psych'] })
  })

  // Catches: a repeated ?types=a&types=b (an array at runtime) crashing the whole Renewals render in parseDocSelection's split.
  it('a repeated ?types= reads as its first value instead of throwing', () => {
    const r = resolveRenewalDocFilter({ types: ['lesc', 'drug_test'], validKeys: VALID })
    expect(r.filter).toEqual({ include: ['security_license'] })
  })

  // Catches: a legacy ?rdoc= outside the grid narrowing the lists while nothing names the document (the picker can only read "All").
  it('a legacy key outside the grid reports itself as legacyKey; a grid key does not', () => {
    expect(resolveRenewalDocFilter({ rdoc: 'ntc_permit', validKeys: VALID }).legacyKey).toBe('ntc_permit')
    expect(resolveRenewalDocFilter({ rdoc: 'nbi_clearance', validKeys: VALID }).legacyKey).toBeUndefined()
  })

  // Catches: a mangled link (an Overview chip id left in ?rdoc=, a hand-edited ?types=) emptying both lists instead of showing everything.
  it('unknown values are no filter', () => {
    for (const input of [{ rdoc: 'lesc' }, { rdoc: 'nope' }, { types: 'nope' }, { types: 'other' }, {}]) {
      expect(resolveRenewalDocFilter({ ...input, validKeys: VALID }).filter).toBeNull()
    }
  })
})

describe('the Renewals SA group filter', () => {
  const groups = {
    '11111111-1111-4111-8111-111111111111': { key: 'sa:c1:k1', label: 'Chain A · SA One' },
    '22222222-2222-4222-8222-222222222222': { key: 'sa:c1:k1', label: 'Chain A · SA One' },
    '33333333-3333-4333-8333-333333333333': { key: 'sa:c1:k2', label: 'Chain A · SA Two' },
  }

  it('a known group resolves to its detachment ids', () => {
    const s = resolveRenewalSaScope({ rdet: null, saGroup: 'sa:c1:k1', groups })
    expect(s.detachmentIds).toEqual(['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'])
    expect(s.activeKey).toBe('sa:c1:k1')
  })

  // Catches: a stale bookmark naming a group that no longer exists emptying both lists; a failed SA read (empty groups) must also show everything.
  it('an unknown key, or a failed SA read, is no filter', () => {
    expect(resolveRenewalSaScope({ rdet: null, saGroup: 'sa:gone', groups }).detachmentIds).toBeNull()
    expect(resolveRenewalSaScope({ rdet: null, saGroup: 'sa:c1:k1', groups: {} })).toEqual({ detachmentIds: null, activeKey: null, overCap: false })
  })

  // Catches: both a detachment and an SA group narrowing at once, so the picker shows one and the lists obey the other.
  it('the detachment picker wins over the SA group', () => {
    const s = resolveRenewalSaScope({ rdet: '44444444-4444-4444-8444-444444444444', saGroup: 'sa:c1:k1', groups })
    expect(s).toEqual({ detachmentIds: null, activeKey: null, overCap: false })
  })

  // Catches: a 100+ UUID .in() URL (CLAUDE.md hard rule): an oversized group is not filtered and says so.
  it('a group over the id cap is not filtered and reports overCap', () => {
    const big = Object.fromEntries(Array.from({ length: 91 }, (_, i) => [`00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, { key: 'sa:big', label: 'Big' }]))
    expect(resolveRenewalSaScope({ rdet: null, saGroup: 'sa:big', groups: big })).toEqual({ detachmentIds: null, activeKey: 'sa:big', overCap: true })
  })
})
