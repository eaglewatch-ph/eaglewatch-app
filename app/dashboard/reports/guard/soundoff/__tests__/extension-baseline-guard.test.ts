import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const SRC = readFileSync(
  join(process.cwd(), 'app/dashboard/reports/guard/soundoff/actions.ts'),
  'utf8',
)

// D3/D4 were not subtle logic errors — they were a client-supplied number
// stored verbatim and a calendar date used where an anchored one belongs.
// Both regressions look completely reasonable in a diff, so guard the shape.
// Same approach as lib/dtr/extension-rule.test.ts, which parses the Rule C
// migration and fails when the rule is re-inlined.
describe('submitGuardSoundoff — extension/undertime baseline (D3/D4 guard)', () => {
  it('derives the baseline from the RPC, never from the posted field', () => {
    // The stored value must trace back to prescribed_hours_for_shift.
    expect(SRC).toMatch(/\bprescribed\s*=\s*prescribedRpc === null/)
    // …and must never be the client's number.
    expect(SRC).not.toMatch(/prescribed_hours:\s*posted\b/)
    expect(SRC).not.toMatch(/prescribed_hours:\s*parseFloat\(/)
    expect(SRC).not.toMatch(/prescribed_hours:\s*Number\(prescribedRaw\)/)
  })

  it('recomputes the baseline against the PICKED detachment and shift', () => {
    expect(SRC).toMatch(/rpc\(\s*['"]prescribed_hours_for_shift['"]/)
    expect(SRC).toMatch(/p_detachment_id:\s*detachmentId/)
    expect(SRC).toMatch(/p_shift:\s*shift/)
    // The guard's home detachment must not be the authority here.
    expect(SRC).not.toMatch(/p_detachment_id:\s*guard\.detachment_id/)
  })

  it('anchors work_date to the open Start, not today', () => {
    expect(SRC).not.toMatch(/work_date:\s*today\b/)
    expect(SRC).toMatch(/work_date:\s*anchoredWorkDate/)
    expect(SRC).toMatch(/anchoredWorkDate\s*=\s*openStart\s*\?\s*phtDateOf\(/)
  })

  it('classifies through the shared helper rather than inline comparisons', () => {
    expect(SRC).toMatch(/classifyDivergence\(hoursRendered,\s*prescribed\)/)
    expect(SRC).not.toMatch(/hoursRendered\s*>\s*prescribed\s*&&/)
    expect(SRC).not.toMatch(/hoursRendered\s*<\s*prescribed\s*&&/)
  })

  it('feeds both report tables from one shared payload', () => {
    expect(SRC).toContain("from('duty_extensions')")
    expect(SRC).toContain("from('undertime_reports')")
    // Two hand-built payloads is how the two tables drifted apart in the first
    // place — they must share `common` so a fix to one cannot miss the other.
    expect(SRC).toMatch(/\.\.\.common,\s*\n\s*extension_hours:/)
    expect(SRC).toMatch(/\.\.\.common,\s*\n\s*shortage_hours:/)
  })

  it('abstains rather than inventing a baseline', () => {
    // No `?? 12` (or any numeric fallback) may creep back into the write path.
    expect(SRC).not.toMatch(/prescribed\s*\?\?\s*\d/)
    expect(SRC).toMatch(/prescribed !== null/)
  })
})
