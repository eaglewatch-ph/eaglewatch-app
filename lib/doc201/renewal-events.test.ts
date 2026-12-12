import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isHandRenewal } from './measured-flow'
import { DOC201_RENEWAL_FIELD, DOC201_RENEWAL_READ_KINDS, renewalSourceOf } from './renewal-events'

describe('renewalSourceOf', () => {
  it('labels a manual_edit as hand, even if a submission id is somehow present', () => {
    expect(renewalSourceOf({ kind: 'manual_edit', submission_id: null })).toBe('hand')
    expect(renewalSourceOf({ kind: 'manual_edit', submission_id: 's-1' })).toBe('hand')
  })
  it('labels a submission-backed renewed event as renewal', () => {
    expect(renewalSourceOf({ kind: 'renewed', submission_id: 's-1' })).toBe('renewal')
  })
  it('labels a renewed event without a submission as import', () => {
    expect(renewalSourceOf({ kind: 'renewed', submission_id: null })).toBe('import')
    expect(renewalSourceOf({ kind: 'renewed' })).toBe('import')
  })
})

describe('renewal read constants agree with the plan and the TS rule', () => {
  it('pins the kinds and the computed-field name the migration creates', () => {
    expect([...DOC201_RENEWAL_READ_KINDS]).toEqual(['renewed', 'manual_edit'])
    expect(DOC201_RENEWAL_FIELD).toBe('doc201_is_renewal')
  })
  it('isHandRenewal is old < day <= new (text-pinned, same predicate as the SQL arm)', () => {
    const src = readFileSync(join(process.cwd(), 'lib/doc201/measured-flow.ts'), 'utf8')
    expect(src).toContain('return oldExpiry < day && newExpiry >= day')
    expect(isHandRenewal('2026-11-09', '2026-11-10', '2026-11-10')).toBe(true) // new = D counts
    expect(isHandRenewal('2026-11-10', '2026-11-20', '2026-11-10')).toBe(false) // old = D: not yet expired
  })
})
