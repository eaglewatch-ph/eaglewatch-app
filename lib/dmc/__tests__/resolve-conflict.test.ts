import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({
  access: { userId: 'u-sup', isAdmin: false } as { userId: string; isAdmin: boolean },
  accessThrows: false,
  sectionEdit: { ok: true } as { ok: boolean; error?: string },
  sectionCalls: [] as string[],
  covered: true,
  closed: false,
  lockUnknown: false,
  gateResult: { allowed: true } as { allowed: boolean; retryAfter?: number },
  rpcResults: [] as Array<{ data: unknown; error: unknown }>,
  rpcCalls: [] as Array<[string, Record<string, unknown>]>,
  onRpc: null as null | (() => void),
  closedCalls: [] as unknown[][],
  coverageCalls: [] as unknown[][],
  audits: [] as Array<Record<string, unknown>>,
  own: { ids: new Set<string>() } as { ids: Set<string> } | { error: string },
  ownCalls: [] as Array<[string, boolean]>,
}))
// the own-record lookup (#3259) is scripted per test
vi.mock('@/lib/dtr/own-record', async (orig) => ({
  ...(await orig<typeof import('@/lib/dtr/own-record')>()),
  ownDtrGuardIds: async (userId: string, isAdmin: boolean) => { h.ownCalls.push([userId, isAdmin]); return h.own },
}))

vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: vi.fn(async () => { if (h.accessThrows) throw new Error('Forbidden'); return h.access }),
}))
vi.mock('@/lib/admin-rbac/require', () => ({
  INACTIVE_ACCOUNT_ERROR: 'Your account is not active.',
  requireSectionEdit: vi.fn(async (k: string) => { h.sectionCalls.push(k); return h.sectionEdit }),
}))
vi.mock('@/lib/dar-scope', () => ({
  hasSupervisorCoverage: vi.fn(async (...a: unknown[]) => { h.coverageCalls.push(a); return h.covered }),
}))
vi.mock('@/lib/dtr-scope', () => ({
  periodLockState: vi.fn(async (...a: unknown[]) => { h.closedCalls.push(a); return h.lockUnknown ? 'unknown' : h.closed ? 'closed' : 'open' }),
  periodLockMessage: (st: string) => st === 'unknown' ? "Couldn't check the payroll period — try again." : null,
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ tag: 'user-client' })) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (name: string, args: Record<string, unknown>) => {
      h.rpcCalls.push([name, args])
      h.onRpc?.()
      return h.rpcResults.shift() ?? { data: { resolution_id: 'r1', dar_entry_id: 'dar1' }, error: null }
    },
  }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: vi.fn(async () => h.gateResult),
  rateLimitError: vi.fn(() => ({ error: 'rate_limit_exceeded', message: 'slow down' })),
}))
vi.mock('@/lib/audit-log', async () => {
  const actual = await vi.importActual<typeof import('@/lib/audit-log')>('@/lib/audit-log')
  return { ...actual, logAuditEvent: vi.fn(async (a: Record<string, unknown>) => { h.audits.push(a) }) }
})

import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { resolveDarConflict } from '../resolve-conflict'

const TOKEN = {
  cell_updated_at: '2026-10-08T01:02:03.123456+00:00',
  start_at: '2026-10-08T00:00:00+00:00', end_at: '2026-10-08T12:00:00+00:00', is_day_off: false, hours: 12,
}
const INPUT = {
  guardId: '11111111-1111-4111-8111-111111111111', workDate: '2026-10-08', detachmentId: 'd1', darEntryId: 'dar1',
  choice: 'keep_dar' as const, token: TOKEN, note: '  checked with the guard  ',
}

let errSpy: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  h.access = { userId: 'u-sup', isAdmin: false }
  h.sectionEdit = { ok: true }; h.sectionCalls = []
  h.accessThrows = false; h.covered = true; h.closed = false; h.lockUnknown = false; h.gateResult = { allowed: true }
  h.own = { ids: new Set() }; h.ownCalls = []
  h.rpcResults = []; h.rpcCalls = []; h.onRpc = null; h.closedCalls = []; h.coverageCalls = []; h.audits = []
  errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { errSpy.mockRestore() })

describe('resolveDarConflict', () => {
  it('1: a non-admin without coverage on that site/date is refused before the RPC', async () => {
    h.covered = false
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'You can only resolve days you can amend in the DAR.' })
    expect(h.coverageCalls).toEqual([['d1', '2026-10-08']])
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('1b: an admin without the manhour edit classification is refused before the RPC', async () => {
    h.access = { userId: 'u-admin', isAdmin: true }
    h.sectionEdit = { ok: false, error: 'Read-only access for your classification' }
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'Read-only access for your classification' })
    expect(h.sectionCalls).toEqual(['manhour'])
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('1c: a supervisor is not asked for the admin edit classification', async () => {
    await resolveDarConflict(INPUT)
    expect(h.sectionCalls).toEqual([])
    expect(h.rpcCalls).toHaveLength(1)
  })

  // FAILS IF a supervisor picks which hours are paid on their own record (keep the DAR or use the sound-off): resolve_dtr_conflict is service-role only, so this app check is the only gate.
  it('1d: a non-admin resolving a conflict on their own record is refused before the RPC, whatever the id spelling; an unreadable lookup fails closed', async () => {
    const OWN_ID = 'abcdef01-0000-4000-8000-00000000000a'
    h.own = { ids: new Set([OWN_ID]) }
    const refused = "You can't pick which hours are paid on your own record. Ask a colleague or an admin to do it."
    expect(await resolveDarConflict({ ...INPUT, guardId: OWN_ID })).toEqual({ error: refused })
    expect(await resolveDarConflict({ ...INPUT, guardId: OWN_ID.toUpperCase() })).toEqual({ error: refused })
    h.own = { error: 'lookup failed' }
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'lookup failed' })
    expect(h.rpcCalls).toHaveLength(0)
  })

  // FAILS IF a braced / hyphenless spelling of an owned guard id slips past the own-id string compare and reaches the service-role RPC, which reads it as the same employee (#3302 R2-B1).
  it('1d2: a non-admin with a non-canonical guard id spelling is refused before the RPC; a canonical id is sent to the RPC as such', async () => {
    const OWN_ID = 'abcdef01-0000-4000-8000-00000000000a'
    h.own = { ids: new Set([OWN_ID]) }
    const invalid = "That guard record isn't valid. Reload the page and try again."
    expect(await resolveDarConflict({ ...INPUT, guardId: `{${OWN_ID}}` })).toEqual({ error: invalid })
    expect(await resolveDarConflict({ ...INPUT, guardId: OWN_ID.replace(/-/g, '') })).toEqual({ error: invalid })
    expect(h.rpcCalls).toHaveLength(0)
  })

  // FAILS IF an account linked to the actor between the app's lookup and the write comes back as a raw database error instead of the own-line sentence (#3302 R2-B5).
  it('1d3: the database own-line refusal from resolve_dtr_conflict is answered with the own-line sentence', async () => {
    h.rpcResults = [{ data: null, error: { code: '42501', message: 'dar_own_line_refused' } }]
    expect(await resolveDarConflict(INPUT)).toEqual({ error: "You can't pick which hours are paid on your own record. Ask a colleague or an admin to do it." })
  })

  // FAILS IF the own rule blocks every non-admin resolve, or an admin (exempt) pays an employees lookup.
  it('1e: a non-admin resolving another guard\'s conflict passes; an admin resolves an own-record conflict with no lookup', async () => {
    h.own = { ids: new Set(['abcdef01-0000-4000-8000-00000000000a']) }
    expect(await resolveDarConflict(INPUT)).toEqual({ ok: true })
    expect(h.ownCalls).toEqual([['u-sup', false]])
    h.access = { userId: 'u-admin', isAdmin: true }; h.ownCalls = []
    expect(await resolveDarConflict({ ...INPUT, guardId: 'abcdef01-0000-4000-8000-00000000000a' })).toEqual({ ok: true })
    expect(h.ownCalls).toEqual([])
    expect(h.rpcCalls).toHaveLength(2)
  })

  it('2: a non-admin on a closed period is refused, checked on the same site/date as the RPC', async () => {
    h.closed = true
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'Payroll period is closed for this date.' })
    expect(h.closedCalls[0].slice(1)).toEqual(['d1', '2026-10-08'])
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('2b: an unreadable period lock fails closed for a non-admin (try again, no RPC)', async () => {
    h.lockUnknown = true
    expect(await resolveDarConflict(INPUT)).toEqual({ error: "Couldn't check the payroll period — try again." })
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('3: an admin passes a closed period (and skips the coverage check)', async () => {
    h.access = { userId: 'u-admin', isAdmin: true }; h.closed = true; h.covered = false
    expect(await resolveDarConflict(INPUT)).toEqual({ ok: true })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.closedCalls).toHaveLength(0)
  })

  it('4: a rate limit returns its message and never reaches the RPC', async () => {
    h.gateResult = { allowed: false, retryAfter: 30 }
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'slow down' })
    expect(h.rpcCalls).toHaveLength(0)
    expect(gate).toHaveBeenCalledWith('dmc_conflict_resolve', 'user:u-sup', expect.anything())
    expect(rateLimitError).toHaveBeenCalledWith(expect.anything(), 'dmc_conflict_resolve')
  })

  it('5: EWT01 -> stale reload message', async () => {
    h.rpcResults = [{ data: null, error: { code: 'EWT01', message: 'This cell changed while you were looking.' } }]
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'This cell changed while you were looking — reloaded.', stale: true })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.audits).toHaveLength(0)
  })

  it('6: 42501 -> different-site message', async () => {
    h.rpcResults = [{ data: null, error: { code: '42501', message: 'This DAR entry belongs to another site.' } }]
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'This DAR entry is at a different site — reload the page.', stale: true })
    expect(h.rpcCalls).toHaveLength(1)
  })

  it('6b: a 42501 that is not the wrong-site refusal is generic, not stale, and logged', async () => {
    h.rpcResults = [{ data: null, error: { code: '42501', message: 'permission denied for function resolve_dtr_conflict' } }]
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'Could not resolve this cell. Try again.' })
    expect(errSpy).toHaveBeenCalled()
    expect(h.rpcCalls).toHaveLength(1)
  })

  // #3250: the RPC judges the actor's authority itself; a role / classification / coverage change after the app's own checks reaches the user as the matching sentence, never as a stale cell and never audited
  it.each([
    ['manhour', 'Read-only access for your classification'],
    ['inactive', 'Your account is not active.'],
    ['coverage', 'You can only resolve days you can amend in the DAR.'],
    [undefined, 'You can only resolve days you can amend in the DAR.'],
  ])('6c: dtr_resolve_not_authorised with hint %s -> its own sentence, not stale, no audit', async (hint, sentence) => {
    h.rpcResults = [{ data: null, error: { code: '42501', message: 'dtr_resolve_not_authorised', hint } }]
    expect(await resolveDarConflict(INPUT)).toEqual({ error: sentence })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.audits).toHaveLength(0)
    expect(errSpy).not.toHaveBeenCalled()
  })

  it('7: P0001 passes its plain-English message through verbatim', async () => {
    const msg = 'This guard is on 2 DAR entries for this date. Fix it in the DAR first.'
    h.rpcResults = [{ data: null, error: { code: 'P0001', message: msg } }]
    expect(await resolveDarConflict(INPUT)).toEqual({ error: msg })
    expect(h.rpcCalls).toHaveLength(1)
  })

  it('8: any other error code -> generic message and a console.error', async () => {
    h.rpcResults = [{ data: null, error: { code: '22023', message: 'Unknown choice' } }]
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'Could not resolve this cell. Try again.' })
    expect(errSpy).toHaveBeenCalled()
    expect(h.rpcCalls).toHaveLength(1)
  })

  it('9: success passes the identity-bound args and audits (use_soundoff also audits an amend)', async () => {
    expect(await resolveDarConflict(INPUT)).toEqual({ ok: true })
    expect(h.rpcCalls).toEqual([['resolve_dtr_conflict', {
      p_guard_id: '11111111-1111-4111-8111-111111111111', p_work_date: '2026-10-08', p_detachment_id: 'd1', p_dar_entry_id: 'dar1',
      p_choice: 'keep_dar', p_actor: 'u-sup', p_expected: TOKEN, p_note: 'checked with the guard',
    }]])
    expect((h.rpcCalls[0][1].p_expected as typeof TOKEN).cell_updated_at).toBe('2026-10-08T01:02:03.123456+00:00')
    expect(h.audits).toEqual([expect.objectContaining({
      action: 'dmc.conflict_resolved', actor: { id: 'u-sup' },
      resourceType: 'dtr_conflict_resolutions', resourceId: 'r1',
      metadata: expect.objectContaining({ detachment_id: 'd1', choice: 'keep_dar', dar_entry_id: 'dar1' }),
    })])

    h.rpcCalls = []; h.audits = []
    expect(await resolveDarConflict({ ...INPUT, choice: 'use_soundoff', note: '   ' })).toEqual({ ok: true })
    expect(h.rpcCalls[0][1]).toMatchObject({ p_choice: 'use_soundoff', p_note: null })
    expect(h.audits.map((a) => a.action)).toEqual(['dmc.conflict_resolved', 'dar.amend'])
    expect(h.audits[0]).toMatchObject({ actor: { id: 'u-sup' }, resourceType: 'dtr_conflict_resolutions', resourceId: 'r1' })
    expect(h.audits[1]).toMatchObject({
      actor: { id: 'u-sup' }, resourceType: 'dar_entries', resourceId: 'dar1',
      metadata: expect.objectContaining({ detachment_id: 'd1', via: 'dmc_conflict_use_soundoff' }),
    })
  })

  it('10: a failing auth gate -> Not authorised, nothing else runs', async () => {
    h.accessThrows = true
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'Not authorised.' })
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('11: validates choice, note length and the DAR entry id', async () => {
    expect(await resolveDarConflict({ ...INPUT, choice: 'nope' as never })).toEqual({ error: 'Unknown choice.' })
    expect(await resolveDarConflict({ ...INPUT, note: 'x'.repeat(501) })).toEqual({ error: 'Note is too long (500 characters max).' })
    expect(await resolveDarConflict({ ...INPUT, note: 'x'.repeat(500) })).toEqual({ ok: true })
    h.rpcCalls = []
    expect(await resolveDarConflict({ ...INPUT, darEntryId: '' })).toEqual({ error: 'This cell cannot be resolved here — open the DAR.' })
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('12: one 40P01 deadlock is retried once with identical args; audit written once', async () => {
    h.rpcResults = [
      { data: null, error: { code: '40P01', message: 'deadlock detected' } },
      { data: { resolution_id: 'r1', dar_entry_id: 'dar1' }, error: null },
    ]
    expect(await resolveDarConflict(INPUT)).toEqual({ ok: true })
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.rpcCalls[1]).toEqual(h.rpcCalls[0])
    expect(h.audits).toHaveLength(1)
  })

  // FAILS IF a payroll period that closes while a deadlocked resolve waits is not noticed: the repeat then amends the DAR of a closed period (the RPC has no period check).
  it('12b: the period is checked again before the repeat; closed meanwhile -> refused, the RPC ran once, no audit', async () => {
    h.rpcResults = [{ data: null, error: { code: '40P01', message: 'deadlock detected' } }]
    h.onRpc = () => { h.closed = true } // payroll closes during the first attempt
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'Payroll period is closed for this date.' })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.closedCalls).toHaveLength(2)
    expect(h.audits).toHaveLength(0)
  })

  // FAILS IF an admin whose Manhour edit right is withdrawn while a deadlocked resolve waits still amends the DAR on the repeat (the first-attempt gate at the top is the only edit check).
  it('12c: the admin edit right is checked again before the repeat; withdrawn meanwhile -> refused, the RPC ran once, no audit', async () => {
    h.access = { userId: 'u-admin', isAdmin: true }
    h.rpcResults = [{ data: null, error: { code: '40P01', message: 'deadlock detected' } }]
    h.onRpc = () => { h.sectionEdit = { ok: false, error: 'Read-only access for your classification' } }
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'Read-only access for your classification' })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.sectionCalls).toEqual(['manhour', 'manhour'])
    expect(h.audits).toHaveLength(0)
  })

  // FAILS IF the repeat keeps judging the caller as the admin of the first attempt: an admin demoted to a supervisor while the deadlocked resolve waits must be refused as a non-admin (closed period, no coverage) on the repeat.
  it('12e: an admin demoted while the resolve waits is judged as a non-admin on the repeat (closed period refused, the RPC ran once)', async () => {
    h.access = { userId: 'u-admin', isAdmin: true }
    h.rpcResults = [{ data: null, error: { code: '40P01', message: 'deadlock detected' } }]
    h.onRpc = () => { h.access = { userId: 'u-admin', isAdmin: false }; h.closed = true }
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'Payroll period is closed for this date.' })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.audits).toHaveLength(0)
  })

  it('12f: an admin demoted to a supervisor with no coverage on the site is refused on the repeat', async () => {
    h.access = { userId: 'u-admin', isAdmin: true }
    h.rpcResults = [{ data: null, error: { code: '40P01', message: 'deadlock detected' } }]
    h.onRpc = () => { h.access = { userId: 'u-admin', isAdmin: false }; h.covered = false }
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'You can only resolve days you can amend in the DAR.' })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.audits).toHaveLength(0)
  })

  // FAILS IF the database's own closed-period refusal (a close that committed after the read above) is shown as the generic failure instead of the period text.
  it('12d: the period refusal raised inside the RPC (P0001) reaches the user as the closed-period text', async () => {
    h.rpcResults = [{ data: null, error: { code: 'P0001', message: 'Payroll period is closed for this date.' } }]
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'Payroll period is closed for this date.' })
    expect(h.audits).toHaveLength(0)
  })

  it('13: three 40P01 in a row -> try-again message, exactly three calls, no audit', async () => {
    const dl = { data: null, error: { code: '40P01', message: 'deadlock detected' } }
    h.rpcResults = [dl, dl, dl]
    expect(await resolveDarConflict(INPUT)).toEqual({ error: 'Someone saved this site at the same moment — try again.' })
    expect(h.rpcCalls).toHaveLength(3)
    expect(h.audits).toHaveLength(0)
  })
})
