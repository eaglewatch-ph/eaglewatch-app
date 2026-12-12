import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('unused') } }))

import { loadSaPayrollLedgerStrict, LedgerUnavailableError } from '@/lib/sa-payroll/ledger-loader'
import { loadStrictLedgersForPairs, saLedgerPairKey } from '@/lib/sa-payroll/ledger-batch'
import { LEDGER_SELECTS, withKey } from '@/lib/sa-payroll/ledger-selects'

const ok = (data: unknown) => ({ data, error: null })
const boom = { data: null, error: { message: 'timeout' } }
const P_MAY1 = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const P_APR2 = { saId: 'sa-1', periodStart: '2026-04-16', periodEnd: '2026-04-30' }

function rows() {
  return {
    soundoffs: [
      { id: 's1', sa_id: 'sa-1', submitted_at: '2026-05-02T00:00:00+00:00', type: 'start', status: 'on_duty', shift: 'DS' },
      { id: 's2', sa_id: 'sa-1', submitted_at: '2026-05-02T10:00:00+00:00', type: 'end', status: 'on_duty', shift: 'DS' },
      { id: 'b1', sa_id: 'sa-2', submitted_at: '2026-05-02T00:00:00+00:00', type: 'start', status: 'on_duty', shift: 'DS' },
      { id: 'old', sa_id: 'sa-1', submitted_at: '2026-04-20T00:00:00+00:00', type: 'start', status: 'day_off', shift: null },
    ],
    sp: [{ id: 'i1', sa_id: 'sa-1', submitted_at: '2026-05-03T02:00:00+00:00', time_spent_mins: 30, store_id: 'd1', detachment_id: 'd1', detachments: { name: 'X', client_id: 'c', clients: { name: "McDonald's" } } }],
  }
}
function world(r = rows(), over: Record<string, unknown> = {}) {
  return fakeSupabase({
    tables: {
      sa_inspections_sp: { select: ok(r.sp) },
      sa_inspections_planet_sports_sp: { select: ok([]) },
      sa_inspections_det: { select: ok([]) },
      sa_inspections_planet_sports_det: { select: ok([]) },
      sa_other_activities: { select: ok([]) },
      sa_critical_incidents: { select: ok([]) },
      sa_soundoffs: { select: ok(r.soundoffs) },
      dtr_entries: { select: ok([]) },
      app_settings: { select: ok([]) },
      ...over,
    } as never,
  }).client as never
}

describe('loadStrictLedgersForPairs', () => {
  it('parity: the same rows give the SAME fingerprint as the single-SA strict loader', async () => {
    // The single loader is filtered by sa_id server-side; feed it only sa-1's in-window rows.
    const r = rows()
    const single = await loadSaPayrollLedgerStrict(world({
      soundoffs: r.soundoffs.filter((s) => s.sa_id === 'sa-1' && s.id !== 'old'),
      sp: r.sp,
    }), P_MAY1)
    const map = await loadStrictLedgersForPairs(world(), [P_MAY1])
    expect(map.get(saLedgerPairKey(P_MAY1))?.fingerprint).toBe(single.fingerprint)
  })

  it('parity holds whatever order the rows arrive in', async () => {
    const r = rows()
    const forward = await loadStrictLedgersForPairs(world(r), [P_MAY1])
    const shuffled = { soundoffs: [...r.soundoffs].reverse(), sp: [...r.sp].reverse() }
    const backward = await loadStrictLedgersForPairs(world(shuffled), [P_MAY1])
    const single = await loadSaPayrollLedgerStrict(world({
      soundoffs: [...r.soundoffs].reverse().filter((s) => s.sa_id === 'sa-1' && s.id !== 'old'),
      sp: r.sp,
    }), P_MAY1)
    const key = saLedgerPairKey(P_MAY1)
    expect(backward.get(key)?.fingerprint).toBe(forward.get(key)?.fingerprint)
    expect(backward.get(key)?.fingerprint).toBe(single.fingerprint)
  })

  it("another SA's row changing does not change this SA's fingerprint", async () => {
    const a = (await loadStrictLedgersForPairs(world(), [P_MAY1])).get(saLedgerPairKey(P_MAY1))!.fingerprint
    const r = rows(); r.soundoffs[2] = { ...r.soundoffs[2], type: 'end' }
    const b = (await loadStrictLedgersForPairs(world(r), [P_MAY1])).get(saLedgerPairKey(P_MAY1))!.fingerprint
    expect(b).toBe(a)
  })

  it('a row outside the pair window (fetched for an older pair) does not change it', async () => {
    const a = (await loadStrictLedgersForPairs(world(), [P_MAY1, P_APR2])).get(saLedgerPairKey(P_MAY1))!.fingerprint
    const r = rows(); r.soundoffs[3] = { ...r.soundoffs[3], status: 'on_duty' }
    const b = (await loadStrictLedgersForPairs(world(r), [P_MAY1, P_APR2])).get(saLedgerPairKey(P_MAY1))!.fingerprint
    expect(b).toBe(a)
  })

  it('a pre-window start that would pair across the boundary is clipped away (pairing is window-sensitive)', async () => {
    // Fetched for the older pair, but OUTSIDE May-1's own window: unclipped it
    // would pair with the in-window end below and change what the engine sees.
    const base = rows()
    base.soundoffs.push({ id: 'e0', sa_id: 'sa-1', submitted_at: '2026-04-30T17:00:00+00:00', type: 'end', status: 'on_duty', shift: 'DS' })
    const withPre = rows()
    withPre.soundoffs.push(...base.soundoffs.slice(4), { id: 'pre', sa_id: 'sa-1', submitted_at: '2026-04-29T20:00:00+00:00', type: 'start', status: 'on_duty', shift: 'DS' })
    const key = saLedgerPairKey(P_MAY1)
    const a = (await loadStrictLedgersForPairs(world(base), [P_MAY1, P_APR2])).get(key)!.fingerprint
    const b = (await loadStrictLedgersForPairs(world(withPre), [P_MAY1, P_APR2])).get(key)!.fingerprint
    expect(b).toBe(a)
  })

  it('an in-window row of this SA changing DOES change it', async () => {
    const a = (await loadStrictLedgersForPairs(world(), [P_MAY1])).get(saLedgerPairKey(P_MAY1))!.fingerprint
    const r = rows(); r.sp[0] = { ...r.sp[0], time_spent_mins: 45 }
    const b = (await loadStrictLedgersForPairs(world(r), [P_MAY1])).get(saLedgerPairKey(P_MAY1))!.fingerprint
    expect(b).not.toBe(a)
  })

  it('has no cap: every requested pair is returned', async () => {
    const pairs = Array.from({ length: 250 }, (_, i) => ({ saId: `sa-${i}`, periodStart: '2026-05-01', periodEnd: '2026-05-15' }))
    expect((await loadStrictLedgersForPairs(world(), pairs)).size).toBe(250)
  })

  it.each([
    'sa_inspections_sp', 'sa_inspections_planet_sports_sp', 'sa_inspections_det',
    'sa_inspections_planet_sports_det', 'sa_other_activities', 'sa_critical_incidents',
    'sa_soundoffs', 'dtr_entries', 'app_settings',
  ])('throws LedgerUnavailableError when %s fails', async (table) => {
    await expect(loadStrictLedgersForPairs(world(rows(), { [table]: { select: boom } }), [P_MAY1]))
      .rejects.toBeInstanceOf(LedgerUnavailableError)
  })

  it('every select both loaders send is the shared definition (no drift)', async () => {
    const fake = fakeSupabase({ tables: {} as never })
    const seen: string[] = []
    const client = {
      ...fake.client,
      from: (t: string) => {
        const b = fake.client.from(t) as Record<string, (...a: unknown[]) => unknown>
        return new Proxy(b, {
          get(target, prop: string) {
            if (prop === 'select') return (cols: string) => { seen.push(cols); return target.select(cols) }
            return target[prop]
          },
        })
      },
    }
    await loadSaPayrollLedgerStrict(client as never, P_MAY1)
    await loadStrictLedgersForPairs(client as never, [P_MAY1])
    for (const k of Object.keys(LEDGER_SELECTS) as (keyof typeof LEDGER_SELECTS)[]) {
      expect(seen).toContain(LEDGER_SELECTS[k])
      expect(seen).toContain(withKey(k === 'coverups' ? 'guard_id' : 'sa_id', LEDGER_SELECTS[k]))
    }
  })
})
