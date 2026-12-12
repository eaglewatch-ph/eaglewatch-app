import { describe, it, expect } from 'vitest'
import { findParentPairs, type ParentCandidate } from './parent-matcher'

const T = '2026-10-12'
const row = (id: string, name: string, over: Partial<ParentCandidate> = {}): ParentCandidate => ({ id, name, client_id: 'acc', area: 'NCR', status: 'operational', end_date: null, parent_detachment_id: null, is_main_office: false, ...over })

describe('findParentPairs', () => {
  it('pairs a base detachment with its ADHOC twin (same company + area), base = main', () => {
    expect(findParentPairs([row('a', 'Accenture Cyber Park'), row('b', 'Accenture Cyber Park ADHOC')], T))
      .toEqual([{ mainId: 'a', subId: 'b', mainName: 'Accenture Cyber Park', subName: 'Accenture Cyber Park ADHOC', qualifier: 'adhoc' }])
  })
  it('normalises numerals: "Cybergate Two" ↔ "Cybergate 2 ADHOC"', () => {
    expect(findParentPairs([row('a', 'Accenture Cybergate Two'), row('b', 'Accenture Cybergate 2 ADHOC')], T).map((p) => [p.mainId, p.subId])).toEqual([['a', 'b']])
  })
  it('different company or area → no pair', () => {
    expect(findParentPairs([row('a', 'Gateway'), row('b', 'Gateway ADHOC', { client_id: 'x' })], T)).toEqual([])
    expect(findParentPairs([row('a', 'Gateway'), row('b', 'Gateway ADHOC', { area: 'Luzon' })], T)).toEqual([])
  })
  it('no base twin, already linked, main office, terminated, or base itself a sub → no pair', () => {
    expect(findParentPairs([row('b', 'Lone ADHOC')], T)).toEqual([])
    expect(findParentPairs([row('a', 'P'), row('b', 'P ADHOC', { parent_detachment_id: 'a' })], T)).toEqual([])
    expect(findParentPairs([row('a', 'Q', { is_main_office: true }), row('b', 'Q ADHOC')], T)).toEqual([])
    expect(findParentPairs([row('a', 'R', { status: 'terminated', end_date: '2026-10-01' }), row('b', 'R ADHOC')], T)).toEqual([])
    expect(findParentPairs([row('z', 'Root'), row('a', 'S', { parent_detachment_id: 'z' }), row('b', 'S ADHOC')], T)).toEqual([])
  })
  it('two qualifiers on one base ("X ADHOC", "X Augmentation") → two pairs', () => {
    const pairs = findParentPairs([row('a', 'X'), row('b', 'X ADHOC'), row('c', 'X Augmentation')], T)
    expect(pairs.map((p) => [p.mainId, p.subId, p.qualifier]).sort()).toEqual([['a', 'b', 'adhoc'], ['a', 'c', 'augmentation']])
  })

  // Edges beyond the brief's verbatim cases.
  it('a main office or terminated candidate SUB is skipped; a sub whose end_date has passed is not live', () => {
    expect(findParentPairs([row('a', 'M'), row('b', 'M ADHOC', { is_main_office: true })], T)).toEqual([])
    expect(findParentPairs([row('a', 'M'), row('b', 'M ADHOC', { status: 'terminated', end_date: '2026-10-01' })], T)).toEqual([])
    expect(findParentPairs([row('a', 'M'), row('b', 'M ADHOC', { end_date: '2026-10-11' })], T)).toEqual([])
    // end_date today or later is still live
    expect(findParentPairs([row('a', 'M'), row('b', 'M ADHOC', { end_date: T })], T).map((p) => p.subId)).toEqual(['b'])
  })
  it('a single_post base is live too', () => {
    expect(findParentPairs([row('a', 'Solo', { status: 'single_post' }), row('b', 'Solo ADHOC')], T).map((p) => p.mainId)).toEqual(['a'])
  })
  it('a main that already has other subs still matches', () => {
    const pairs = findParentPairs([row('a', 'X'), row('b', 'X ADHOC', { parent_detachment_id: 'a' }), row('c', 'X Augmentation')], T)
    expect(pairs.map((p) => [p.mainId, p.subId])).toEqual([['a', 'c']])
  })
  it('a row with two scope qualifiers is not a candidate sub; a base carrying a qualifier is not a main', () => {
    expect(findParentPairs([row('a', 'X'), row('b', 'X ADHOC Augmentation')], T)).toEqual([])
    expect(findParentPairs([row('a', 'X Annex'), row('b', 'X Annex ADHOC')], T)).toEqual([])
  })
  it('the qualifier may sit anywhere in the name; matching ignores case and punctuation', () => {
    expect(findParentPairs([row('a', 'Accenture Cyber Park'), row('b', 'ADHOC - Accenture Cyber Park')], T).map((p) => p.subId)).toEqual(['b'])
  })
  it('null company never pairs; two null areas do (the trigger treats them as equal)', () => {
    expect(findParentPairs([row('a', 'N', { client_id: null }), row('b', 'N ADHOC', { client_id: null })], T)).toEqual([])
    expect(findParentPairs([row('a', 'N', { area: null }), row('b', 'N ADHOC', { area: null })], T).map((p) => p.subId)).toEqual(['b'])
  })
  it('two live bases with the same name are both offered (the admin picks)', () => {
    expect(findParentPairs([row('a1', 'Dup'), row('a2', 'Dup'), row('b', 'Dup ADHOC')], T).map((p) => [p.mainId, p.subId])).toEqual([['a1', 'b'], ['a2', 'b']])
  })
  it('output is sorted by main name, then sub name, then ids', () => {
    const pairs = findParentPairs([row('3', 'Zed ADHOC'), row('4', 'Zed'), row('1', 'Alpha'), row('2', 'Alpha ADHOC')], T)
    expect(pairs.map((p) => p.mainName)).toEqual(['Alpha', 'Zed'])
  })

  // The real Accenture / Gateway names (prod 2026-10): a prefix is not equality.
  it('"Accenture Cyber Park" does NOT pair with "Accenture Cyber Park Three ADHOC" (prefix is not equality)', () => {
    expect(findParentPairs([row('a', 'Accenture Cyber Park'), row('b', 'Accenture Cyber Park Three ADHOC')], T)).toEqual([])
  })
  it('"Accenture Cyber Park Three" pairs with "Accenture Cyber Park Three ADHOC"', () => {
    expect(findParentPairs([row('a', 'Accenture Cyber Park Three'), row('b', 'Accenture Cyber Park Three ADHOC')], T))
      .toEqual([{ mainId: 'a', subId: 'b', mainName: 'Accenture Cyber Park Three', subName: 'Accenture Cyber Park Three ADHOC', qualifier: 'adhoc' }])
  })
  it('with all four names present, each ADHOC pairs only with its own base', () => {
    const pairs = findParentPairs([
      row('a', 'Accenture Cyber Park'), row('b', 'Accenture Cyber Park ADHOC'),
      row('c', 'Accenture Cyber Park Three'), row('d', 'Accenture Cyber Park Three ADHOC'),
    ], T)
    expect(pairs.map((p) => [p.mainId, p.subId])).toEqual([['a', 'b'], ['c', 'd']])
  })
  it('"Gateway" pairs with "Gateway ADHOC"', () => {
    expect(findParentPairs([row('a', 'Gateway'), row('b', 'Gateway ADHOC')], T).map((p) => [p.mainName, p.subName]))
      .toEqual([['Gateway', 'Gateway ADHOC']])
  })
})
