import { describe, it, expect } from 'vitest'
import { newSeriousFindings, buildSeriousAlertMessage } from './serious-alert'
import type { DerivedFinding } from './findings'

const f = (over: Partial<DerivedFinding>): DerivedFinding => ({
  submissionId: 'sub', kind: 'equipment', severity: 'serious', title: 'Firearm incomplete',
  details: {}, dedupeKey: 'flag:sub:q1', ...over,
})

describe('newSeriousFindings', () => {
  it('returns serious findings whose dedupe_key is not already present', () => {
    const derived = [f({ dedupeKey: 'flag:sub:q1' }), f({ dedupeKey: 'flag:sub:q2', severity: 'warning' }), f({ dedupeKey: 'flag:sub:q3' })]
    const existing = new Set(['flag:sub:q1'])
    const out = newSeriousFindings(derived, existing)
    expect(out.map((x) => x.dedupeKey)).toEqual(['flag:sub:q3']) // q1 already exists, q2 is a warning
  })
})

describe('buildSeriousAlertMessage', () => {
  it('names the detachment + count + first finding title', () => {
    const { title, body } = buildSeriousAlertMessage('Ayala North Exchange', 'Tower 1',
      [f({ title: 'Firearm incomplete' }), f({ title: 'Radio missing' })])
    expect(title).toContain('Ayala North Exchange')
    expect(body).toContain('Firearm incomplete')
    expect(body).toContain('2 serious')
  })
})
