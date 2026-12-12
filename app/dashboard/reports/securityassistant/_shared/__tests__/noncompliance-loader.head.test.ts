import { describe, it, expect, vi } from 'vitest'

// Head SA home card (Task 10, Codex plan review B3): loadNonComplianceData honours headClientIds.
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-06' }))

// An empty but valid view: the loader treats a missing payload as a fatal failure, never as zero rows.
const EMPTY_VIEW = {
  totals: { attendance: 0, uir: 0, inspection: 0 },
  kind_counts: { attendance: {}, uir: {}, inspection: {} },
  leaders: { attendance: {}, uir: {}, inspection: {} },
  duty_warnings: [],
  pages: {},
}
const rpc = async (name: string) => ({ data: name === 'non_compliance_view' ? EMPTY_VIEW : name === 'non_compliance_actions' ? {} : null, error: null })

// The viewer is an SA (e-sa) with ZERO own assignments; the client has two stores.
function stub() {
  return {
    from: (table: string) => {
      const data =
        table === 'detachments' ? [
          { id: 'd1', name: 'Store One', clients: { id: 'c-mcdo' } },
          { id: 'd2', name: 'Store Two', clients: { id: 'c-mcdo' } },
        ]
        : table === 'employees' ? [{ id: 'e-sa', user_id: 'u1' }]
        : table === 'detachment_supervisors' ? [
          // an SA of THIS client, and one who only supervises a detachment of ANOTHER client
          { detachment_id: 'd1', employee_id: 'e-mate', employees: { id: 'e-mate', full_name: 'Mate', employee_type: 'sa' } },
          { detachment_id: 'd-other-client', employee_id: 'e-other', employees: { id: 'e-other', full_name: 'Other Client SA', employee_type: 'sa' } },
        ]
        : []
      const result = { data, error: null }
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'then'
          ? (res: (v: unknown) => unknown) => res(result)
          : prop === 'single' ? () => Promise.resolve(result)
          : () => chain,
      })
      return chain
    },
    rpc,
  } as never
}

import { loadNonComplianceData } from '../noncompliance-loader'

const base = {
  userId: 'u1', isAdmin: false, isSA: true,
  clientName: 'McDonalds' as const, clientKind: 'mcdonalds' as const,
  viewerCanOpenInspection: false,
  periodStart: '2026-10-01', periodEnd: '2026-10-31',
}

describe('loadNonComplianceData — headClientIds', () => {
  // R2-F1: the SA dropdown is a read-scope control, so the result says whether THIS viewer may use it (admin tier, or head of this client).
  it("canFilterBySa is true for a head of this client and false for an own-stores SA or a head of another client", async () => {
    expect((await loadNonComplianceData({ supabase: stub(), ...base, headClientIds: ["c-mcdo"] })).canFilterBySa).toBe(true)
    expect((await loadNonComplianceData({ supabase: stub(), ...base, headClientIds: ["c-other"] })).canFilterBySa).toBe(false)
    expect((await loadNonComplianceData({ supabase: stub(), ...base })).canFilterBySa).toBe(false)
    expect((await loadNonComplianceData({ supabase: stub(), ...base, isAdmin: true, isSA: false })).canFilterBySa).toBe(true)
  })

  it('an SA with zero own assignments who heads the client is scoped to the whole client, SA filter null', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base, headClientIds: ['c-mcdo'] })
    expect(res.scopeDetachmentIds).toEqual(['d1', 'd2'])
    expect(res.currentSaFilter).toBeNull()
  })

  it('heading an UNRELATED client leaks nothing', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base, headClientIds: ['c-other'] })
    expect(res.scopeDetachmentIds).toEqual([])
    expect(res.currentSaFilter).toBe('e-sa')
  })

  it('[] and omitted behave exactly as before (own assignments only)', async () => {
    const a = await loadNonComplianceData({ supabase: stub(), ...base, headClientIds: [] })
    const b = await loadNonComplianceData({ supabase: stub(), ...base })
    expect(a.scopeDetachmentIds).toEqual([])
    expect(a.currentSaFilter).toBe('e-sa')
    expect({ s: b.scopeDetachmentIds, f: b.currentSaFilter }).toEqual({ s: a.scopeDetachmentIds, f: a.currentSaFilter })
  })

  it('a head SA passing saFilter = an SA of ANOTHER client stays limited to this client', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base, headClientIds: ['c-mcdo'], saFilter: 'e-other' })
    expect(res.scopeDetachmentIds).toEqual(['d1', 'd2'])
    expect(res.scopeDetachmentIds).not.toContain('d-other-client')
    expect(res.saOptions.map((o) => o.id)).toEqual(['e-mate'])
    expect(res.detachments.map((d) => d.id)).toEqual(['d1', 'd2'])
  })

  it('a head SA passing saFilter = an SA of THIS client narrows to that SA\'s stores (like an elevated viewer)', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base, headClientIds: ['c-mcdo'], saFilter: 'e-mate' })
    expect(res.scopeDetachmentIds).toEqual(['d1'])
    expect(res.currentSaFilter).toBe('e-mate')
  })
})

// Row-scoped RLS (non_compliance_view reads guard_soundoffs / guard_uirs as the viewer): the pages pass isAdmin = the ADMIN
// TIER only, and a supervisor with no SA role is scoped to their own detachment_supervisors stores (every position).
describe('loadNonComplianceData — a supervisor with no SA role is scoped to own stores', () => {
  const sup = { ...base, isSA: false }

  it('covers only the supervisor\'s own stores, never the whole client; no SA filter', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...sup })
    expect(res.scopeDetachmentIds).toEqual(['d1'])
    expect(res.currentSaFilter).toBeNull()
  })

  it('no employee row is an empty scope', async () => {
    // The stub does not filter by login, so serve the employees table empty (the viewer has no employee row).
    const inner = stub() as unknown as { from: (t: string) => unknown; rpc: unknown }
    const noEmployee = {
      from: (t: string) => (t === 'employees' ? { select: () => ({ or: () => Promise.resolve({ data: [], error: null }) }) } : inner.from(t)),
      rpc: inner.rpc,
    } as never
    const res = await loadNonComplianceData({ supabase: noEmployee, ...sup })
    expect(res.scopeDetachmentIds).toEqual([])
  })

  it('the admin tier keeps the whole client', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...sup, isAdmin: true })
    expect(res.scopeDetachmentIds).toEqual(['d1', 'd2'])
  })

  it('a head of THIS client keeps the whole client', async () => {
    const res = await loadNonComplianceData({ supabase: stub(), ...base, headClientIds: ['c-mcdo'] })
    expect(res.scopeDetachmentIds).toEqual(['d1', 'd2'])
  })
})
