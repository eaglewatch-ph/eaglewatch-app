import { describe, it, expect } from 'vitest'
import { classifyFields, type CheckRow, type FieldFacts } from '../select-fields'

const h = (s: string) => `h(${s})`   // readable fake hash for the table logic
const check = (id: string, original: string, suggested: string, rejected = false, categories: string[] = ['grammar']): CheckRow =>
  ({ id, field: 'what_text', source_hash: h(original), original_text: original, suggested_text: suggested, drift_flags: [], categories: categories as CheckRow['categories'], rejected })
const facts = (f: Partial<FieldFacts>): Partial<Record<'what_text', FieldFacts>> =>
  ({ what_text: { check: f.check ?? null, latest: f.latest ?? null, writerKept: f.writerKept ?? false } })

function one(current: string | null, f: Partial<Record<'what_text', FieldFacts>> = {}) {
  return classifyFields({ fields: ['what_text'], current: { what_text: current }, facts: f, hash: h })[0]
}

describe('classifyFields (spec §7.4, first match wins)', () => {
  it('row 1: blank / short ⇒ skipped', () => {
    expect(one(null).state).toBe('skipped')
    expect(one('ok').state).toBe('skipped')
  })
  it('row 2: latest history is AI with this text ⇒ clean, even if a cached check for it exists', () => {
    const r = one('Beta text', facts({ check: check('cB', 'Beta text', 'Beta text, fixed.'), latest: { new_hash: h('Beta text'), source: 'ai_edited' } }))
    expect(r).toMatchObject({ state: 'clean', reason: 'accepted' })
  })
  it('row 3: model said no change ⇒ clean', () => {
    expect(one('Fine text.', facts({ check: check('c1', 'Fine text.', 'Fine text.') }))).toMatchObject({ state: 'clean', reason: 'no_change' })
  })
  it('row 4: rejected check for this exact text ⇒ clean (sticky)', () => {
    expect(one('bad txt', facts({ check: check('c1', 'bad txt', 'Bad text.', true) }))).toMatchObject({ state: 'clean', reason: 'rejected' })
  })
  it('row 5: check with a different suggestion ⇒ pending, carrying categories and writerKept (contract-v2 #3)', () => {
    const r = one('bad txt', facts({ check: check('c1', 'bad txt', 'Bad text.', false, ['grammar', 'clarity']), writerKept: false }))
    expect(r.state).toBe('pending')
    expect(r.state === 'pending' && r.check.id).toBe('c1')
    expect(r.state === 'pending' && r.check.categories).toEqual(['grammar', 'clarity'])
    expect(r.state === 'pending' && r.writerKept).toBe(false)
  })
  it('writerKept flows from FieldFacts through to the pending FieldState', () => {
    const r = one('bad txt', facts({ check: check('c1', 'bad txt', 'Bad text.'), writerKept: true }))
    expect(r.state === 'pending' && r.writerKept).toBe(true)
  })
  it('A→B→A: approval then MANUAL restore ⇒ the old check is pending again', () => {
    const r = one('Alpha text', facts({ check: check('cA', 'Alpha text', 'Alpha text, fixed.'), latest: { new_hash: h('Alpha text'), source: 'manual' } }))
    expect(r.state).toBe('pending')
  })
  it('row 6: nothing known ⇒ needs check', () => {
    expect(one('never seen before').state).toBe('needs_check')
  })
  it('a fact whose hash does not match the current text is ignored', () => {
    expect(one('new text', facts({ check: check('c1', 'old text', 'Old text.') })).state).toBe('needs_check')
  })
})
