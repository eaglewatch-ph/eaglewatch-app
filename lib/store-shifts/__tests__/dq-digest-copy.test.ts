import { describe, expect, it } from 'vitest'
import {
  compareDigestStores, digestStoresFromPayload, dqDigestCopy, dqDigestEmail, sortDigestStores, type DigestStore,
} from '../dq-digest-copy'
import { buildSaNote } from '../dq-fix-suggest'

const S = (store: string, shift: 'day' | 'night' = 'day'): DigestStore => ({ store, shift })

describe('digestStoresFromPayload', () => {
  it('reads a digest payload; ignores a single-store payload and malformed input', () => {
    expect(digestStoresFromPayload({ digest: true, stores: [{ detachment_id: 'd1', shift: 'day', store: 'Alpha' }] })).toEqual([S('Alpha')])
    expect(digestStoresFromPayload({ detachment_id: 'd1', shift: 'day', store: 'Alpha', note: 'n' })).toBeNull()
    expect(digestStoresFromPayload({ digest: true })).toBeNull()
    expect(digestStoresFromPayload({ digest: true, stores: [] })).toBeNull()
    expect(digestStoresFromPayload({ digest: 'true', stores: [{ shift: 'day', store: 'A' }] })).toBeNull()
    expect(digestStoresFromPayload(null)).toBeNull()
  })
  it('drops entries with an unreadable shift and names a nameless store', () => {
    expect(digestStoresFromPayload({ digest: true, stores: [null, 5, { shift: 'noon', store: 'X' }, { shift: 'night', store: '  ' }, { shift: 'day', store: ' Beta ' }] }))
      .toEqual([S('a store', 'night'), S('Beta')])
  })
})

describe('sortDigestStores', () => {
  it('orders by store name (case-insensitive), day before night, without mutating the input', () => {
    const input = [S('beta', 'night'), S('Alpha', 'night'), S('beta'), S('Alpha')]
    expect(sortDigestStores(input)).toEqual([S('Alpha'), S('Alpha', 'night'), S('beta'), S('beta', 'night')])
    expect(input[0]).toEqual(S('beta', 'night'))
    expect(compareDigestStores(S('A'), S('A'))).toBe(0)
  })
})

describe('dqDigestCopy', () => {
  it('lists EVERY store with its shift: more than 3 stores, never "and N more"', () => {
    const stores = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta'].map((n) => S(n))
    const c = dqDigestCopy(stores)
    expect(c.title).toBe('Please confirm 7 store posts')
    for (const n of ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta']) expect(c.body).toContain(`• ${n} (day shift)`)
    expect(c.body.split('\n').filter((l) => l.startsWith('• '))).toHaveLength(7)
    expect(c.body).not.toMatch(/more/i)
    expect(c.body).toContain('is the post still active, and what are its hours?')
  })
  it('both shifts at one store are two lines', () => {
    const c = dqDigestCopy([S('Alpha'), S('Alpha', 'night')])
    expect(c.title).toBe('Please confirm 2 store posts')
    expect(c.body).toContain('• Alpha (day shift)\n• Alpha (night shift)')
  })
  it('a digest of one store reads exactly like the single-store card', () => {
    const c = dqDigestCopy([S('McDo X', 'night')])
    expect(c).toEqual({ title: 'Please confirm a store post · McDo X', body: buildSaNote('McDo X', 'night') })
  })
})

describe('dqDigestEmail', () => {
  it('subject = title; body is a list of every store with its shift; no link', () => {
    const m = dqDigestEmail('Juan', [S('Alpha'), S('Alpha', 'night'), S('Beta'), S('Gamma'), S('Delta')])
    expect(m.subject).toBe('[Eagle Watch] Please confirm 5 store posts')
    expect(m.html).toContain('Hi Juan,')
    expect(m.html).toContain('<li>Alpha (day shift)</li><li>Alpha (night shift)</li><li>Beta (day shift)</li><li>Gamma (day shift)</li><li>Delta (day shift)</li>')
    expect(m.html).not.toContain('href=')
  })
  it('escapes the SA name and every store name, keeps the subject plain', () => {
    const m = dqDigestEmail('<b>Ana</b> & Co', [S('McDo "A&W" <i>'), S('Plain')])
    expect(m.html).not.toContain('<b>')
    expect(m.html).not.toContain('<i>')
    expect(m.html).toContain('Hi &lt;b&gt;Ana&lt;/b&gt; &amp; Co,')
    expect(m.html).toContain('McDo &quot;A&amp;W&quot; &lt;i&gt;')
  })
  it('one store: the single-store wording', () => {
    const m = dqDigestEmail('Juan', [S('McDo X')])
    expect(m.subject).toBe('[Eagle Watch] Please confirm a store post · McDo X')
    expect(m.html).toContain(buildSaNote('McDo X', 'day'))
  })
})
