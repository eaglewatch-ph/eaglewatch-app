// The admin single-field amendment (amendDAR) moving a signed line onto a guard another site already counts: the refusal must reach the
// office list as via=admin_amend, in plain words.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  updateResults: [] as Array<{ data: unknown; error: unknown }>,
  updates: 0,
  claims: [] as unknown[],
  heldElsewhere: [] as unknown[],
  recorded: [] as Array<Record<string, unknown>>,
  pending: [] as string[],
  pendingCalls: [] as Array<Record<string, unknown>>,
}))

const ROW = {
  id: 'e1', detachment_id: 'det-b', work_date: '2026-10-03', post_id: 'p1', shift: 'DS', guard_id: 'g0', status_code: 'present',
  time_in: '2026-10-03T00:00:00.000Z', time_out: '2026-10-03T12:00:00.000Z', updated_at: 't0', draft_or_submitted: 'submitted',
}

function chain(rows: unknown, single: unknown): Record<string, unknown> {
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'neq', 'not']) c[m] = () => c
  c.maybeSingle = async () => ({ data: single, error: null })
  c.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(res)
  return c
}
const session = {
  auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
  from: (t: string) => {
    if (t !== 'dar_entries') return chain([], null)
    const c = chain([], ROW)
    c.update = () => {
      h.updates += 1
      const u: Record<string, unknown> = {}
      u.eq = () => u
      u.select = () => u
      u.single = async () => h.updateResults.shift() ?? { data: { id: 'e1' }, error: null }
      return u
    }
    return c
  },
}
const admin = {
  from: (t: string) => {
    if (t === 'dar_payroll_claims') return chain(h.claims, null)
    if (t === 'dar_entries') return chain(h.heldElsewhere, null)
    if (t === 'dar_status_codes') return chain([{ code: 'present' }], null)
    if (t === 'employees') return chain([{ id: 'g1', full_name: 'Sefose, Tizuse C.' }], null)
    return chain([], null)
  },
  rpc: async (n: string, args: Record<string, unknown>) => {
    if (n === 'dar_pending_claim_moves') { h.pendingCalls.push(args); return { data: h.pending, error: null } }
    if (n === 'dar_report_closed_holds') return { data: [], error: null }   // the post-save hold lookup is not a clash record
    h.recorded.push(args)
    return { data: [{ clash_id: 'c1', is_new: true }], error: null }
  },
}

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn().mockResolvedValue({ ok: true }) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => session }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin, hasAdminClient: () => true }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: new Proxy({}, { get: () => new Proxy({}, { get: () => 'audit.action' }) }),
}))
vi.mock('@/lib/notifications/facts-lookup', () => ({ lookupEmployeeName: vi.fn(), lookupDetachmentName: vi.fn() }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/notifications/facts', () => ({ factsToPayload: () => ({}) }))
vi.mock('@/lib/notifications/coverage-snapshot', () => ({ coverageSnapshot: vi.fn() }))
vi.mock('@/lib/dar/submit-core', () => ({ performDarSubmit: vi.fn(), buildRows: () => [], resolveEmployeeId: vi.fn(), buildDarGrammarSaved: vi.fn() }))
vi.mock('@/lib/dar/schedule-plan', () => ({ loadSchedulePlan: vi.fn().mockResolvedValue(null), isFromSchedule: () => false }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/ai-grammar/record-filing', () => ({ recordFilingBestEffort: vi.fn(), darRef: () => 'ref' }))
vi.mock('@/lib/reports/filing-gates', () => ({ gateDarAdmin: vi.fn() }))

import { amendDAR } from '../actions'

const REFUSAL = { code: '23505', message: 'duplicate key value violates unique constraint "dar_payroll_claims_guard_day_key"' }
const amendGuard = { darEntryId: 'e1', field: 'guard_id', newValue: 'g1', reason: 'wrong guard', expectedUpdatedAt: 't0' }

beforeEach(() => { h.updateResults = []; h.updates = 0; h.claims = []; h.heldElsewhere = []; h.recorded = []; h.pending = []; h.pendingCalls = [] })

describe('amendDAR — a second site claiming a guard-day', () => {
  // FAILS IF the admin path does not read the database's refusal: the admin gets the generic "already saved by someone else".
  it('a database refusal records the clash as via=admin_amend and says the office has been told', async () => {
    h.updateResults = [{ data: null, error: REFUSAL }]
    h.claims = [{ guard_id: 'g1', detachment_id: 'det-a', post_id: 'p1', shift: 'NS' }]
    const res = await amendDAR(amendGuard)
    expect(res).toMatchObject({ error: expect.stringContaining('The office has been told.') })
    expect(h.recorded).toHaveLength(1)
    expect(h.recorded[0]).toMatchObject({
      p_guard: 'g1', p_attempt_detachment: 'det-b', p_attempt_post: 'p1', p_attempt_shift: 'DS', p_attempt_status: 'present',
      p_attempted_by: 'admin-1', p_attempted_via: 'admin_amend',
    })
  })

  // FAILS IF a status change that makes an existing guard line claim payroll (e.g. BORROWED -> present) is not caught: only guard edits were policed.
  it('a refusal on a status change (the guard stays) is recorded for the row\'s own guard', async () => {
    h.updateResults = [{ data: null, error: REFUSAL }]
    h.claims = [{ guard_id: 'g0', detachment_id: 'det-a', post_id: 'p1', shift: 'NS' }]
    const res = await amendDAR({ ...amendGuard, field: 'status_code', newValue: 'present' })
    expect(res).toMatchObject({ error: expect.stringContaining('The office has been told.') })
    expect(h.recorded).toMatchObject([{ p_guard: 'g0', p_attempted_via: 'admin_amend' }])
  })

  // FAILS IF a deadlock loser is shown an error although repeating the rolled-back amendment would succeed.
  it('a deadlock (40P01) once, then success: amended on the single retry', async () => {
    h.updateResults = [{ data: null, error: { code: '40P01', message: 'deadlock detected' } }]
    const res = await amendDAR({ ...amendGuard, field: 'notes', newValue: 'x' })
    expect(res).toEqual({ ok: true })
    expect(h.updates).toBe(2)
  })

  it('a deadlock three times: 3 tries in all, then the plain try-again copy', async () => {
    const dl = { data: null, error: { code: '40P01', message: 'deadlock detected' } }
    h.updateResults = [dl, dl, dl]
    const res = await amendDAR({ ...amendGuard, field: 'notes', newValue: 'x' })
    expect(h.updates).toBe(3)
    expect(res).toEqual({ error: 'Another save was running at the same moment. Please try again.' })
  })

  // FAILS IF the admin amend still blocks B's guard while the office's Count at B decision waits for B's line.
  it('a guard with a pending move TO this site passes the amend pre-check and the update runs', async () => {
    h.heldElsewhere = [{ guard_id: 'g1', detachment_id: 'det-a', post_id: 'p9', shift: 'NS', post_name_at_submit: 'Gate 2', detachments: { name: 'Ayala North Exchange' } }]
    h.pending = ['g1']
    const res = await amendDAR(amendGuard)
    expect(res).toEqual({ ok: true })
    expect(h.updates).toBe(1)
    expect(h.pendingCalls).toEqual([{ p_detachment: 'det-b', p_date: '2026-10-03', p_guards: ['g1'] }])
    expect(h.recorded).toHaveLength(0)
  })

  // FAILS IF the admin is told to "call the office" (they ARE the office) instead of where Allow the move is.
  it('EWT04 on the amend names the Allow button for an admin', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.updateResults = [{ data: null, error: { code: 'EWT04', message: 'm', details: JSON.stringify({ guard_name: 'Tizuse Sefose', closed_site_name: 'Site A', work_date: '2026-10-03', clash_id: 'c1' }) } }]
    expect(await amendDAR(amendGuard)).toEqual({ error: expect.stringContaining('Press Allow the move on Guards on two reports') })
  })
})
