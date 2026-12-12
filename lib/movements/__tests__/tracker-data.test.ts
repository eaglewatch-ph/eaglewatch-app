import { describe, it, expect, vi } from 'vitest'
import { loadOutGuards, OutGuardsLoadError } from '../tracker-data'
import { contactDetachmentId, supervisorNowAt } from '../supervisor-site'

vi.mock('@/lib/employees/pii-lookup', () => ({
  loadEmployeePii: vi.fn(async () => new Map()),
}))

type Result = { data: unknown[] | null; error: { message: string } | null; status?: number }

/** Chainable fake of the PostgREST builder: every filter returns itself; awaiting it
 *  (or `.range()`) resolves the per-table result. */
function fakeSupabase(results: Record<string, Result>) {
  return {
    from(table: string) {
      const res = results[table] ?? { data: [], error: null }
      const settled = { status: 200, ...res }
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'neq', 'order', 'overlaps']) b[m] = () => b
      b.range = () => Promise.resolve(settled)
      b.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(settled).then(ok, bad)
      return b
    },
  }
}

const GUARD = { id: 'g1', full_name: 'Test Guard', guard_code: 'C1', position: 'SG', detachment_id: 'd1', photo_url: null, status: 'on_sick_leave' }

describe('loadOutGuards read failures', () => {
  it('throws when the movement enrichment read fails instead of returning "No record on file" rows', async () => {
    const supabase = fakeSupabase({
      employees: { data: [GUARD], error: null },
      guard_movement_reports: { data: null, error: { message: 'boom' } },
    })
    await expect(loadOutGuards(supabase, { lean: true })).rejects.toBeInstanceOf(OutGuardsLoadError)
  })

  it('throws when the population read fails instead of returning an empty all-clear', async () => {
    const supabase = fakeSupabase({ employees: { data: null, error: { message: 'boom' } } })
    await expect(loadOutGuards(supabase, { lean: true })).rejects.toThrow('Out Guards could not be loaded')
  })

  it('throws when the population or overdue read resolves as a status-0 transport failure (data null, error null)', async () => {
    const populationDown = fakeSupabase({ employees: { data: null, error: null, status: 0 } })
    await expect(loadOutGuards(populationDown, { lean: true })).rejects.toBeInstanceOf(OutGuardsLoadError)
    const overdueDown = fakeSupabase({
      employees: { data: [GUARD], error: null },
      v_overdue_movements: { data: null, error: null, status: 0 },
    })
    await expect(loadOutGuards(overdueDown, { lean: true })).rejects.toBeInstanceOf(OutGuardsLoadError)
  })

  it('a movement-backed row keeps the report site but carries the guard\'s current detachment (supervisor contact follows it, #2627)', async () => {
    // Catches: a transferred guard (report at A, now at B) showing A's supervisor because only A's id was on the row.
    const moved = { ...GUARD, detachment_id: 'dB' }
    const report = { id: 'm1', guard_id: 'g1', movement_type: 'on_sick_leave', review_status: 'acknowledged', detachment_id: 'dA', effective_date: '2026-11-01', created_at: '2026-11-01T00:00:00Z' }
    const supabase = fakeSupabase({
      employees: { data: [moved], error: null },
      guard_movement_reports: { data: [report], error: null },
      detachments: { data: [{ id: 'dA', name: 'Site A' }, { id: 'dB', name: 'Site B' }], error: null },
    })
    const { rows } = await loadOutGuards(supabase, { lean: true })
    expect(rows[0]).toMatchObject({ detachment_id: 'dA', detachment_name: 'Site A', current_detachment_id: 'dB', current_detachment_name: 'Site B' })
    expect(contactDetachmentId(rows[0])).toBe('dB')
    expect(supervisorNowAt(rows[0])).toBe('Site B')
  })

  it('a guard with no current detachment falls back to the report site and shows no "now at" note', async () => {
    // Catches: an unassigned guard losing the contact (null current id overriding the report's site).
    const unassigned = { ...GUARD, detachment_id: null }
    const report = { id: 'm1', guard_id: 'g1', movement_type: 'on_sick_leave', review_status: 'acknowledged', detachment_id: 'dA', effective_date: '2026-11-01', created_at: '2026-11-01T00:00:00Z' }
    const supabase = fakeSupabase({
      employees: { data: [unassigned], error: null },
      guard_movement_reports: { data: [report], error: null },
      detachments: { data: [{ id: 'dA', name: 'Site A' }], error: null },
    })
    const { rows } = await loadOutGuards(supabase, { lean: true })
    expect(contactDetachmentId(rows[0])).toBe('dA')
    expect(supervisorNowAt(rows[0])).toBeNull()
  })

  it('a current site missing from the name lookup (terminated) is labelled "another site", never silently attributed to the report site', async () => {
    // Catches: the contact switching to the current site while the "now at" note is dropped (R1-F1).
    const moved = { ...GUARD, detachment_id: 'dGone' }
    const report = { id: 'm1', guard_id: 'g1', movement_type: 'on_sick_leave', review_status: 'acknowledged', detachment_id: 'dA', effective_date: '2026-11-01', created_at: '2026-11-01T00:00:00Z' }
    const supabase = fakeSupabase({
      employees: { data: [moved], error: null },
      guard_movement_reports: { data: [report], error: null },
      detachments: { data: [{ id: 'dA', name: 'Site A' }], error: null },
    })
    const { rows } = await loadOutGuards(supabase, { lean: true })
    expect(contactDetachmentId(rows[0])).toBe('dGone')
    expect(supervisorNowAt(rows[0])).toBe('another site')
  })

  it('returns a status-only row (no throw) when every read succeeds and the guard has no report', async () => {
    const supabase = fakeSupabase({ employees: { data: [GUARD], error: null } })
    const { rows } = await loadOutGuards(supabase, { lean: true })
    expect(rows).toHaveLength(1)
    expect(rows[0].is_status_only).toBe(true)
  })
})
