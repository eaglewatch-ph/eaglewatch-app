import { describe, it, expect } from 'vitest'
import { summarizeCadenceClear, summarizeCadenceImpact } from '@/lib/training/cadence-preview'
import { buildCadenceContext, type CadenceOverrideRow } from '@/lib/training/cadence-context'

// Fixed "now" = 2026-06-26T00:00:00Z in epoch ms.
const NOW = Date.parse('2026-06-26T00:00:00Z')
const DAY = 24 * 60 * 60 * 1000

describe('summarizeCadenceImpact', () => {
  it('counts distinct affected guards across multiple completions', () => {
    const completions = [
      { employeeId: 'g1', completedAt: '2026-06-20T00:00:00Z' },
      { employeeId: 'g1', completedAt: '2026-01-01T00:00:00Z' },
      { employeeId: 'g2', completedAt: '2026-06-20T00:00:00Z' },
    ]
    const r = summarizeCadenceImpact(completions, { value: 90, unit: 'days' }, NOW)
    expect(r.affectedGuards).toBe(2)
  })

  it('flags a guard overdue when the proposed cadence already elapsed', () => {
    const completedAt = new Date(NOW - 100 * DAY).toISOString()
    const r = summarizeCadenceImpact([{ employeeId: 'g1', completedAt }], { value: 90, unit: 'days' }, NOW)
    expect(r).toEqual({ affectedGuards: 1, dueNow: 0, overdueNow: 1 })
  })

  it('flags a guard due_soon when due within DUE_SOON_DAYS', () => {
    const completedAt = new Date(NOW - 80 * DAY).toISOString()
    const r = summarizeCadenceImpact([{ employeeId: 'g1', completedAt }], { value: 90, unit: 'days' }, NOW)
    expect(r).toEqual({ affectedGuards: 1, dueNow: 1, overdueNow: 0 })
  })

  it('does not flag a guard whose due date is comfortably in the future', () => {
    const completedAt = new Date(NOW - 10 * DAY).toISOString()
    const r = summarizeCadenceImpact([{ employeeId: 'g1', completedAt }], { value: 90, unit: 'days' }, NOW)
    expect(r).toEqual({ affectedGuards: 1, dueNow: 0, overdueNow: 0 })
  })

  it('counts a guard once at the worst state across modules (overdue beats due_soon)', () => {
    const completions = [
      { employeeId: 'g1', completedAt: new Date(NOW - 100 * DAY).toISOString() }, // dueAt = NOW - 10d → overdue
      { employeeId: 'g1', completedAt: new Date(NOW - 80 * DAY).toISOString() },  // dueAt = NOW + 10d → due_soon
    ]
    const r = summarizeCadenceImpact(completions, { value: 90, unit: 'days' }, NOW)
    expect(r).toEqual({ affectedGuards: 1, dueNow: 0, overdueNow: 1 })
  })

  it("treats a 'never' proposal (null) as: guards affected, none ever due", () => {
    const completions = [
      { employeeId: 'g1', completedAt: new Date(NOW - 100 * DAY).toISOString() },
      { employeeId: 'g2', completedAt: new Date(NOW - 5 * DAY).toISOString() },
    ]
    const r = summarizeCadenceImpact(completions, null, NOW)
    expect(r).toEqual({ affectedGuards: 2, dueNow: 0, overdueNow: 0 })
  })

  it('returns zeros for an empty cohort', () => {
    expect(summarizeCadenceImpact([], { value: 30, unit: 'days' }, NOW)).toEqual({ affectedGuards: 0, dueNow: 0, overdueNow: 0 })
  })
})

describe('summarizeCadenceClear', () => {
  const row = (over: Partial<CadenceOverrideRow>): CadenceOverrideRow => ({
    curriculum_id: 'cur1', module_id: null, detachment_id: null, client_id: null,
    mode: 'never', refresher_interval_value: null, refresher_interval_unit: null, ...over,
  })
  const every = (value: number) => ({ mode: 'interval' as const, refresher_interval_value: value, refresher_interval_unit: 'months' as const })
  const done = (employeeId: string, daysAgo: number, detachmentId = 'd1', moduleId = 'm1') =>
    ({ employeeId, moduleId, detachmentId, completedAt: new Date(NOW - daysAgo * DAY).toISOString() })
  const sixMonths = { id: 'm1', value: 6, unit: 'months' as const }
  const clear = (over: Partial<Parameters<typeof summarizeCadenceClear>[0]>) => summarizeCadenceClear({
    completions: [], modules: [sixMonths], overrides: [], curriculumId: 'cur1', moduleId: null,
    detachmentId: null, clientId: 'c1', buildContext: buildCadenceContext, now: NOW, dueSoonDays: 14, ...over,
  })

  // Catches "Never re-certify" being removed with no warning that finished modules become overdue.
  it("clearing 'never' over a 6-month default makes an old completion overdue", () => {
    expect(clear({ overrides: [row({ client_id: 'c1' })], completions: [done('g1', 400), done('g2', 175), done('g3', 10)] }))
      .toEqual({ affectedGuards: 3, dueNow: 1, overdueNow: 1, resumes: [{ value: 6, unit: 'months', source: 'module', modules: 1 }] })
  })

  // Catches the box counting guards whose own detachment rule still applies after the client rule is gone.
  it('does not count a guard covered by a detachment rule when the client rule is cleared', () => {
    const r = clear({
      overrides: [row({ client_id: 'c1' }), row({ detachment_id: 'd2', ...every(24) })],
      completions: [done('g1', 400, 'd1'), done('g2', 400, 'd2')],
    })
    expect(r).toMatchObject({ affectedGuards: 1, overdueNow: 1 })
  })

  // Catches the box promising the module default when the client's rule is what resumes, including before anyone finished a module.
  it("names the client's rule, not the module default, when a detachment rule is cleared under it", () => {
    const r = clear({
      detachmentId: 'd1', overrides: [row({ detachment_id: 'd1' }), row({ client_id: 'c1', ...every(12) })],
    })
    expect(r).toEqual({ affectedGuards: 0, dueNow: 0, overdueNow: 0, resumes: [{ value: 12, unit: 'months', source: 'client', modules: 1 }] })
  })

  // Catches "becomes overdue" including a guard who is overdue on another module of the track either way.
  it('does not count a guard who was already overdue as becoming overdue', () => {
    const r = clear({
      moduleId: 'm1', modules: [sixMonths, { id: 'm2', value: 6, unit: 'months' }],
      overrides: [row({ client_id: 'c1', module_id: 'm1' })],
      completions: [done('g1', 400, 'd1', 'm1'), done('g1', 400, 'd1', 'm2')],
    })
    expect(r).toMatchObject({ affectedGuards: 1, dueNow: 0, overdueNow: 0 })
  })
})
