// The supervisor card (saveDarEntry) amending a signed row onto a guard another site already counts: the database refuses
// (dar_payroll_claims) and the refusal must reach the office list as via=card, in plain words, never as the raw database error.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  rpcResults: [] as Array<{ data: unknown; error: unknown }>,
  rpcCalls: [] as string[],
  claims: [] as unknown[],
  claimsError: null as unknown,
  recorded: [] as Array<Record<string, unknown>>,
  heldElsewhere: [] as unknown[],
  pending: [] as string[],
  pendingCalls: [] as Array<Record<string, unknown>>,
  heldRows: [] as unknown[],
  heldCalls: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/dar-scope', () => ({ requireSupervisorCoverageOrAdmin: vi.fn(async () => ({ userId: 'user-1', role: 'supervisor' })) }))
vi.mock('@/lib/dtr-scope', () => ({ periodLockState: vi.fn(async () => 'open'), periodLockMessage: () => null }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn(() => ({ message: 'slow down' })) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => {}), AUDIT_ACTIONS: { dar: { amend: 'dar.amend', entry_saved: 'dar.entry_saved' } } }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: vi.fn(async () => {}) }))

// Every table read answers from a small map; the service-role client is the same shape plus rpc recording.
function chain(rows: unknown, single: unknown, error: unknown = null): Record<string, unknown> {
  const c: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'in', 'neq', 'not']) c[m] = () => c
  c.maybeSingle = async () => ({ data: single, error: null })
  c.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: error ? null : rows, error }).then(res)
  return c
}
const admin = {
  from: (t: string) => {
    if (t === 'dar_payroll_claims') return chain(h.claims, null, h.claimsError)
    if (t === 'dar_entries') return chain(h.heldElsewhere, null)
    if (t === 'dar_status_codes') return chain([{ code: 'present' }], null)
    if (t === 'employees') return chain([{ id: '11111111-1111-4111-8111-111111111111', full_name: 'Sefose, Tizuse C.' }], null)
    return chain([], null)
  },
  rpc: async (n: string, args: Record<string, unknown>) => {
    if (n === 'dar_pending_claim_moves') { h.pendingCalls.push(args); return { data: h.pending, error: null } }
    if (n === 'dar_report_closed_holds') { h.heldCalls.push(args); return { data: h.heldRows, error: null } }
    h.recorded.push(args)
    return { data: [{ clash_id: 'c1', is_new: true }], error: null }
  },
}
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin, hasAdminClient: () => true }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => chain([], t === 'dar_entries'
      ? { id: 'line-1', guard_id: 'g0', status_code: 'present', draft_or_submitted: 'submitted', signed_at: 't' }   // the row being amended is already signed
      : null),
    rpc: async (name: string) => { h.rpcCalls.push(name); return h.rpcResults.shift() ?? { data: null, error: null } },
  }),
}))

import { saveDarEntry } from '../save-entry'

const REFUSAL = { code: '23505', message: 'duplicate key value violates unique constraint "dar_payroll_claims_guard_day_key"' }
const SAVED = { data: [{ conflict: false, updated_at: '2026-10-09T00:00:00Z', is_late: false }], error: null }
const input = {
  detachmentId: 'det-b', workDate: '2026-10-03', postId: 'p1', shift: 'DS' as const, guardId: '11111111-1111-4111-8111-111111111111', statusCode: 'present',
  timeIn: '2026-10-03T08:00:00+08:00', timeOut: '2026-10-03T20:00:00+08:00', clientUpdatedAt: 't0',
}

beforeEach(() => {
  h.rpcResults = []; h.rpcCalls = []; h.claims = []; h.claimsError = null; h.recorded = []; h.heldElsewhere = []; h.pending = []; h.pendingCalls = []; h.heldRows = []; h.heldCalls = []
})

describe('saveDarEntry — a second site claiming a guard-day', () => {
  // FAILS IF an amendment the office is holding (closed payroll at another site) is saved as a plain success: the supervisor is never told the guard is not paid here.
  it('an amendment that was held returns held, asked for the line just written only', async () => {
    h.rpcResults = [SAVED]
    h.heldRows = [{ hold_id: 'x', guard_id: '11111111-1111-4111-8111-111111111111', guard_name: 'Tizuse Sefose', a_detachment_name: 'Site A', state: 'held' }]
    const res = await saveDarEntry(input)
    expect(res).toMatchObject({ ok: true, held: [{ guardId: '11111111-1111-4111-8111-111111111111', closedSiteName: 'Site A' }] })
    expect(h.heldCalls).toEqual([{ p_detachment: 'det-b', p_date: '2026-10-03', p_entry_ids: ['line-1'] }])
  })

  // FAILS IF the card path does not read the database's refusal: the supervisor gets the generic "already saved by someone else".
  it('a database refusal on the card records the clash as via=card and says the office has been told', async () => {
    h.rpcResults = [{ data: null, error: REFUSAL }]
    h.claims = [{ guard_id: '11111111-1111-4111-8111-111111111111', detachment_id: 'det-a', post_id: 'p1', shift: 'NS' }]
    const res = await saveDarEntry(input)
    expect(res).toMatchObject({ error: expect.stringContaining('The office has been told.') })
    expect(h.recorded).toHaveLength(1)
    expect(h.recorded[0]).toMatchObject({
      p_guard: '11111111-1111-4111-8111-111111111111', p_attempt_detachment: 'det-b', p_attempt_post: 'p1', p_attempt_shift: 'DS', p_attempt_status: 'present',
      p_attempted_by: 'user-1', p_attempted_via: 'card',
    })
  })

  // FAILS IF the holder read failing still records, or leaks the raw error.
  it('a refusal whose holder lookup fails shows the lookup-failed copy and records nothing', async () => {
    h.rpcResults = [{ data: null, error: REFUSAL }]
    h.claimsError = { code: '57014', message: 'timeout' }
    const res = await saveDarEntry(input)
    expect(res).toEqual({ error: "Another site's report already counts one of these guards for this day. Try again in a minute, or call the office." })
    expect(h.recorded).toHaveLength(0)
  })

  // FAILS IF the pre-check refusal (the claim is visible before the write) skips the office list.
  it('the pre-check refusal also records via=card and never calls the save RPC', async () => {
    h.heldElsewhere = [{ guard_id: '11111111-1111-4111-8111-111111111111', detachment_id: 'det-a', post_id: 'p9', shift: 'NS', post_name_at_submit: 'Gate 2', detachments: { name: 'Ayala North Exchange' } }]
    const res = await saveDarEntry(input)
    expect(res).toMatchObject({ error: expect.stringContaining('Ayala North Exchange') })
    expect(h.recorded).toMatchObject([{ p_attempted_via: 'card', p_guard: '11111111-1111-4111-8111-111111111111' }])
    expect(h.rpcCalls).toHaveLength(0)
  })

  // FAILS IF a deadlock loser is shown an error although repeating the rolled-back save would succeed.
  it('a deadlock (40P01) once, then success: saved on the single retry', async () => {
    h.rpcResults = [{ data: null, error: { code: '40P01', message: 'deadlock detected' } }, SAVED]
    const res = await saveDarEntry(input)
    expect(res).toMatchObject({ ok: true })
    expect(h.rpcCalls).toEqual(['dar_save_entry_locked', 'dar_save_entry_locked'])
  })

  it('a deadlock three times: 3 tries in all, then the plain try-again copy', async () => {
    const dl = { data: null, error: { code: '40P01', message: 'deadlock detected' } }
    h.rpcResults = [dl, dl, dl]
    const res = await saveDarEntry(input)
    expect(h.rpcCalls).toHaveLength(3)
    expect(res).toEqual({ error: 'Another save was running at the same moment. Please try again.' })
  })

  // FAILS IF the card still refuses B's supervisor while the office's decision waits for B's line: the database could never move the hours.
  it('a guard with a pending move TO this site passes the pre-check and the save RPC runs', async () => {
    h.heldElsewhere = [{ guard_id: '11111111-1111-4111-8111-111111111111', detachment_id: 'det-a', post_id: 'p9', shift: 'NS', post_name_at_submit: 'Gate 2', detachments: { name: 'Ayala North Exchange' } }]
    h.pending = ['11111111-1111-4111-8111-111111111111']
    h.rpcResults = [SAVED]
    const res = await saveDarEntry(input)
    expect(res).toMatchObject({ ok: true })
    expect(h.pendingCalls).toEqual([{ p_detachment: 'det-b', p_date: '2026-10-03', p_guards: ['11111111-1111-4111-8111-111111111111'] }])
    expect(h.rpcCalls).toEqual(['dar_save_entry_locked'])
    expect(h.recorded).toHaveLength(0)
  })

  // FAILS IF the card shows the move refusals as the generic copy: the supervisor cannot tell a closed payroll from a failure.
  it('EWT04 and EWT05 from the save show their own copy', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rpcResults = [{ data: null, error: { code: 'EWT04', message: 'm', details: JSON.stringify({ guard_name: 'Tizuse Sefose', closed_site_name: 'Site A', work_date: '2026-10-03', clash_id: 'c1' }) } }]
    expect(await saveDarEntry(input)).toMatchObject({ error: expect.stringContaining("Site A's payroll for that day is closed") })
    h.rpcResults = [{ data: null, error: { code: 'EWT05', message: 'm', details: JSON.stringify({ guard_name: 'Tizuse Sefose', holder_site_name: 'Site A', work_date: '2026-10-03', needs: 'time_out' }) } }]
    expect(await saveDarEntry(input)).toMatchObject({ error: expect.stringContaining("Enter Tizuse Sefose's time out") })
  })
})
