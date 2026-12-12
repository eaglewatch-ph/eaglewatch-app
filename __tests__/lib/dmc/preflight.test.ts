import { describe, it, expect } from 'vitest'
import { computePreflight } from '@/lib/dmc/preflight'

const base = {
  periodClosed: true,
  openSoundoffCount: 0,
  manualEditCount: 0,
  unresolvedViolationCount: 0,
  beyondTwelveCount: 0,
  hasSignatory: true,
  hasPortalEmail: true,
}

describe('computePreflight', () => {
  it('clean closed period → no blockers, no warnings', () => {
    const r = computePreflight(base)
    expect(r.blocking).toHaveLength(0)
    expect(r.warnings).toHaveLength(0)
    expect(r.canGenerate).toBe(true)
  })
  it('open period blocks generation', () => {
    const r = computePreflight({ ...base, periodClosed: false })
    expect(r.canGenerate).toBe(false)
    expect(r.blocking.map((b) => b.code)).toContain('period_open')
  })
  it('open sound-offs / manual edits / violations / >12h are warnings, not blockers', () => {
    const r = computePreflight({ ...base, openSoundoffCount: 2, manualEditCount: 1, unresolvedViolationCount: 3, beyondTwelveCount: 1 })
    expect(r.canGenerate).toBe(true)
    expect(r.warnings.map((w) => w.code).sort()).toEqual(
      ['beyond_twelve','manual_edits','open_soundoffs','unresolved_violations'].sort())
  })
  it('missing signatory/email blocks the DIGITAL send only, not generation', () => {
    const r = computePreflight({ ...base, hasSignatory: false, hasPortalEmail: false })
    expect(r.canGenerate).toBe(true)
    expect(r.canSendDigital).toBe(false)
    expect(r.digitalBlocking.map((b) => b.code)).toEqual(expect.arrayContaining(['no_signatory','no_portal_email']))
  })
})
