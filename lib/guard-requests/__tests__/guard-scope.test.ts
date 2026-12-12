import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PoolMemberRow } from '@/lib/detachments/pools'

const db = vi.hoisted(() => ({
  TODAY: '2026-10-16',
  employees: [] as Record<string, unknown>[],
  detachments: [] as unknown[],
  error: null as { message: string } | null,
  selects: [] as { table: string; cols: string }[],
  loans: [] as { guard_id: string; movement_type: string; review_status: string; returned_at: string | null; prior_detachment_id: string | null }[],
  loanError: null as { message: string } | null,
  noServiceKey: false,
  poolsThrow: false,
}))

// One fake PostgREST builder for both clients. `serviceRole` decides what guard_movement_reports returns: under the
// SESSION client the supervisor sees NO loans (its only SELECT policy, "gmv: read scoped", admits the filer or a supervisor
// of the row's own detachment_id, so a MAIN supervisor never sees a loan filed from a SUB). Only the service-role client
// returns them, so the borrowed cases below fail if the lookup ever moves back to the session client.
const fakeClient = vi.hoisted(() => (serviceRole: boolean) => ({
  from: (table: string) => {
    const filters: Record<string, unknown> = {}
    const q: Record<string, unknown> = {
      select: (cols: string) => { db.selects.push({ table, cols }); return q },
      eq: (c: string, v: unknown) => { filters[c] = v; return q },
      is: (c: string, v: unknown) => { filters['is:' + c] = v; return q },
      maybeSingle: async () => ({ data: db.employees.find((r) => r.id === filters.id) ?? null, error: db.error }),
      // guard_movement_reports: the open loans of one guard (thenable, like a PostgREST builder).
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve({
        data: db.loanError ? null : !serviceRole ? [] : db.loans.filter((l) =>
          l.guard_id === filters.guard_id
          && l.movement_type === filters.movement_type
          && l.review_status === filters.review_status
          && (filters['is:returned_at'] === null ? l.returned_at === null : true)),
        error: db.loanError,
      }).then(resolve, reject),
    }
    return q
  },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fakeClient(false) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    if (db.noServiceKey) throw new Error('SUPABASE_SERVICE_ROLE_KEY is not set')
    return fakeClient(true)
  },
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => db.TODAY }))
// The REAL groupPools decides who is live; only the DB read is replaced (same row expansion as resolvePools:
// the ids' rows, each one's main, and all of that main's subs).
vi.mock('@/lib/detachments/pools', async () => {
  const actual = await vi.importActual<typeof import('@/lib/detachments/pools')>('@/lib/detachments/pools')
  return {
    ...actual,
    resolvePools: async (_sb: unknown, detIds: string[], today: string) => {
      if (db.poolsThrow) throw new Error('boom')
      const all = db.detachments as PoolMemberRow[]
      const first = all.filter((r) => detIds.includes(r.id))
      const mainIds = new Set(first.map((r) => r.parent_detachment_id ?? r.id))
      const rows = all.filter((r) => mainIds.has(r.id) || (r.parent_detachment_id !== null && mainIds.has(r.parent_detachment_id)))
      return actual.groupPools(rows, today)
    },
  }
})
import { isGuardInScope, isGuardOnRoster } from '../guard-scope'
import { ALL_EMPLOYEE_COLUMNS } from '@/lib/employees/authenticated-columns'

// guard ids must be UUIDs (the scope check refuses anything else before reading); readable names map to stable ones.
const gids: string[] = []
const gid = (name: string) => {
  if (!gids.includes(name)) gids.push(name)
  return `00000000-0000-4000-8000-${String(gids.indexOf(name)).padStart(12, '0')}`
}
const det = (id: string, over: Partial<PoolMemberRow> = {}): PoolMemberRow => ({
  id, name: id, parent_detachment_id: null, status: 'active', end_date: null, ds_count: null, ns_count: null, start_date: null, reliever_ratio: null, ...over,
})
// employees has ONE detachment column. A borrowed guard's home is NOT on the employee row: an applied on_duty_borrowed
// movement moves employees.detachment_id to the borrowing site and keeps the home as prior_detachment_id on the open loan
// (lib/movements/status-transitions.ts planEmployeePatch; the roster's "Borrowed out" rows read it the same way).
const guard = (id: string, current: string | null, over: Record<string, unknown> = {}) => ({ id, detachment_id: current, employee_type: 'guard', status: 'on_duty', ...over })
const loan = (guardId: string, home: string | null, over: Partial<(typeof db.loans)[number]> = {}) => ({
  guard_id: guardId, movement_type: 'on_duty_borrowed', review_status: 'borrowed', returned_at: null, prior_detachment_id: home, ...over,
})

beforeEach(() => {
  db.error = null
  db.loanError = null
  db.noServiceKey = false
  db.selects = []
  db.poolsThrow = false
  db.employees = [
    guard(gid('g-own'), 'A'),
    guard(gid('g-borrowed'), 'X', { status: 'borrowed' }),
    guard(gid('g-stale'), 'X'), // open loan row, but status moved off 'borrowed'
    guard(gid('g-office'), 'A', { employee_type: 'office', status: 'office_staff' }),
    guard(gid('g-returned'), 'X'),
    guard(gid('g-pending'), 'X'),
    guard(gid('g-lent-sub'), 'X', { status: 'borrowed' }),
    guard(gid('g-sub'), 'SUB'),
    guard(gid('g-main'), 'MAIN'),
    guard(gid('g-far'), 'Z'),
    guard(gid('g-term'), 'TERM'),
    guard(gid('g-exp'), 'EXP'),
    guard(gid('g-today'), 'TODAY'),
    guard(gid('g-orphan'), 'KID'),
    guard(gid('g-nodet'), null),
  ]
  db.loans = [
    loan(gid('g-borrowed'), 'A'),
    loan(gid('g-stale'), 'A'),
    loan(gid('g-returned'), 'A', { returned_at: '2026-10-10T00:00:00Z' }),
    loan(gid('g-pending'), 'A', { review_status: 'pending' }),
    loan(gid('g-lent-sub'), 'SUB'),
  ]
  db.detachments = [
    det('A'), det('X'), det('Z'), det('MAIN'),
    det('SUB', { parent_detachment_id: 'MAIN' }),
    det('TERM', { parent_detachment_id: 'MAIN', status: 'terminated' }),
    det('EXP', { parent_detachment_id: 'MAIN', end_date: '2026-10-15' }),
    det('TODAY', { parent_detachment_id: 'MAIN', end_date: db.TODAY }),
    det('DEADMAIN', { end_date: '2026-09-01' }),
    det('KID', { parent_detachment_id: 'DEADMAIN' }),
  ]
})

describe('isGuardInScope', () => {
  it('passes when the current detachment is in scope', async () => { expect(await isGuardInScope(gid('g-own'), ['A'])).toBe(true) })
  it('reads only columns that exist on employees (an unknown column is a PostgREST error, i.e. "not in scope" for everyone)', async () => {
    await isGuardInScope(gid('g-own'), ['Z'])
    const empSelects = db.selects.filter((s) => s.table === 'employees')
    expect(empSelects.length).toBeGreaterThan(0)
    const known = new Set<string>(ALL_EMPLOYEE_COLUMNS)
    for (const { cols } of empSelects) {
      for (const col of cols.split(',').map((c) => c.trim())) expect(known.has(col), col).toBe(true)
    }
  })
  it('passes a borrowed guard through the HOME detachment of the open loan', async () => {
    expect(await isGuardInScope(gid('g-borrowed'), ['A'])).toBe(true)
  })
  it('passes a guard lent out of a sub when the viewer holds the main of that sub (home joins the pool check)', async () => {
    expect(await isGuardInScope(gid('g-lent-sub'), ['MAIN'])).toBe(true)
  })
  it('does not pass through a RETURNED loan or a loan that is not confirmed borrowed', async () => {
    expect(await isGuardInScope(gid('g-returned'), ['A'])).toBe(false)
    expect(await isGuardInScope(gid('g-pending'), ['A'])).toBe(false)
  })
  it('fails closed (and logs) when the service-role key is missing', async () => {
    db.noServiceKey = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await isGuardInScope(gid('g-borrowed'), ['A'])).toBe(false)
    expect(spy).toHaveBeenCalledWith('[guard-scope] loan read failed', expect.objectContaining({ guardId: gid('g-borrowed') }))
    spy.mockRestore()
  })
  it('fails closed on a loan read error, but the direct current-detachment check still passes', async () => {
    db.loanError = { message: 'boom' }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await isGuardInScope(gid('g-borrowed'), ['A'])).toBe(false)
    expect(spy).toHaveBeenCalledWith('[guard-scope] loan read failed', expect.objectContaining({ guardId: gid('g-borrowed') }))
    expect(await isGuardInScope(gid('g-own'), ['A'])).toBe(true)
    spy.mockRestore()
  })
  it('passes a guard in the same LIVE pool both ways: main in scope / guard in a sub, and the reverse', async () => {
    expect(await isGuardInScope(gid('g-sub'), ['MAIN'])).toBe(true)
    expect(await isGuardInScope(gid('g-main'), ['SUB'])).toBe(true)
  })
  it('refuses a TERMINATED child of an in-scope main (the parent link is kept, the pool is not)', async () => {
    expect(await isGuardInScope(gid('g-term'), ['MAIN'])).toBe(false)
  })
  it('refuses an EXPIRED child (end_date before today) of an in-scope main', async () => {
    expect(await isGuardInScope(gid('g-exp'), ['MAIN'])).toBe(false)
  })
  it('keeps a child whose end_date is today live (boundary)', async () => {
    expect(await isGuardInScope(gid('g-today'), ['MAIN'])).toBe(true)
  })
  it('refuses the child of an EXPIRED parent even when that parent is in scope', async () => {
    expect(await isGuardInScope(gid('g-orphan'), ['DEADMAIN'])).toBe(false)
  })
  it('refuses a guard outside the scope and the pools of the scope', async () => {
    expect(await isGuardInScope(gid('g-far'), ['A', 'SUB'])).toBe(false)
  })
  it('refuses an unknown guard, an empty scope, and a guard with no detachment', async () => {
    expect(await isGuardInScope(gid('nobody'), ['A'])).toBe(false)
    expect(await isGuardInScope(gid('g-own'), [])).toBe(false)
    expect(await isGuardInScope(gid('g-nodet'), ['A'])).toBe(false)
  })
  it('fails closed on an employee read error', async () => {
    db.error = { message: 'boom' }
    expect(await isGuardInScope(gid('g-own'), ['A'])).toBe(false)
  })
  it('fails closed when the pool read throws', async () => {
    db.poolsThrow = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await isGuardInScope(gid('g-sub'), ['MAIN'])).toBe(false)
    spy.mockRestore()
  })
})

// FILING a back-to-duty request (lib/movements/submit.ts) must match the roster's rows: own detachment + borrowed-out guards whose
// home is in scope. Catches a supervisor of one sub filing for (and probing the open-request state of) a guard at a sibling sub.
describe('isGuardOnRoster (filing)', () => {
  it('allows a guard at the supervisor\'s own detachment, filed into it', async () => { expect(await isGuardOnRoster(gid('g-own'), ['A'], 'A')).toBe(true) })
  it('allows a borrowed-out guard whose open-loan HOME is in scope and filed into', async () => {
    expect(await isGuardOnRoster(gid('g-borrowed'), ['A'], 'A')).toBe(true)
  })
  // R1-B1: the roster drops a lent-out guard whose status has moved off 'borrowed'.
  it('denies a stale loan: the open loan row is there but the guard status is no longer borrowed', async () => {
    expect(await isGuardOnRoster(gid('g-stale'), ['A'], 'A')).toBe(false)
  })
  // R1-B2: a supervisor of A and B may not file A's guard into B just because both are theirs.
  it('denies a row filed into another supervised detachment than the one the guard is on the roster of', async () => {
    expect(await isGuardOnRoster(gid('g-own'), ['A', 'Z'], 'Z')).toBe(false)
    expect(await isGuardOnRoster(gid('g-own'), ['Z'], 'A')).toBe(false) // a detachment outside the scope
  })
  // R1-B3: the roster lists guard / supervisor / sa only.
  it('denies an office employee at the supervisor\'s detachment', async () => {
    expect(await isGuardOnRoster(gid('g-office'), ['A'], 'A')).toBe(false)
  })
  it('denies a guard in the same live pool at a different detachment, both ways (the details read still admits them)', async () => {
    expect(await isGuardOnRoster(gid('g-sub'), ['MAIN'], 'MAIN')).toBe(false)
    expect(await isGuardOnRoster(gid('g-main'), ['SUB'], 'SUB')).toBe(false)
    expect(await isGuardInScope(gid('g-sub'), ['MAIN'])).toBe(true)
  })
  it('denies a guard lent out of a sub when only the main is in scope (home is not in scope itself)', async () => {
    expect(await isGuardOnRoster(gid('g-lent-sub'), ['MAIN'], 'MAIN')).toBe(false)
  })
})

// Catches free text from a crafted request (a name, a staff code, empty) reaching the server log through the failed employee read.
describe('a guard id that is not a UUID', () => {
  it.each(['Juan Dela Cruz', 'EW-1234', ''])('is refused for both checks with no read and no log: %j', async (bad) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await isGuardInScope(bad, ['A'])).toBe(false)
    expect(await isGuardOnRoster(bad, ['A'], 'A')).toBe(false)
    expect(db.selects).toEqual([])
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
})
