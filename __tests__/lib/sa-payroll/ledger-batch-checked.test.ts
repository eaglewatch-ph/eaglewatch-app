// loadSaPayrollLedgersForPeriodChecked: the display ledger swallows a failed source query to zero rows; the checked variant
// says so (incompleteSaIds) so a caller turning ledgers into a "clear" verdict can refuse. The plain loader is unchanged.
import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('unused') } }))

import { loadSaPayrollLedgersForPeriodChecked } from '@/lib/sa-payroll/ledger-batch'

const ok = (data: unknown) => ({ data, error: null })
const P = { saIds: ['sa-1'], periodStart: '2026-05-01', periodEnd: '2026-05-15' }

function world(over: Record<string, unknown> = {}) {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  return fakeSupabase({
    tables: {
      sa_inspections_sp: { select: ok([]) },
      sa_inspections_planet_sports_sp: { select: ok([]) },
      sa_inspections_det: { select: ok([]) },
      sa_inspections_planet_sports_det: { select: ok([]) },
      sa_other_activities: { select: ok([]) },
      sa_critical_incidents: { select: ok([]) },
      sa_soundoffs: { select: ok([]) },
      dtr_entries: { select: ok([]) },
      app_settings: { select: ok([]) },
      ...over,
    } as never,
  }).client as never
}

describe('loadSaPayrollLedgersForPeriodChecked', () => {
  it('healthy reads: no incomplete SAs, no settings fallback', async () => {
    const r = await loadSaPayrollLedgersForPeriodChecked(world(), P)
    expect(r.incompleteSaIds).toEqual([])
    expect(r.settingsFallback).toBe(false)
    expect(r.ledgers.has('sa-1')).toBe(true)
  })

  it('a failed source query names the SA (the ledger is still returned, built from missing rows)', async () => {
    const r = await loadSaPayrollLedgersForPeriodChecked(world({ sa_soundoffs: { select: { data: null, error: { message: 'boom' } } } }), P)
    expect(r.incompleteSaIds).toEqual(['sa-1'])
    expect(r.ledgers.has('sa-1')).toBe(true)
  })

  it('a settings read that fell back to defaults is reported', async () => {
    const r = await loadSaPayrollLedgersForPeriodChecked(world({ app_settings: { select: { data: null, error: { message: 'boom' } } } }), P)
    expect(r.settingsFallback).toBe(true)
  })
})
