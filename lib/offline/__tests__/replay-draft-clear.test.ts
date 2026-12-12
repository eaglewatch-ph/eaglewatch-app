import { describe, expect, it } from 'vitest'
import { draftClearTargets } from '../replay-draft-clear'

const DET_A = '11111111-1111-4111-8111-111111111111'
const key = (...parts: string[]) => `ew:draft:v1:${parts.join(':')}`

describe('draftClearTargets (what a successful replay clears)', () => {
  it('a replayed NEW Beyond 12 report clears only its own detachment\'s draft (R1-B2)', () => {
    const t = draftClearTargets({ formId: 'beyond-12-supervisor', userId: 'u1', payload: [['detachment_id', DET_A], ['stage', 'initial']] })
    expect(t).toEqual({ exact: [key('beyond-12-supervisor', 'u1', `det:${DET_A}`)], prefixes: [`${key('beyond-12-supervisor', 'u1', `det:${DET_A}`)}:`] })
    // never the bare per-user family, which would also wipe every other detachment's draft
    expect(t.prefixes).not.toContain(`${key('beyond-12-supervisor', 'u1')}:`)
  })

  it('a replayed EDIT clears nothing: it has no draft, and must not wipe new-report drafts (R1-B2)', () => {
    expect(draftClearTargets({ formId: 'beyond-12-supervisor', userId: 'u1', payload: [['id', 'r1'], ['detachment_id', DET_A]] }))
      .toEqual({ exact: [], prefixes: [] })
  })

  it('a Beyond 12 item that does not name its detachment clears nothing', () => {
    expect(draftClearTargets({ formId: 'beyond-12-supervisor', userId: 'u1', payload: [['stage', 'initial']] })).toEqual({ exact: [], prefixes: [] })
    expect(draftClearTargets({ formId: 'beyond-12-supervisor', userId: 'u1', payload: { not: 'formdata' } })).toEqual({ exact: [], prefixes: [] })
  })

  it('every other form keeps clearing its whole draft family (exact key + subkeys)', () => {
    expect(draftClearTargets({ formId: 'dar', userId: 'u1', payload: [['detachment_id', DET_A]] }))
      .toEqual({ exact: [key('dar', 'u1')], prefixes: [`${key('dar', 'u1')}:`] })
  })
})
