import { describe, expect, it } from 'vitest'
import { compiledListTitle, detachmentCountTitle } from '../compiled-list-title'
import type { SaGroupMap } from '../sa-grouping'

const G1 = { key: 'sa:c1:e1', label: 'McDonalds · Marlon, Leonor' }
const G2 = { key: 'sa:c1:e2', label: 'McDonalds · Lim, Dee' }
const groups: SaGroupMap = { a: G1, b: G1, c: G2 }
const names = new Map([['a', 'Store A'], ['b', 'Store B'], ['c', 'Store C'], ['f1', 'Flat One'], ['f2', 'Flat Two']])

describe('compiledListTitle', () => {
  it('(a) every chosen store in the same SA group -> that group\'s label, one store or many', () => {
    expect(compiledListTitle(['a', 'b'], groups, names)).toBe('McDonalds · Marlon, Leonor')
    expect(compiledListTitle(['a'], groups, names)).toBe('McDonalds · Marlon, Leonor')
  })
  it('(a) is by group KEY, not label: two SA groups that print the same label stay separate', () => {
    const twins: SaGroupMap = { a: { key: 'k1', label: 'Same' }, b: { key: 'k2', label: 'Same' } }
    expect(compiledListTitle(['a', 'b'], twins, names)).toBe('2 detachments')
  })
  it('(b) exactly one store that is not in a group -> its name', () => {
    expect(compiledListTitle(['f1'], groups, names)).toBe('Flat One')
    expect(compiledListTitle(['f1'], null, names)).toBe('Flat One')
  })
  it('(c) stores in two different groups -> "N detachments"', () => {
    expect(compiledListTitle(['a', 'c'], groups, names)).toBe('2 detachments')
  })
  it('(c) one grouped + one flat store -> "N detachments"', () => {
    expect(compiledListTitle(['a', 'f1'], groups, names)).toBe('2 detachments')
    expect(compiledListTitle(['f1', 'a'], groups, names)).toBe('2 detachments')
  })
  it('(c) several flat stores, or a group store missing from the map, -> "N detachments"', () => {
    expect(compiledListTitle(['f1', 'f2'], groups, names)).toBe('2 detachments')
    expect(compiledListTitle(['a', 'b', 'missing'], groups, names)).toBe('3 detachments')
    expect(compiledListTitle(['missing', 'a'], groups, names)).toBe('2 detachments')
  })
  it('(c) a single flat store whose name is unknown, an empty map and an empty list degrade to the count', () => {
    expect(compiledListTitle(['zzz'], groups, names)).toBe('1 detachment')
    expect(compiledListTitle(['zzz'], undefined, undefined)).toBe('1 detachment')
    expect(compiledListTitle([], groups, names)).toBe('0 detachments')
  })
  it('cleans the derived text (control characters, whitespace, 80-char cap)', () => {
    expect(compiledListTitle(['f1'], {}, new Map([['f1', '  Odd\u0000  Name\n']]))).toBe('Odd Name')
    expect(compiledListTitle(['f1'], {}, new Map([['f1', 'x'.repeat(200)]]))).toHaveLength(80)
  })
  it('detachmentCountTitle is singular for one', () => {
    expect(detachmentCountTitle(1)).toBe('1 detachment')
    expect(detachmentCountTitle(7)).toBe('7 detachments')
  })
})
