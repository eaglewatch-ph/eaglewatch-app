import { describe, it, expect } from 'vitest'
import {
  ACCOUNTABLE_POSITIONS,
  accountablePartyByDetachment,
  type AssignmentRow,
} from '@/lib/detachment/accountable'
import { ON_SITE_COMMAND_POSITIONS } from '@/lib/allowance/types'

const row = (detachment_id: string, position: string, full_name: string | null): AssignmentRow => ({
  detachment_id,
  position,
  employees: { full_name },
})

describe('ACCOUNTABLE_POSITIONS', () => {
  it('is the on-site command list plus the Security Assistant fallback', () => {
    expect(ACCOUNTABLE_POSITIONS).toEqual([...ON_SITE_COMMAND_POSITIONS, 'Security Assistant'])
  })

  it('still excludes support roles — a fixed post is never accountable', () => {
    expect(ACCOUNTABLE_POSITIONS).not.toContain('Safety Marshal')
    expect(ACCOUNTABLE_POSITIONS).not.toContain('CCTV')
  })

  it('does NOT widen ON_SITE_COMMAND_POSITIONS itself', () => {
    // The guard-facing "who to report to" list must never name a roving SA.
    // If this fails, someone folded the SA into the shared command list
    // instead of using ACCOUNTABLE_POSITIONS — see lib/detachment/accountable.ts.
    expect(ON_SITE_COMMAND_POSITIONS).not.toContain('Security Assistant')
  })
})

describe('accountablePartyByDetachment', () => {
  it('picks the highest-ranking command position', () => {
    const out = accountablePartyByDetachment([
      row('d1', 'Supervisor', 'Super, Sam'),
      row('d1', 'Detachment Commander', 'Commander, Cora'),
      row('d1', 'Supervisor Reliever', 'Reliever, Rey'),
    ])
    expect(out.get('d1')).toEqual({ name: 'Commander, Cora', position: 'Detachment Commander' })
  })

  it('prefers ANY command position over the assigned SA', () => {
    const out = accountablePartyByDetachment([
      row('d1', 'Security Assistant', 'Assist, Anna'),
      row('d1', 'Supervisor Reliever', 'Reliever, Rey'),
    ])
    expect(out.get('d1')).toEqual({ name: 'Reliever, Rey', position: 'Supervisor Reliever' })
  })

  it('falls back to the assigned Security Assistant when no command exists', () => {
    // The core fix: 159 single-post stores have exactly this shape — no
    // on-site chain of command, one roving SA in detachment_supervisors.
    const out = accountablePartyByDetachment([row('d1', 'Security Assistant', 'Assist, Anna')])
    expect(out.get('d1')).toEqual({ name: 'Assist, Anna', position: 'Security Assistant' })
  })

  it('returns nobody for a detachment with no rows at all', () => {
    const out = accountablePartyByDetachment([row('d2', 'Supervisor', 'Elsewhere, Ed')])
    expect(out.has('d1')).toBe(false)
  })

  it('never names a support role, even if a caller fetches one', () => {
    const out = accountablePartyByDetachment([
      row('d1', 'Safety Marshal', 'Marshal, Mia'),
      row('d1', 'CCTV', 'Camera, Carl'),
    ])
    expect(out.has('d1')).toBe(false)
  })

  it('ignores rows with no employee name', () => {
    const out = accountablePartyByDetachment([row('d1', 'Detachment Commander', null)])
    expect(out.has('d1')).toBe(false)
  })

  it('breaks equal-rank ties alphabetically, independent of row order', () => {
    const forward = accountablePartyByDetachment([
      row('d1', 'Security Assistant', 'Zeta, Zoe'),
      row('d1', 'Security Assistant', 'Alpha, Al'),
    ])
    const reversed = accountablePartyByDetachment([
      row('d1', 'Security Assistant', 'Alpha, Al'),
      row('d1', 'Security Assistant', 'Zeta, Zoe'),
    ])
    expect(forward.get('d1')?.name).toBe('Alpha, Al')
    expect(reversed.get('d1')?.name).toBe('Alpha, Al')
  })

  it('resolves each detachment independently', () => {
    const out = accountablePartyByDetachment([
      row('d1', 'Detachment Commander', 'Commander, Cora'),
      row('d2', 'Security Assistant', 'Assist, Anna'),
    ])
    expect(out.get('d1')?.name).toBe('Commander, Cora')
    expect(out.get('d2')?.name).toBe('Assist, Anna')
  })
})
