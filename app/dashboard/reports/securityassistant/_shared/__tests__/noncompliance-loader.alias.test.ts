import { describe, it, expect, vi } from 'vitest'

// A second (linked_user_ids) login of an SA must get the same non-compliance scope as the primary login,
// and a login with no SA employee row an EMPTY scope (never the whole client).
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-06' }))
import { loadNonComplianceData } from '../noncompliance-loader'

// An empty but valid view: the loader treats a missing payload as a fatal failure, never as zero rows.
const EMPTY_VIEW = {
  totals: { attendance: 0, uir: 0, inspection: 0 },
  kind_counts: { attendance: {}, uir: {}, inspection: {} },
  leaders: { attendance: {}, uir: {}, inspection: {} },
  duty_warnings: [],
  pages: {},
}
const rpc = async (name: string) => ({ data: name === 'non_compliance_view' ? EMPTY_VIEW : name === 'non_compliance_actions' ? {} : null, error: null })

type Emp = { id: string; user_id: string; linked_user_ids: string[]; employee_type: string }
function stub(employees: Emp[], employeeError: unknown = null) {
  return {
    from: (table: string) => {
      let orExpr = ''
      const eq: Array<[string, unknown]> = []
      const rows = table === 'detachments' ? [
        { id: 'd1', name: 'Store One', clients: { id: 'c-mcdo' } },
        { id: 'd2', name: 'Store Two', clients: { id: 'c-mcdo' } },
      ] : table === 'detachment_supervisors' ? [
        { detachment_id: 'd1', employee_id: 'e-sa', employees: { id: 'e-sa', full_name: 'Me', employee_type: 'sa' } },
      ] : []
      const chain: any = new Proxy({}, {
        get: (_, prop) => {
          if (table === 'employees' && prop === 'or') return (e: string) => { orExpr = e; return chain }
          if (table === 'employees' && prop === 'eq') return (c: string, v: unknown) => { eq.push([c, v]); return chain }
          if (table === 'employees' && prop === 'then') {
            // every match, like an awaited PostgREST list (maybeSingle would error on >1 row)
            return (res: (v: unknown) => unknown) => {
              if (employeeError) return res({ data: null, error: employeeError })
              const login = /user_id\.eq\.([^,]+)/.exec(orExpr)?.[1] ?? ''
              const wantsSa = eq.some(([c, v]) => c === 'employee_type' && v === 'sa')
              const found = employees.filter((e) => (e.user_id === login || e.linked_user_ids.includes(login)) && (!wantsSa || e.employee_type === 'sa'))
              return res({ data: found.map((e) => ({ id: e.id, user_id: e.user_id })), error: null })
            }
          }
          if (prop === 'then') return (res: (v: unknown) => unknown) => res({ data: rows, error: null })
          return () => chain
        },
      })
      return chain
    },
    rpc,
  } as never
}

const SA: Emp = { id: 'e-sa', user_id: 'u1', linked_user_ids: ['u1-linked'], employee_type: 'sa' }
const base = {
  isAdmin: false, isSA: true,
  clientName: 'McDonalds' as const, clientKind: 'mcdonalds' as const,
  viewerCanOpenInspection: false,
  periodStart: '2026-10-01', periodEnd: '2026-10-31',
}

describe('loadNonComplianceData — SA scope is alias-aware', () => {
  it('the linked login gets the same stores as the primary login', async () => {
    const primary = await loadNonComplianceData({ supabase: stub([SA]), ...base, userId: 'u1' })
    const linked = await loadNonComplianceData({ supabase: stub([SA]), ...base, userId: 'u1-linked' })
    expect(primary.scopeDetachmentIds).toEqual(['d1'])
    expect(linked.scopeDetachmentIds).toEqual(['d1'])
    expect(linked.currentSaFilter).toBe('e-sa')
  })
  it('uid is primary on E1 and an alias on E2: E1 wins (old maybeSingle code went fatal on PGRST116)', async () => {
    const e2: Emp = { id: 'e-other', user_id: 'u2', linked_user_ids: ['u1'], employee_type: 'sa' }
    const res = await loadNonComplianceData({ supabase: stub([e2, SA]), ...base, userId: 'u1' })
    expect(res.currentSaFilter).toBe('e-sa')
    expect(res.scopeDetachmentIds).toEqual(['d1'])
    expect(res.loadError).toBeFalsy()
  })
  it('uid is an alias on two employees: ambiguous = empty scope, NOT a fatal load error', async () => {
    const a: Emp = { id: 'ea', user_id: 'ua', linked_user_ids: ['shared'], employee_type: 'sa' }
    const b: Emp = { id: 'eb', user_id: 'ub', linked_user_ids: ['shared'], employee_type: 'sa' }
    const res = await loadNonComplianceData({ supabase: stub([a, b]), ...base, userId: 'shared' })
    expect(res.scopeDetachmentIds).toEqual([])
    expect(res.currentSaFilter).toBeNull()
    expect(res.loadError).toBeFalsy()
  })
  it('a login with no SA employee row sees nothing (empty scope, not the whole client)', async () => {
    const res = await loadNonComplianceData({ supabase: stub([SA]), ...base, userId: 'u-stranger' })
    expect(res.scopeDetachmentIds).toEqual([])
    expect(res.currentSaFilter).toBeNull()
  })
})
