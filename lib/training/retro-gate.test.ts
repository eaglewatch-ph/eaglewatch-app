// lib/training/retro-gate.test.ts
import { describe, it, expect } from 'vitest'
import {
  evaluateRetroGate, toRetroInputs, encodeRetro, decodeRetro, summarizeAssignmentWarning, retroDaysLeft,
  type RetroGateInputs, type RetroCurriculumFact,
} from './retro-gate'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-06-22T00:00:00Z')

function inputs(over: Partial<RetroGateInputs> = {}): RetroGateInputs {
  return {
    mode: 'soft', employeeType: 'guard', employeeStatus: 'on_duty',
    graceDays: 14, enforced: [], now: NOW, ...over,
  }
}
function curr(over: Partial<RetroCurriculumFact> = {}): RetroCurriculumFact {
  return {
    curriculumId: 'c1', curriculumName: 'Foot Locker', enrollmentComplete: true,
    enrollmentAssignedAt: '2026-01-01T00:00:00Z', modules: [], ...over,
  }
}

describe('evaluateRetroGate — inert cases', () => {
  it('mode off → inert', () => {
    expect(evaluateRetroGate(inputs({ mode: 'off', enforced: [curr({ enrollmentComplete: false })] })).applies).toBe(false)
  })
  it('non-guard → inert', () => {
    expect(evaluateRetroGate(inputs({ employeeType: 'supervisor', enforced: [curr({ enrollmentComplete: false })] })).applies).toBe(false)
  })
  it('terminal status → inert', () => {
    expect(evaluateRetroGate(inputs({ employeeStatus: 'resigned', enforced: [curr({ enrollmentComplete: false })] })).applies).toBe(false)
  })
  it('no enforced curricula → inert', () => {
    expect(evaluateRetroGate(inputs({ enforced: [] })).compliant).toBe(true)
  })
  it('enrolled + complete + no overdue → compliant, not applying', () => {
    const d = evaluateRetroGate(inputs({ enforced: [curr()] }))
    expect(d.compliant).toBe(true); expect(d.applies).toBe(false)
  })
})

describe('evaluateRetroGate — incomplete trigger', () => {
  it('soft + incomplete → banner, reason incomplete, not locked', () => {
    const d = evaluateRetroGate(inputs({ enforced: [curr({ enrollmentComplete: false })] }))
    expect(d.showBanner).toBe(true); expect(d.locked).toBe(false); expect(d.reason).toBe('incomplete')
    expect(d.curriculumName).toBe('Foot Locker')
  })
  it('hard + incomplete past grace (assigned long ago) → locked', () => {
    const d = evaluateRetroGate(inputs({ mode: 'hard', enforced: [curr({ enrollmentComplete: false, enrollmentAssignedAt: '2026-01-01T00:00:00Z' })] }))
    expect(d.locked).toBe(true); expect(d.reason).toBe('incomplete')
  })
  it('hard + incomplete with null assigned_at → never locks (banner only)', () => {
    const d = evaluateRetroGate(inputs({ mode: 'hard', enforced: [curr({ enrollmentComplete: false, enrollmentAssignedAt: null })] }))
    expect(d.locked).toBe(false); expect(d.showBanner).toBe(true)
  })
  it('hard + incomplete within grace → banner, graceEndsAt set, not locked', () => {
    const assigned = new Date(NOW - 3 * DAY).toISOString() // 3d ago, grace 14 → still within
    const d = evaluateRetroGate(inputs({ mode: 'hard', enforced: [curr({ enrollmentComplete: false, enrollmentAssignedAt: assigned })] }))
    expect(d.locked).toBe(false); expect(d.showBanner).toBe(true); expect(d.graceEndsAt).not.toBeNull()
  })
})

describe('evaluateRetroGate — overdue trigger', () => {
  const recurring = (completedAt: string) => curr({ enrollmentComplete: true, modules: [{ completedAt, intervalValue: 1, intervalUnit: 'months' }] })

  it('soft + overdue module → banner, reason overdue', () => {
    const completed = '2026-04-01T00:00:00Z' // +1mo due 2026-05-01 < NOW → overdue
    const d = evaluateRetroGate(inputs({ enforced: [recurring(completed)] }))
    expect(d.showBanner).toBe(true); expect(d.reason).toBe('overdue')
  })
  it('hard + overdue within grace → banner not locked', () => {
    const completed = new Date(NOW - 30 * DAY - 5 * DAY).toISOString() // due ~ -5d, grace 14 → within
    const d = evaluateRetroGate(inputs({ mode: 'hard', enforced: [curr({ modules: [{ completedAt: completed, intervalValue: 30, intervalUnit: 'days' }] })] }))
    expect(d.locked).toBe(false); expect(d.showBanner).toBe(true)
  })
  it('hard + overdue past grace → locked', () => {
    const completed = '2026-01-01T00:00:00Z' // +1mo due 2026-02-01, way past grace
    const d = evaluateRetroGate(inputs({ mode: 'hard', enforced: [recurring(completed)] }))
    expect(d.locked).toBe(true); expect(d.reason).toBe('overdue')
  })
  it('month-end rollover uses recert.ts math (Jan 31 +1mo → Mar 3)', () => {
    // completed Jan 31; +1 month via setUTCMonth → Mar 3 (JS rollover). At NOW (Jun 22) → overdue.
    const d = evaluateRetroGate(inputs({ mode: 'hard', enforced: [curr({ modules: [{ completedAt: '2026-01-31T00:00:00Z', intervalValue: 1, intervalUnit: 'months' }] })] }))
    expect(d.locked).toBe(true)
  })
})

describe('evaluateRetroGate — multi-curriculum binding', () => {
  it('incomplete-within-grace A + overdue-past-grace B → locked, binds to B (overdue)', () => {
    const assignedRecent = new Date(NOW - 2 * DAY).toISOString()
    const a = curr({ curriculumId: 'A', curriculumName: 'A', enrollmentComplete: false, enrollmentAssignedAt: assignedRecent })
    const b = curr({ curriculumId: 'B', curriculumName: 'B', enrollmentComplete: true, modules: [{ completedAt: '2026-01-01T00:00:00Z', intervalValue: 1, intervalUnit: 'months' }] })
    const d = evaluateRetroGate(inputs({ mode: 'hard', enforced: [a, b] }))
    expect(d.locked).toBe(true); expect(d.reason).toBe('overdue'); expect(d.curriculumName).toBe('B')
  })
})

describe('encodeRetro / decodeRetro round-trip', () => {
  it('round-trips reason, name (with special chars), dates', () => {
    const d = evaluateRetroGate(inputs({ enforced: [curr({ curriculumName: 'Foot Locker | PH', enrollmentComplete: false })] }))
    const dec = decodeRetro(encodeRetro(d))
    expect(dec?.reason).toBe('incomplete')
    expect(dec?.curriculumName).toBe('Foot Locker | PH')
  })
  it('null / empty string → null', () => {
    expect(decodeRetro(null)).toBeNull()
    expect(decodeRetro('')).toBeNull()
  })
})

describe('summarizeAssignmentWarning', () => {
  it('mode off → null even when non-compliant', () => {
    const d = evaluateRetroGate(inputs({ enforced: [curr({ enrollmentComplete: false })] }))
    expect(summarizeAssignmentWarning(d, 'off', NOW)).toBeNull()
  })
  it('compliant decision → null', () => {
    const d = evaluateRetroGate(inputs({ enforced: [curr()] }))
    expect(summarizeAssignmentWarning(d, 'soft', NOW)).toBeNull()
  })
  it('incomplete within grace → in_grace with graceEndsAt carried', () => {
    const assigned = new Date(NOW - 3 * DAY).toISOString()
    const d = evaluateRetroGate(inputs({ enforced: [curr({ enrollmentComplete: false, enrollmentAssignedAt: assigned })] }))
    const w = summarizeAssignmentWarning(d, 'soft', NOW)
    expect(w).not.toBeNull()
    expect(w!.severity).toBe('in_grace')
    expect(w!.reason).toBe('incomplete')
    expect(w!.curriculumName).toBe('Foot Locker')
    expect(w!.graceEndsAt).not.toBeNull()
  })
  it('incomplete past grace → past_grace', () => {
    const d = evaluateRetroGate(inputs({ enforced: [curr({ enrollmentComplete: false, enrollmentAssignedAt: '2026-01-01T00:00:00Z' })] }))
    const w = summarizeAssignmentWarning(d, 'soft', NOW)
    expect(w!.severity).toBe('past_grace')
  })
  it('overdue module past grace → past_grace, reason overdue, worstDueAt carried', () => {
    const d = evaluateRetroGate(inputs({ enforced: [curr({
      modules: [{ completedAt: '2025-01-01T00:00:00Z', intervalValue: 6, intervalUnit: 'months' }],
    })] }))
    const w = summarizeAssignmentWarning(d, 'hard', NOW)
    expect(w!.reason).toBe('overdue')
    expect(w!.severity).toBe('past_grace')
    expect(w!.worstDueAt).not.toBeNull()
    expect(w!.mode).toBe('hard')
  })
  it('exactly at the grace boundary (now === graceEndsAt) → still in_grace', () => {
    // graceDays 14 ⇒ graceEnd lands exactly on NOW. Pins the strict `>` boundary
    // so it stays in lockstep with evaluateRetroGate's own `now > graceEnd`.
    const assigned = new Date(NOW - 14 * DAY).toISOString()
    const d = evaluateRetroGate(inputs({ enforced: [curr({ enrollmentComplete: false, enrollmentAssignedAt: assigned })] }))
    expect(Date.parse(d.graceEndsAt!)).toBe(NOW)
    expect(summarizeAssignmentWarning(d, 'soft', NOW)!.severity).toBe('in_grace')
  })
  it('incomplete with null assigned_at (no anchor) → in_grace, never past_grace', () => {
    const d = evaluateRetroGate(inputs({ enforced: [curr({ enrollmentComplete: false, enrollmentAssignedAt: null })] }))
    const w = summarizeAssignmentWarning(d, 'soft', NOW)
    expect(w!.severity).toBe('in_grace')
    expect(w!.graceEndsAt).toBeNull()
  })
})

describe('toRetroInputs', () => {
  it('maps the RPC jsonb shape; missing blob → off/inert', () => {
    expect(toRetroInputs(null, 'guard', 'on_duty', NOW).mode).toBe('off')
    const mapped = toRetroInputs(
      { mode: 'hard', grace_days: 7, curricula: [{ curriculum_id: 'c1', curriculum_name: 'X', enrollment_complete: false, enrollment_assigned_at: null, modules: [] }] },
      'guard', 'on_duty', NOW,
    )
    expect(mapped.mode).toBe('hard'); expect(mapped.graceDays).toBe(7)
    expect(mapped.enforced[0].curriculumName).toBe('X')
  })
})

describe('retroDaysLeft', () => {
  it('null without a grace date or with an unparseable one', () => {
    expect(retroDaysLeft(null, NOW)).toBeNull()
    expect(retroDaysLeft('not-a-date', NOW)).toBeNull()
  })
  it('rounds partial days up, like the onboarding gate', () => {
    expect(retroDaysLeft(new Date(NOW + 3 * DAY).toISOString(), NOW)).toBe(3)
    expect(retroDaysLeft(new Date(NOW + 2 * DAY + 1).toISOString(), NOW)).toBe(3)
    expect(retroDaysLeft(new Date(NOW + 1).toISOString(), NOW)).toBe(1)
  })
  it('zero or negative once the window has closed', () => {
    expect(retroDaysLeft(new Date(NOW).toISOString(), NOW)).toBe(0)
    expect(retroDaysLeft(new Date(NOW - DAY).toISOString(), NOW)).toBe(-1)
  })
})
