import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  roles: ['admin'] as string[], supIds: [] as string[], saAccess: false, saDetachment: 'd1',
  rpc: vi.fn(), adminCreated: 0,
  // is_active_user() through the CALLER client, and the one object createAdminClient hands out
  active: { data: true, error: null } as { data: unknown; error: unknown }, adminClient: null as unknown,
  // the roster row removeAddedGuard reads (null = not found), and every write the CALLER client recorded
  row: { detachment_id: 'd1', period_end: '2026-10-15' } as { detachment_id: string; period_end: string } | null,
  writes: [] as string[], userRpcs: [] as string[],
  darRefusal: null as string | null, darGuard: vi.fn(),
  // the detachments row addGuardToDmc reads for the served-in-period guard (null = not found), its closures, and a read error
  det: { id: 'd1', status: 'operational', end_date: null } as { id: string; status: string; end_date: string | null } | null,
  closures: [] as Array<{ detachment_id: string; closed_from: string; closed_to: string }>, detError: null as { message: string } | null,
  // what the roster delete resolves to (supabase-js resolves { error, status }), the two throw switches
  // (roles read = BEFORE the write is issued; delete = the write itself), and the Sentry spy
  deleteResult: { error: null, status: 204 } as { error: null | { code?: string; message: string }; status: number },
  rolesThrow: null as unknown, deleteThrow: null as unknown,
  // is_active_user() REJECTS (network) instead of resolving
  activeThrows: false,
  breadcrumb: vi.fn(),
}))
function callerClient() {
  const makeQ = (table: string) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const q: any = {
      select: () => q, eq: () => q, or: () => q, limit: () => q, in: () => q, order: () => q,
      // loadClosedPeriods pages detachment_closures: one short page ends the loop
      range: async () => ({ data: h.closures, error: null, status: 200 }),
      upsert: () => { h.writes.push('upsert'); return Promise.resolve({ error: null }) },
      delete: () => { h.writes.push('delete'); return { eq: async () => { if (h.deleteThrow) throw h.deleteThrow; return h.deleteResult } } },
      single: async () => { if (h.rolesThrow) throw h.rolesThrow; return { data: { status: 'active', roles: h.roles }, error: null } },
      maybeSingle: async () => table === 'dmc_added_guards'
        ? { data: h.row, error: null }
        : table === 'detachments'
        ? { data: h.det, error: h.detError }
        : { data: h.saAccess ? { id: 'sa-emp' } : null, error: null },
      // the SA employee lookup (employeeForUser) is awaited as a list; the assignments read is too
      then: (res: (v: unknown) => unknown) => Promise.resolve({
        data: table === 'employees'
          ? (h.saAccess ? [{ id: 'sa-emp', user_id: 'u1' }] : [])
          : (h.saAccess ? [{ store_id: 's1', stores: { detachment_id: h.saDetachment } }] : []),
        error: null,
      }).then(res),
    }
    return q
  }
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) }, from: (table: string) => makeQ(table),
    rpc: vi.fn(async (name: string) => { h.userRpcs.push(name); if (h.activeThrows) throw new Error('net'); return h.active }),
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => callerClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { h.adminCreated += 1; h.adminClient = { rpc: h.rpc }; return h.adminClient } }))
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: (...a: unknown[]) => h.breadcrumb(...a) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/dmc/dar-site-guard', () => ({ darWholePeriodRefusal: (...a: unknown[]) => { h.darGuard(...a); return Promise.resolve(h.darRefusal) } }))
vi.mock('@/lib/dtr-scope', async (orig) => ({
  periodLockMessage: (await orig<typeof import('@/lib/dtr-scope')>()).periodLockMessage,
  periodLockState: vi.fn(async () => 'open'),
  getSaActionableDetachmentIds: vi.fn(async () => h.supIds),
}))

import { addFreeTextGuardToDmc, addGuardToDmc, removeAddedGuard } from '@/lib/dmc-add-guard'
import { GUARD_HISTORY_CHECKS, GUARD_HISTORY_PAIRS } from '@/lib/dmc/placeholder-history'
import { periodLockState, getSaActionableDetachmentIds } from '@/lib/dtr-scope'

const D = 'd1'
const input = (displayName = 'Juan Dela Cruz') => ({ detachmentId: D, displayName, periodStart: '2026-10-01', periodEnd: '2026-10-15' })
beforeEach(() => {
  vi.clearAllMocks(); h.roles = ['admin']; h.supIds = []; h.saAccess = false; h.saDetachment = 'd1'; h.adminCreated = 0
  h.row = { detachment_id: D, period_end: '2026-10-15' }; h.writes = []
  h.det = { id: D, status: 'operational', end_date: null }; h.closures = []; h.detError = null
  h.active = { data: true, error: null }; h.userRpcs = []; h.adminClient = null
  h.darRefusal = null; h.darGuard.mockClear()
  h.deleteResult = { error: null, status: 204 }; h.rolesThrow = null; h.deleteThrow = null; h.activeThrows = false
  vi.mocked(periodLockState).mockResolvedValue('open')
  h.rpc.mockResolvedValue({ data: [{ guard_id: 'g1', outcome: 'inserted' }], error: null })
})

describe('addFreeTextGuardToDmc — one RPC call', () => {
  it('calls the claim RPC once with the inventory, the caller as added_by and the trimmed name', async () => {
    expect(await addFreeTextGuardToDmc(input('  Juan Dela Cruz '))).toEqual({ success: true })
    expect(h.rpc).toHaveBeenCalledTimes(1)
    expect(h.rpc).toHaveBeenCalledWith('dmc_claim_free_text_placeholder', {
      p_detachment_id: D, p_display_name: 'Juan Dela Cruz', p_period_start: '2026-10-01', p_period_end: '2026-10-15',
      p_added_by: 'u1', p_history: GUARD_HISTORY_PAIRS,
    })
  })
  it.each(['reused', 'inserted'])('outcome %s → success', async (outcome) => {
    h.rpc.mockResolvedValue({ data: [{ guard_id: 'g1', outcome }], error: null })
    expect(await addFreeTextGuardToDmc(input())).toEqual({ success: true })
  })
  it('already_on_dmc → success + alreadyOnDmc', async () => {
    h.rpc.mockResolvedValue({ data: [{ guard_id: 'g1', outcome: 'already_on_dmc' }], error: null })
    expect(await addFreeTextGuardToDmc(input())).toEqual({ success: true, alreadyOnDmc: true })
  })
  it('an RPC error → fixed message + partial (the client repaints; a retry is idempotent), raw text never shown', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'boom-raw', code: 'XX000' } })
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'Could not add the guard right now — try again.', partial: true })
  })
  it('a rejected RPC → same', async () => {
    h.rpc.mockRejectedValue(new Error('network-drop-xyz'))
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'Could not add the guard right now — try again.', partial: true })
  })
  it('a 22023 (empty name / bad pair) is a definite refusal: no partial', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'empty name', code: '22023' } })
    expect(await addFreeTextGuardToDmc(input('ab'))).toEqual({ error: 'Could not add the guard right now — try again.' })
  })
  it('B11: the RPC refusing a period the store did not serve (P0001, the CLOSED_BEFORE_PERIOD text) -> that sentence, a definite refusal (no partial)', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'This store closed before this period.', code: 'P0001' } })
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'This store closed before this period.' })
  })
  it('B11: any OTHER P0001 text, and an unknown store (23503), keep the generic answer; raw text is never shown', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'some other raise raw-text', code: 'P0001' } })
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'Could not add the guard right now — try again.', partial: true })
    h.rpc.mockResolvedValue({ data: null, error: { message: 'fk raw-text', code: '23503' } })
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'Could not add the guard right now — try again.', partial: true })
  })
  it('names shorter than 2 characters never reach the RPC', async () => {
    expect((await addFreeTextGuardToDmc(input(' a '))).error).toBe('Name must be at least 2 characters.')
    expect(h.rpc).not.toHaveBeenCalled()
  })
})

describe('addFreeTextGuardToDmc — scope (SA and supervisor), before any service-role call', () => {
  it('SA in scope → RPC', async () => { h.roles = ['sa']; h.saAccess = true; expect(await addFreeTextGuardToDmc(input())).toEqual({ success: true }) })
  it('an SA-only user is checked from their stores AND the actionable (own + head-client) scope', async () => {
    h.roles = ['sa']; h.saAccess = true
    await addFreeTextGuardToDmc(input())
    expect(getSaActionableDetachmentIds).toHaveBeenCalledWith(expect.anything(), 'u1', false)
  })
  it('SA assigned only to a store in ANOTHER detachment → refused, no service-role client', async () => {
    h.roles = ['sa']; h.saAccess = true; h.saDetachment = 'other'
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'You are not assigned to a store in this detachment.' })
    expect(h.adminCreated).toBe(0)
  })
  it('supervisor + SA: either leg grants scope, and the refusal uses the supervisor wording', async () => {
    h.roles = ['supervisor', 'sa']; h.supIds = ['other']; h.saAccess = true
    expect(await addFreeTextGuardToDmc(input())).toEqual({ success: true })
    h.saAccess = false
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'You are not assigned to this detachment.' })
  })
  it('SA out of scope → refused, no service-role client', async () => {
    h.roles = ['sa']
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'You are not assigned to a store in this detachment.' })
    expect(h.adminCreated).toBe(0)
  })
  it('supervisor out of scope → refused, no service-role client', async () => {
    h.roles = ['supervisor']; h.supIds = ['other']
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'You are not assigned to this detachment.' })
    expect(h.adminCreated).toBe(0)
  })
  it('supervisor in scope → RPC', async () => {
    h.roles = ['supervisor']; h.supIds = [D]
    expect(await addFreeTextGuardToDmc(input())).toEqual({ success: true })
    expect(getSaActionableDetachmentIds).toHaveBeenCalledWith(expect.anything(), 'u1', false)
  })
  it('admin skips the scope lookup', async () => {
    h.roles = ['admin', 'supervisor']; await addFreeTextGuardToDmc(input())
    expect(getSaActionableDetachmentIds).not.toHaveBeenCalled()
  })
  it('a role outside admin / supervisor / sa is Forbidden, no service-role client', async () => {
    h.roles = ['guard']
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'Forbidden.' })
    expect(h.adminCreated).toBe(0)
  })
  it('closed period → refused, no claim RPC', async () => {
    vi.mocked(periodLockState).mockResolvedValueOnce('closed')
    expect((await addFreeTextGuardToDmc(input())).error).toMatch(/Payroll period is closed/)
    expect(h.rpc).not.toHaveBeenCalled()
  })
})

describe('addFreeTextGuardToDmc — the service-role write is gated like the RLS it bypasses', () => {
  it('an inactive account (roles still present) → refused, no service-role client, no RPC', async () => {
    h.active = { data: false, error: null }
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'Your account is not active.' })
    expect(h.adminCreated).toBe(0)
    expect(h.rpc).not.toHaveBeenCalled()
  })
  const UNAVAILABLE = { error: "Couldn't check your account — try again." }
  it('an is_active_user error → fails CLOSED with the retry sentence (not "not active"), no service-role client', async () => {
    h.active = { data: true, error: { message: 'boom' } }
    expect(await addFreeTextGuardToDmc(input())).toEqual(UNAVAILABLE)
    expect(h.adminCreated).toBe(0)
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.breadcrumb).toHaveBeenCalledWith(expect.objectContaining({ category: 'account-check', message: 'unavailable' }))
  })
  it('a REJECTED is_active_user call → the same retry sentence, nothing written', async () => {
    h.activeThrows = true
    expect(await addFreeTextGuardToDmc(input())).toEqual(UNAVAILABLE)
    expect(h.adminCreated).toBe(0)
  })
  it('an inactive account still reads "not active" and leaves no breadcrumb', async () => {
    h.active = { data: false, error: null }
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'Your account is not active.' })
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })
  it('the activity check goes through the CALLER client (is_active_user), once', async () => {
    await addFreeTextGuardToDmc(input())
    expect(h.userRpcs).toEqual(['is_active_user'])
  })
  it('an inactive account is refused before the scope lookup (no reads for a dead account)', async () => {
    h.active = { data: false, error: null }; h.roles = ['supervisor']; h.supIds = [D]
    await addFreeTextGuardToDmc(input())
    expect(getSaActionableDetachmentIds).not.toHaveBeenCalled()
  })
  it('the period lock is read with the ADMIN client (RLS must not hide a closed period)', async () => {
    await addFreeTextGuardToDmc(input())
    expect(periodLockState).toHaveBeenCalledWith(h.adminClient, D, '2026-10-15')
  })
  it('an unreadable period lock → refused (fails CLOSED), no claim RPC', async () => {
    vi.mocked(periodLockState).mockResolvedValueOnce('unknown')
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'Could not confirm the payroll period is open — try again.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('an open period → proceeds to the claim RPC', async () => {
    expect(await addFreeTextGuardToDmc(input())).toEqual({ success: true })
    expect(h.rpc).toHaveBeenCalledTimes(1)
  })
})

describe('the admin tier (super_admin / department_manager WITHOUT the injected admin bit) passes the role gate with scope all', () => {
  it.each([['super_admin'], ['department_manager'], ['admin']])('%s: all three roster actions pass, no scope lookup', async (role) => {
    h.roles = [role]
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ success: true })
    expect(await removeAddedGuard('row-1')).toEqual({ success: true })
    expect(await addFreeTextGuardToDmc(input())).toEqual({ success: true })
    expect(h.writes).toEqual(['upsert', 'delete'])
    expect(getSaActionableDetachmentIds).not.toHaveBeenCalled()
  })
  it('a guard is still Forbidden on every roster action, nothing written, no service-role client', async () => {
    h.roles = ['guard']
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: 'Forbidden.' })
    expect(await removeAddedGuard('row-1')).toEqual({ error: 'Forbidden.' })
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'Forbidden.' })
    expect(h.writes).toEqual([])
    expect(h.adminCreated).toBe(0)
  })
})

describe('sibling actions — supervisor scope', () => {
  it('addGuardToDmc: supervisor out of scope → refused, no write', async () => {
    h.roles = ['supervisor']; h.supIds = ['other']
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: 'You are not assigned to this detachment.' })
    expect(h.writes).toEqual([])
  })
  it('addGuardToDmc: supervisor in scope → the roster row is written', async () => {
    h.roles = ['supervisor']; h.supIds = [D]
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ success: true })
    expect(h.writes).toEqual(['upsert'])
  })
  it('addGuardToDmc: SA out of scope → refused, no write', async () => {
    h.roles = ['sa']
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: 'You are not assigned to a store in this detachment.' })
    expect(h.writes).toEqual([])
  })
  it('removeAddedGuard: supervisor out of scope → refused, no write', async () => {
    h.roles = ['supervisor']; h.supIds = ['other']
    expect(await removeAddedGuard('row-1')).toEqual({ error: 'You are not assigned to this detachment.' })
    expect(h.writes).toEqual([])
  })
  it('removeAddedGuard: supervisor in scope → the row is deleted', async () => {
    h.roles = ['supervisor']; h.supIds = [D]
    expect(await removeAddedGuard('row-1')).toEqual({ success: true })
    expect(h.writes).toEqual(['delete'])
  })
  it('removeAddedGuard: SA out of scope → refused, no write', async () => {
    h.roles = ['sa']
    expect(await removeAddedGuard('row-1')).toEqual({ error: 'You are not assigned to a store in this detachment.' })
    expect(h.writes).toEqual([])
  })
  it('addGuardToDmc: closed period → refused with the closed wording, no write (even for admin)', async () => {
    vi.mocked(periodLockState).mockResolvedValueOnce('closed')
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: 'Payroll period is closed — cannot add a guard to a locked DMC.' })
    expect(h.writes).toEqual([])
  })
  it('addGuardToDmc: unreadable period lock → refused (fails CLOSED) with the try-again wording, no write', async () => {
    vi.mocked(periodLockState).mockResolvedValueOnce('unknown')
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: "Couldn't check the payroll period — try again." })
    expect(h.writes).toEqual([])
  })
  it('removeAddedGuard: closed period → refused with the closed wording, no delete', async () => {
    vi.mocked(periodLockState).mockResolvedValueOnce('closed')
    expect(await removeAddedGuard('row-1')).toEqual({ error: 'Payroll period is closed — cannot remove a guard from a locked DMC.' })
    expect(h.writes).toEqual([])
  })
  it('removeAddedGuard: unreadable period lock → refused (fails CLOSED) with the try-again wording, no delete', async () => {
    vi.mocked(periodLockState).mockResolvedValueOnce('unknown')
    expect(await removeAddedGuard('row-1')).toEqual({ error: "Couldn't check the payroll period — try again." })
    expect(h.writes).toEqual([])
  })
  it('removeAddedGuard: a row that does not exist is Not found, no write', async () => {
    h.row = null
    expect(await removeAddedGuard('row-1')).toEqual({ error: 'Not found.' })
    expect(h.writes).toEqual([])
  })
})

describe('removeAddedGuard — what the delete and any exception report (R6, R7)', () => {
  const REFUSED = 'Could not remove the guard right now — try again.'
  const UNCERTAIN = 'Remove failed — check your connection and try again. It may already be removed.'
  const FAILED = 'Remove failed — check your connection and try again.'
  const crumb = (category: string, message: string) => ({ category, message, level: 'warning' })

  it.each([
    ['a foreign-key violation', '23503', 409, 'update or delete on table "dmc_added_guards" violates foreign key constraint "x_fk"'],
    ['an RLS denial', '42501', 403, 'new row violates row-level security policy for table "dmc_added_guards"'],
  ])('%s → DEFINITE refusal: fixed sentence, no uncertain flag, code-only breadcrumb', async (_n, code, status, message) => {
    h.deleteResult = { error: { code, message }, status }
    const res = await removeAddedGuard('row-1')
    expect(res).toEqual({ error: REFUSED })
    expect(res).not.toHaveProperty('uncertain')
    expect(JSON.stringify(res)).not.toContain(message)
    expect(h.writes).toEqual(['delete'])
    expect(h.breadcrumb).toHaveBeenCalledWith(crumb('db.error.redacted', code))
  })
  it('a deliberate business-rule raise (P0001) keeps its message and is still definite', async () => {
    h.deleteResult = { error: { code: 'P0001', message: 'This guard has hours on a signed DMC.' }, status: 400 }
    const res = await removeAddedGuard('row-1')
    expect(res).toEqual({ error: 'This guard has hours on a signed DMC.' })
    expect(h.breadcrumb).not.toHaveBeenCalled()
  })
  it.each([
    ['a network failure (status 0, empty code)', { code: '', message: 'TypeError: Failed to fetch' }, 0],
    ['a 5xx with no code', { message: 'upstream request timeout' }, 504],
    ['a connection-class code (08006)', { code: '08006', message: 'connection failure' }, 503],
    ['a server-shutdown code (57P01)', { code: '57P01', message: 'terminating connection due to administrator command' }, 503],
    ['a PostgREST cannot-reach code (PGRST000)', { code: 'PGRST000', message: 'Could not connect with the database' }, 503],
  ])('%s → UNCERTAIN: maybe-removed sentence + uncertain:true, raw text absent', async (_n, error, status) => {
    h.deleteResult = { error, status }
    const res = await removeAddedGuard('row-1')
    expect(res).toEqual({ error: UNCERTAIN, uncertain: true })
    expect(JSON.stringify(res)).not.toContain(error.message)
    expect(h.writes).toEqual(['delete'])
    expect(h.breadcrumb).toHaveBeenCalledWith(crumb('action.uncertain', (error as { code?: string }).code || 'unknown'))
  })
  it('an exception BEFORE the delete is issued (the roles read) → fixed sentence, no uncertain flag, nothing written, raw absent', async () => {
    h.rolesThrow = new Error('connect ECONNREFUSED 10.0.0.5:5432')
    const res = await removeAddedGuard('row-1')
    expect(res).toEqual({ error: FAILED })
    expect(res).not.toHaveProperty('uncertain')
    expect(JSON.stringify(res)).not.toContain('ECONNREFUSED')
    expect(h.writes).toEqual([])
  })
  it('an exception AFTER the delete was issued (the request rejects) → UNCERTAIN', async () => {
    h.deleteThrow = new Error('socket hang up')
    const res = await removeAddedGuard('row-1')
    expect(res).toEqual({ error: UNCERTAIN, uncertain: true })
    expect(h.writes).toEqual(['delete'])
  })
  it('a NEXT_REDIRECT thrown inside the action is rethrown, not swallowed into an {error}', async () => {
    const redirect = Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    h.rolesThrow = redirect
    await expect(removeAddedGuard('row-1')).rejects.toBe(redirect)
  })
})

describe('placeholder-history inventory (literal pin — NOT derived from the module)', () => {
  it('checks exactly these 49 pairs', () => {
    const LITERAL = [
      'arrival_discipline_escalations.guard_id', 'augmentation_reports.augmenting_guard_id', 'augmentation_reports.covered_guard_id',
      'awol_cases.employee_id', 'back_to_duty_requests.guard_id', 'beyond_12_hours.guard_id', 'beyond_12_hours.recalled_guard_id',
      'biometric_scan_events.guard_id',
      'biometric_unmapped_scans.resolved_to_employee_id', 'biometric_violations.guard_id', 'branch_guard_slots.employee_id',
      'dar_entries.guard_id', 'dar_relief_coverage.relief_guard_id', 'deployment_soundoffs.guard_id', 'deviation_actions.guard_id',
      'disciplinary_records.employee_id', 'dmc_added_guards.guard_id', 'dmc_line_items.guard_id', 'dtr_confirmation_audit.guard_id', 'dtr_conflict_resolutions.guard_id',
      'dtr_entries.guard_id',
      'dtr_source_conflicts.guard_id', 'duty_extensions.guard_id', 'employee_memorandums.employee_id', 'employee_offenses.employee_id',
      'guard_fatigue_alerts.guard_id', 'guard_movement_reports.guard_id', 'guard_request_coguard_votes.coguard_id',
      'guard_requests.subject_guard_id', 'guard_slot_history.new_employee_id', 'guard_slot_history.old_employee_id',
      'guard_soundoffs.guard_id', 'guard_uirs.guard_id', 'ias_records.guard_id', 'inspection_submissions.guard_id',
      'leave_3rd_day_status.guard_id', 'leave_applications.guard_id', 'non_conforming_tags.employee_id',
      'sa_coverup_reviews.guard_id', 'sa_inspections_planet_sports_sp.guard_id', 'sa_inspections_sp.guard_id', 'seven_day_advance_requests.guard_id',
      'seven_day_duties.guard_id', 'single_post_recon_escalations.guard_id',
      'temp_out_guards.employee_id', 'timesheet_days.guard_id', 'timesheet_guards.guard_id', 'timesheet_requests.guard_id',
      'undertime_reports.guard_id',
    ]
    expect([...GUARD_HISTORY_PAIRS].sort()).toEqual(LITERAL)
    expect(GUARD_HISTORY_CHECKS).toHaveLength(49)
  })
})

describe('DAR-owned period (add-guard refuses only when EVERY date is owned)', () => {
  const MSG = 'This site records hours in the DAR. Open the DAR for October 8, 2026 to change them.'
  it('addGuardToDmc refuses with the DAR pointer when the whole period is owned, checks the whole period and writes nothing', async () => {
    h.darRefusal = MSG
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: MSG })
    expect(h.darGuard).toHaveBeenCalledWith(D, { from: '2026-10-01', to: '2026-10-15' })
    expect(h.writes).toEqual([])
  })
  it('addFreeTextGuardToDmc refuses with the DAR pointer when the whole period is owned, and never calls the claim RPC', async () => {
    h.darRefusal = MSG
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: MSG })
    expect(h.darGuard).toHaveBeenCalledWith(D, { from: '2026-10-01', to: '2026-10-15' })
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('a period that is only partly owned (no refusal from the whole-period check) still adds', async () => {
    h.darRefusal = null
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ success: true })
    expect(h.darGuard).toHaveBeenCalledWith(D, { from: '2026-10-01', to: '2026-10-15' })
    expect(h.writes.length).toBe(1)
    expect((await addFreeTextGuardToDmc(input())).error).toBeUndefined()
    expect(h.rpc).toHaveBeenCalled()
  })
  it('removeAddedGuard is not blocked by the DAR guard (removing a roster row writes no hours)', async () => {
    h.darRefusal = MSG
    expect(await removeAddedGuard('row-1')).toEqual({ success: true })
    expect(h.darGuard).not.toHaveBeenCalled()
  })
})

// A store that auto-closed keeps a historical DMC: corrections stay allowed for the periods it served (scope and locks unchanged),
// and the one status-aware check refuses a period that does not intersect its service.
describe('roster corrections at a closed store', () => {
  const closed = (end_date: string | null = '2026-10-14') => ({ id: D, status: 'terminated', end_date })

  it('addGuardToDmc: an OPEN period the store served is allowed for an in-scope SA and for the admin tier', async () => {
    h.det = closed()
    h.roles = ['sa']; h.saAccess = true
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ success: true })
    h.roles = ['admin']
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ success: true })
    expect(h.writes).toEqual(['upsert', 'upsert'])
  })
  it('removeAddedGuard: an open period at a closed store is still allowed (no status filter on removal)', async () => {
    h.det = closed(); h.roles = ['sa']; h.saAccess = true
    expect(await removeAddedGuard('row-1')).toEqual({ success: true })
    expect(h.writes).toEqual(['delete'])
  })
  it('addGuardToDmc: a CLOSED payroll period at a closed store is denied with the unchanged lock message', async () => {
    h.det = closed()
    vi.mocked(periodLockState).mockResolvedValueOnce('closed')
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: 'Payroll period is closed — cannot add a guard to a locked DMC.' })
    expect(h.writes).toEqual([])
  })
  it('addGuardToDmc: the last day served is the boundary (period ending on it allowed, starting the day after denied)', async () => {
    h.det = closed('2026-10-14')
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-14')).toEqual({ success: true })
    expect(await addGuardToDmc(D, 'g9', '2026-10-14', '2026-10-28')).toEqual({ success: true }) // touches the last day
    expect(await addGuardToDmc(D, 'g9', '2026-10-15', '2026-10-31')).toEqual({ error: 'This store closed before this period.' })
    expect(h.writes).toEqual(['upsert', 'upsert'])
  })
  it('addGuardToDmc: a period entirely after end_date is denied, no write, DAR guard never reached', async () => {
    h.det = closed('2026-09-30')
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: 'This store closed before this period.' })
    expect(h.writes).toEqual([])
    expect(h.darGuard).not.toHaveBeenCalled()
  })
  it('addGuardToDmc: a closure interval covering the whole served part of the period denies it; a partial one allows it', async () => {
    h.det = closed('2026-10-14')
    h.closures = [{ detachment_id: D, closed_from: '2026-10-01', closed_to: '2026-10-14' }]
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: 'This store closed before this period.' })
    h.closures = [{ detachment_id: D, closed_from: '2026-10-01', closed_to: '2026-10-13' }]
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ success: true })
  })
  it('addGuardToDmc: a legacy closed store with no end_date has no service to correct', async () => {
    h.det = closed(null)
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: 'This store closed before this period.' })
  })
  it('addGuardToDmc: an out-of-scope SA is denied before the store is even read', async () => {
    h.det = closed(); h.roles = ['sa']
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: 'You are not assigned to a store in this detachment.' })
    expect(h.writes).toEqual([])
  })
  it('addGuardToDmc: an active store is unaffected whatever the period', async () => {
    expect(await addGuardToDmc(D, 'g9', '2030-01-01', '2030-01-15')).toEqual({ success: true })
  })
  it('addGuardToDmc: an unreadable or missing store row fails closed, no write', async () => {
    h.detError = { message: 'boom' }
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: 'Could not add the guard right now — try again.' })
    h.detError = null; h.det = null
    expect(await addGuardToDmc(D, 'g9', '2026-10-01', '2026-10-15')).toEqual({ error: 'Detachment not found.' })
    expect(h.writes).toEqual([])
  })
})

// addFreeTextGuardToDmc shares addGuardToDmc's served-in-period refusal (checked after the lock, before the DAR guard and the claim RPC).
describe('addFreeTextGuardToDmc at a closed store', () => {
  const closed = (end_date: string | null = '2026-10-14') => ({ id: D, status: 'terminated', end_date })

  it('an OPEN period the store served is allowed', async () => {
    h.det = closed()
    expect(await addFreeTextGuardToDmc(input())).toEqual({ success: true })
    expect(h.rpc).toHaveBeenCalledTimes(1)
  })
  it('a period starting after end_date is refused: no claim RPC, DAR guard never reached', async () => {
    h.det = closed('2026-09-30')
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'This store closed before this period.' })
    expect(h.rpc).not.toHaveBeenCalled()
    expect(h.darGuard).not.toHaveBeenCalled()
  })
  it('the last day served is the boundary', async () => {
    h.det = closed('2026-10-14')
    expect(await addFreeTextGuardToDmc({ ...input(), periodStart: '2026-10-14', periodEnd: '2026-10-28' })).toEqual({ success: true })
    expect(await addFreeTextGuardToDmc({ ...input(), periodStart: '2026-10-15', periodEnd: '2026-10-31' })).toEqual({ error: 'This store closed before this period.' })
  })
  it('a legacy closed store with no end_date is refused', async () => {
    h.det = closed(null)
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'This store closed before this period.' })
  })
  it('an unreadable or missing store row fails closed, no claim RPC', async () => {
    h.detError = { message: 'boom' }
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'Could not add the guard right now — try again.' })
    h.detError = null; h.det = null
    expect(await addFreeTextGuardToDmc(input())).toEqual({ error: 'Detachment not found.' })
    expect(h.rpc).not.toHaveBeenCalled()
  })
  it('an active store is unaffected whatever the period', async () => {
    expect(await addFreeTextGuardToDmc({ ...input(), periodStart: '2030-01-01', periodEnd: '2030-01-15' })).toEqual({ success: true })
  })
})
