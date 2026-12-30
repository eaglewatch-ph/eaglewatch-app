// Cross-language parity for the dashboard Recert card figures. The SAME fixture (scripts/sql-arms/fixtures/recert-kpis-cases.json)
// is seeded into Postgres by scripts/sql-arms/20261220120000-training-recert-kpis.mjs, which asserts public.training_recert_kpis
// returns `expected`; here it runs through the live JS (the classifier behind loadRefresherDueRows, then loadRecertAnalytics itself)
// and must return the SAME `expected`. `expected` was generated from the pre-switch JS loader, never derived by hand or from SQL.
// Failure caught: SQL and JS disagreeing on any fixture row (so the card, the Analytics tab and the sparkline snapshots would show
// different numbers), or either side drifting without the other noticing.
import { describe, it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { buildCadenceContext } from '@/lib/training/cadence-context'
import { classifyRecertRow } from '@/lib/training/recert-classify'
import { buildRecertKpis } from '@/lib/training/recert-analytics'
import type { TrainingAudience } from '@/lib/training/dashboard-state'

const state = vi.hoisted(() => ({ s: null as any }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ eq: () => Promise.resolve({ data: [] }) }) }) }) }),
}))
vi.mock('@/lib/training/retro-admin', () => ({ getRetroEnforcementImpact: async () => ({ lockedGuards: [] }) }))
vi.mock('@/lib/training/settings', () => ({ getRefresherDueSoonDaysStrict: async () => state.s.dueSoonDays }))
// Real cadence resolution over the scenario's override rows (the REAL buildCadenceContext, unlike recert-admin.test.ts).
vi.mock('@/lib/training/cadence-context', async (orig) => {
  const actual: any = await orig()
  return { ...actual, hasCadenceOverrides: async () => true, loadCadenceContext: async () => contextOf(state.s) }
})
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => rawRows(state.s), fetchAllRowsConcurrent: async () => rawRows(state.s) }))

interface Scenario {
  name: string
  now: string
  dueSoonDays: number
  detachments?: { id: string; client: string | null }[]
  employees: { id: string; status: string | null; detachment: string | null }[]
  modules: { id: string; curriculum: string; value: number | null; unit: 'months' | 'days' | null }[]
  overrides?: { curriculum: string; module: string | null; detachment: string | null; client: string | null; mode: 'interval' | 'never'; value: number | null; unit: 'months' | 'days' | null }[]
  completions: { employee: string; module: string; curriculum?: string; cycle: number; completedAt: string | null; superseded?: boolean }[]
  expected: Record<'guards' | 'office', ReturnType<typeof buildRecertKpis>>
}
const fixture = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), 'scripts/sql-arms/fixtures/recert-kpis-cases.json'), 'utf8'),
) as { scenarios: Scenario[] }

function contextOf(s: Scenario) {
  const detByEmp = new Map<string, string | null>(s.employees.map((e) => [e.id, e.detachment]))
  const clientByDet = new Map<string, string | null>((s.detachments ?? []).map((d) => [d.id, d.client]))
  const overrides = (s.overrides ?? []).map((o) => ({
    curriculum_id: o.curriculum, module_id: o.module, detachment_id: o.detachment, client_id: o.client, mode: o.mode,
    refresher_interval_value: o.value, refresher_interval_unit: o.unit,
  }))
  return buildCadenceContext(overrides, detByEmp, clientByDet)
}

// The PostgREST row shape of loadRefresherDueRows' read: current (not superseded), completed cycles with module + employee embeds.
function rawRows(s: Scenario) {
  const modById = new Map(s.modules.map((m) => [m.id, m]))
  const empById = new Map(s.employees.map((e) => [e.id, e]))
  return s.completions
    .filter((c) => !c.superseded && c.completedAt !== null)
    .map((c, i) => {
      const m = modById.get(c.module)!
      const e = empById.get(c.employee)!
      return {
        id: `completion-${i}`, employee_id: c.employee, module_id: c.module, curriculum_id: c.curriculum ?? m.curriculum, cycle: c.cycle,
        completed_at: c.completedAt as string,
        training_curricula: { name: 'Synthetic track' },
        training_modules: { title: m.id, refresher_interval_value: m.value, refresher_interval_unit: m.unit },
        employees: { full_name: e.id, guard_code: null, status: e.status, position: null, detachment_id: e.detachment, detachments: null },
      }
    })
}

const cases = fixture.scenarios.flatMap((s) => (['guards', 'office'] as TrainingAudience[]).map((audience) => [s.name, audience, s] as const))

describe('recert KPI fixture (shared with the SQL function arm)', () => {
  it('has the scenarios the SQL arm relies on', () => {
    expect(fixture.scenarios.length).toBeGreaterThanOrEqual(20)
    expect(new Set(fixture.scenarios.map((s) => s.name)).size).toBe(fixture.scenarios.length)
  })

  it.each(cases)('classifyRecertRow -> buildRecertKpis equals expected: %s (%s)', (_name, audience, s) => {
    const ctx = contextOf(s)
    const now = Date.parse(s.now)
    const rows = rawRows(s).flatMap((r) => {
      const c = classifyRecertRow(r, ctx, now, s.dueSoonDays, audience)
      return c ? [{ employeeId: r.employee_id, recertState: c.recertState }] : []
    })
    expect(buildRecertKpis(rows)).toEqual(s.expected[audience])
  })

  // The trend (snapshots, Analytics tab) reads through loadRefresherDueRows -> loadRecertAnalytics: its kpis must equal the headline.
  it.each(cases)('loadRecertAnalytics().kpis equals expected: %s (%s)', async (_name, audience, s) => {
    state.s = s
    const { loadRecertAnalytics } = await import('@/lib/training/recert-admin')
    expect((await loadRecertAnalytics({ now: new Date(s.now), audience })).kpis).toEqual(s.expected[audience])
  })
})
