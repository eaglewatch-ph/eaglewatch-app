// Head SA home card (Task 10, Codex plan review B3): loadManhourDeviationData honours headClientIds.
import { describe, it, expect } from 'vitest'
import { loadManhourDeviationData } from '../manhour-deviation-loader'

type Row = Record<string, unknown>
type Result = { data: unknown; error: { message: string } | null }

function makeQuery(rows: Row[]) {
  let out = rows
  let from = 0
  let to = Infinity
  const q = {
    select: () => q,
    order: () => q,
    limit: () => q,
    eq: (col: string, v: unknown) => { out = out.filter((r) => r[col] === v); return q },
    // PostgREST .or('user_id.eq.X,linked_user_ids.cs.{X}') -- only the two shapes the loader uses
    or: (expr: string) => {
      const conds = expr.split(',').map((c) => c.split('.'))
      out = out.filter((r) => conds.some(([col, op, ...rest]) => {
        const v = rest.join('.')
        return op === 'eq' ? r[col] === v : Array.isArray(r[col]) && (r[col] as unknown[]).includes(v.replace(/^\{|\}$/g, ''))
      }))
      return q
    },
    in: (col: string, vs: unknown[]) => { out = out.filter((r) => vs.includes(r[col])); return q },
    gte: () => q,
    lte: () => q,
    range: (a: number, b: number) => { from = a; to = b; return q },
    single: async (): Promise<Result> => ({ data: out[0] ?? null, error: null }),
    // PostgREST semantics: >1 row is an error (data null), 0 rows is data null
    maybeSingle: async (): Promise<Result> => (out.length > 1 ? { data: null, error: { message: 'multiple rows' } } : { data: out[0] ?? null, error: null }),
    then: (res: (r: Result) => unknown, rej?: (e: unknown) => unknown) =>
      Promise.resolve({ data: out.slice(from, to === Infinity ? undefined : to + 1), error: null } as Result).then(res, rej),
  }
  return q
}

const TABLES: Record<string, Row[]> = {
  clients: [{ id: 'c-ps', name: 'Planet Sports' }],
  detachments: [
    { id: 'd-1', name: 'Alpha', status: 'operational', batch_id: null, client_id: 'c-ps' },
    { id: 'd-2', name: 'Bravo', status: 'operational', batch_id: null, client_id: 'c-ps' },
  ],
  // The SA viewer (u1 / e-sa) has ZERO own assignments.
  employees: [
    { id: 'e-sa', user_id: 'u1', employee_type: 'sa', full_name: 'Sa One' },
    // e-linked: primary login u-primary, second login u-alias; owns d-1 only.
    { id: 'e-sup', user_id: 'u-sup', employee_type: 'supervisor', full_name: 'Sup One' },
    // u-dup is the primary login of e-dup AND a linked login of e-dup-other: two rows match that one login.
    { id: 'e-dup', user_id: 'u-dup', employee_type: 'supervisor', full_name: 'Dup One' },
    { id: 'e-dup-other', user_id: 'u-dup-other', linked_user_ids: ['u-dup'], employee_type: 'supervisor', full_name: 'Dup Two' },
    { id: 'e-linked', user_id: 'u-primary', linked_user_ids: ['u-alias'], employee_type: 'sa', full_name: 'Sa Linked' },
  ],
  detachment_supervisors: [{ detachment_id: 'd-1', employee_id: 'e-linked' }, { detachment_id: 'd-2', employee_id: 'e-sup' }, { detachment_id: 'd-1', employee_id: 'e-dup' }],
  idof_entries: [],
  payroll_periods: [],
}
const supabase = {
  from: (t: string) => makeQuery(TABLES[t] ?? []),
  rpc: async (): Promise<Result> => ({ data: [], error: null }),
}

const load = (extra: Record<string, unknown> = {}) =>
  loadManhourDeviationData({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    supabase: supabase as any,
    userId: 'u1', isAdmin: false, isSA: true, clientName: 'Planet Sports',
    periodStart: '2026-09-14', periodEnd: '2026-09-20', ...extra,
  })

describe('loadManhourDeviationData — headClientIds', () => {
  it('an SA with zero own assignments who heads the client gets the whole client', async () => {
    const { blocks } = await load({ headClientIds: ['c-ps'] })
    expect(blocks.map((b) => b.name)).toEqual(['Alpha', 'Bravo'])
  })

  it('heading an UNRELATED client leaks nothing', async () => {
    const { blocks } = await load({ headClientIds: ['c-other'] })
    expect(blocks).toEqual([])
  })

  it('[] and omitted behave exactly as before (own assignments only)', async () => {
    expect((await load({ headClientIds: [] })).blocks).toEqual([])
    expect((await load()).blocks).toEqual([])
  })

  it('own scope is alias-aware: an SA signed in on a LINKED login sees their own assignments, not everything', async () => {
    const { blocks } = await load({ userId: 'u-alias' })
    expect(blocks.map((b) => b.name)).toEqual(['Alpha'])
  })

  it('the primary login resolves the same employee', async () => {
    const { blocks } = await load({ userId: 'u-primary' })
    expect(blocks.map((b) => b.name)).toEqual(['Alpha'])
  })

  it('an SA with NO matching employee row sees nothing, never the whole client (fails closed)', async () => {
    const { blocks } = await load({ userId: 'u-nobody' })
    expect(blocks).toEqual([])
  })
})

// Row-scoped RLS (dtr_entries via compute_dtr_shift_sums) shows a supervisor only their own sites' rows, so the page passes
// isAdmin = the ADMIN TIER only and the loader lists just the supervisor's own stores instead of other stores at zero hours.
describe('loadManhourDeviationData — a supervisor with no SA role is scoped to own stores', () => {
  const sup = (extra: Record<string, unknown> = {}) => load({ userId: 'u-sup', isSA: false, ...extra })

  it('lists only the supervisor\'s own stores (any position)', async () => {
    expect((await sup()).blocks.map((b) => b.name)).toEqual(['Bravo'])
  })

  it('no employee row sees nothing, never the whole client', async () => {
    expect((await sup({ userId: 'u-nobody' })).blocks).toEqual([])
  })

  // R2-F2: one login matching two employee rows (primary + a linked alias) resolves to the primary row (employeeForUser), as the
  // other loaders do; the .maybeSingle() it replaced turned PostgREST's multiple-rows error into a silent empty report.
  it('a login matching two employee rows resolves to the primary row', async () => {
    expect((await sup({ userId: 'u-dup' })).blocks.map((b) => b.name)).toEqual(['Alpha'])
  })

  // R2-F2: a failed read is surfaced (thrown), never read as "no stores".
  it.each([['employees'], ['detachment_supervisors']])('a failed %s read throws instead of an empty report', async (table) => {
    const failing = {
      from: (t: string) => {
        if (t !== table) return makeQuery(TABLES[t] ?? [])
        const q: Record<string, unknown> = {}
        for (const m of ['select', 'or', 'eq', 'in', 'order', 'limit', 'range']) q[m] = () => q
        q.maybeSingle = async () => ({ data: null, error: { message: 'boom' } })
        q.then = (res: (r: Result) => unknown) => Promise.resolve({ data: null, error: { message: 'boom' } } as Result).then(res)
        return q
      },
      rpc: async (): Promise<Result> => ({ data: [], error: null }),
    }
    await expect(sup({ supabase: failing })).rejects.toMatchObject({ name: 'ScopeReadError' })
  })

  it('the admin tier keeps the whole client', async () => {
    expect((await sup({ isAdmin: true })).blocks.map((b) => b.name)).toEqual(['Alpha', 'Bravo'])
  })

  it('an SA who also holds supervisor is still scoped (isAdmin is the admin tier, not "supervisor")', async () => {
    expect((await load({ userId: 'u-primary' })).blocks.map((b) => b.name)).toEqual(['Alpha'])
  })
})
