// resolveClaimClash: the office's choice for a guard two sites tried to claim. The database decides (definer RPC, admin tier AND Manhour
// edit); this action must gate first, send the clash's version + the payroll states the admin confirmed, and map every refusal to a sentence.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({
  rpcs: [] as Array<{ name: string; args?: Record<string, unknown> }>,
  resolve: { data: { resolution: 'count_at_attempt', notified: true, unchanged: false }, error: null } as { data: unknown; error: unknown },
  list: [] as unknown[],
  holds: [] as unknown[],
  holdsError: null as { code: string } | null,
  notAdmin: false,
  sectionEdit: { ok: true } as { ok: boolean; error?: string },
  audit: vi.fn(),
}))

const revalidatePath = vi.hoisted(() => vi.fn())
vi.mock('next/cache', () => ({ revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => { if (h.notAdmin) throw new Error('Forbidden: admin role required') }) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: vi.fn(async () => h.sectionEdit) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (...a: unknown[]) => h.audit(...a), AUDIT_ACTIONS: { dar: { claim_clash_resolved: 'dar.claim_clash_resolved' } } }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: vi.fn(() => ({ message: 'slow down' })) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'admin-1' } } }) },
    rpc: async (name: string, args?: Record<string, unknown>) => {
      h.rpcs.push({ name, args })
      if (name === 'dar_closed_cell_holds') return { data: h.holds, error: h.holdsError }
      return name === 'dar_open_claim_clashes' ? { data: h.list, error: null } : h.resolve
    },
  }),
}))

import { resolveClaimClash, resolveClosedCellHold } from '../claim-clash-actions'

const ID = '11111111-1111-4111-8111-111111111111'
const CLASH = {
  id: ID, guard_id: 'g1', work_date: '2026-12-01', holder_detachment_id: 'dA', current_holder_detachment_id: 'dA',
  attempt_detachment_id: 'dB', attempt_detachment_name: 'Site B',
}
const HOLDER = '22222222-2222-4222-8222-222222222222'
const SITE_A = '33333333-3333-4333-8333-333333333333'
const input = { clashId: ID, action: 'attempt' as const, expectedVersion: 3, expectedHolderEntryId: HOLDER as string | null, expectedClosedSiteIds: null as string[] | null }
const allow = { ...input, action: 'allow_closed' as const, expectedClosedSiteIds: [SITE_A] }

beforeEach(() => {
  h.rpcs = []; h.audit.mockReset(); h.audit.mockResolvedValue(undefined); h.notAdmin = false; h.sectionEdit = { ok: true }; h.list = [CLASH]; h.holdsError = null
  h.resolve = { data: { resolution: 'count_at_attempt', notified: true, unchanged: false }, error: null }
})

describe('resolveClaimClash', () => {
  // FAILS IF the action drops the version or the holder line: the database then cannot refuse a stale choice.
  it('allow: an edit admin resolves with the version and the expected holder (no payroll acks), and Count at B is audited as pending', async () => {
    const res = await resolveClaimClash(input)
    expect(h.rpcs.find(r => r.name === 'dar_resolve_claim_clash')?.args).toEqual({
      p_clash_id: ID, p_action: 'attempt', p_expected_version: 3, p_expected_holder_entry: HOLDER, p_expected_closed_sites: null,
    })
    expect(res).toMatchObject({ ok: true, resolution: 'count_at_attempt', attemptSiteName: 'Site B', attemptDarHref: '/dashboard/admin/manhour/dar/dB/2026-12-01' })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'dar.claim_clash_resolved',
      metadata: { guard_id: 'g1', work_date: '2026-12-01', holder_detachment_id: 'dA', attempt_detachment_id: 'dB', resolution: 'count_at_attempt', action: 'attempt', pending: true },
    }))
  })

  // FAILS IF the banner on a site's own DAR page stays stale after Count at B (only the dashboard was revalidated).
  it('revalidates the dashboard and the per-day DAR page of every site the clash touches', async () => {
    h.list = [{ ...CLASH, cell_detachment_id: 'dC' }]
    revalidatePath.mockClear()
    await resolveClaimClash(input)
    const paths = revalidatePath.mock.calls.map(c => c[0])
    expect(paths).toEqual(expect.arrayContaining([
      '/dashboard/admin/manhour/dar',
      '/dashboard/admin/manhour/dar/dA/2026-12-01',
      '/dashboard/admin/manhour/dar/dB/2026-12-01',
      '/dashboard/admin/manhour/dar/dC/2026-12-01',
    ]))
    expect(paths).toHaveLength(4)
  })

  // FAILS IF Allow the move sends anything but the exact closed sites the admin confirmed (the database compares them as a set), or is not audited with them.
  it('Allow the move passes exactly the named sites, audits them, and reports a closed B day and a repeat', async () => {
    h.resolve = { data: { resolution: 'allow_closed', notified: false, unchanged: false, attempt_closed: true }, error: null }
    const res = await resolveClaimClash(allow)
    expect(h.rpcs.find(r => r.name === 'dar_resolve_claim_clash')?.args).toMatchObject({ p_action: 'allow_closed', p_expected_closed_sites: [SITE_A] })
    expect(res).toMatchObject({ ok: true, resolution: 'allow_closed', attemptClosed: true, unchanged: false })
    expect(h.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ resolution: 'allow_closed', closed_sites: [SITE_A] }) }))
    h.audit.mockClear()
    h.resolve = { data: { resolution: 'allow_closed', notified: false, unchanged: true }, error: null }
    expect(await resolveClaimClash(allow)).toMatchObject({ ok: true, unchanged: true })
    expect(h.audit).not.toHaveBeenCalled()
  })

  // FAILS IF a malformed Allow (no sites) or a site list on any other action reaches the database.
  it('rejects Allow without closed sites, and sites on another action, before the resolver', async () => {
    expect(await resolveClaimClash({ ...allow, expectedClosedSiteIds: [] })).toHaveProperty('error')
    expect(await resolveClaimClash({ ...allow, expectedClosedSiteIds: null })).toHaveProperty('error')
    expect(await resolveClaimClash({ ...input, expectedClosedSiteIds: [SITE_A] })).toHaveProperty('error')
    expect(await resolveClaimClash({ ...input, action: 'bogus' as never })).toHaveProperty('error')
    expect(h.rpcs).toHaveLength(0)
  })

  // FAILS IF a view-only Manhour admin (or a non-admin) can reach the RPC from this action.
  it('deny: a view-only Manhour admin gets the section error and the RPC is never called', async () => {
    h.sectionEdit = { ok: false, error: 'Your access to Manhour is read-only.' }
    expect(await resolveClaimClash(input)).toEqual({ error: 'Your access to Manhour is read-only.' })
    expect(h.rpcs).toHaveLength(0)
  })
  it('deny: a non-admin is rejected by requireAdmin and nothing is written or audited', async () => {
    h.notAdmin = true
    expect(await resolveClaimClash(input)).toMatchObject({ error: expect.any(String) })
    expect(h.rpcs).toHaveLength(0)
    expect(h.audit).not.toHaveBeenCalled()
  })

  // FAILS IF a refusal text is raw database text, or a stale list is not flagged for reload.
  it.each([
    ['P0001', 'Someone already sorted this one, or Site B has filed it. The list has been refreshed.', true],
    ['EWT01', 'This changed while you were looking. The list has been refreshed.', true],
    ['EWT02', 'Could not save that choice. Please try again.', undefined],
    ['P0002', 'That one is no longer on the list. The list has been refreshed.', true],
    ['42501', 'You do not have permission to change this.', undefined],
  ])('maps %s to a plain sentence', async (code, text, refresh) => {
    h.resolve = { data: null, error: { code, message: 'raw db text' } }
    const res = await resolveClaimClash(input)
    expect(res).toEqual(refresh ? { error: text, refresh: true } : { error: text })
    expect(h.audit).not.toHaveBeenCalled()
  })

  // FAILS IF a stale Allow shows the generic changed copy: the admin must be told the payroll periods moved and to look again.
  it('EWT01 on Allow says the payroll periods changed', async () => {
    h.resolve = { data: null, error: { code: 'EWT01', message: 'raw' } }
    expect(await resolveClaimClash(allow)).toEqual({ error: 'The payroll periods changed. The list has been refreshed: check it and allow again.', refresh: true })
  })

  // FAILS IF holder_changed is audited as a decision: no pay moved and the clash is still open.
  it('holder_changed is returned (the list reloads and asks again) and NOT audited', async () => {
    h.resolve = { data: { resolution: 'holder_changed', notified: false }, error: null }
    expect(await resolveClaimClash(input)).toMatchObject({ ok: true, resolution: 'holder_changed' })
    expect(h.audit).not.toHaveBeenCalled()
  })

  // FAILS IF the action drops the holder line the dialog named (R1-B1): the database could then not refuse a holder that changed and changed back.
  it('rejects a holder id that is not a uuid and never calls the resolver', async () => {
    expect(await resolveClaimClash({ ...input, expectedHolderEntryId: 'not-a-uuid' })).toHaveProperty('error')
    expect(h.rpcs).toHaveLength(0)
  })

  // FAILS IF the delivery result is dropped (R1-B7): with nobody told, the admin gets a plain success and B's report is never filed.
  it('passes notified through, false included', async () => {
    h.resolve = { data: { resolution: 'count_at_attempt', notified: false }, error: null }
    expect(await resolveClaimClash(input)).toMatchObject({ ok: true, notified: false })
  })

  // FAILS IF the seen / already_filed outcomes are audited as a pay decision or lose the notified flag.
  it('seen and already_filed come back ok', async () => {
    h.resolve = { data: { resolution: 'seen', notified: false, unchanged: false }, error: null }
    expect(await resolveClaimClash({ ...input, action: 'seen' })).toMatchObject({ ok: true, resolution: 'seen' })
    h.resolve = { data: { resolution: 'already_filed', notified: false }, error: null }
    expect(await resolveClaimClash({ ...input, action: 'holder' })).toMatchObject({ ok: true, resolution: 'already_filed' })
  })

  it('a clash no longer on the list is "already sorted" and never calls the resolver', async () => {
    h.list = []
    expect(await resolveClaimClash(input)).toEqual({ error: 'Someone already sorted this one, or the other site has filed it. The list has been refreshed.', refresh: true })
    expect(h.rpcs.map(r => r.name)).toEqual(['dar_open_claim_clashes'])
  })
})

describe('resolveClosedCellHold', () => {
  const HOLD = { id: ID, guard_name: 'Tizuse Sefose', work_date: '2026-12-01', b_detachment_id: 'dB', b_detachment_name: 'Site B' }
  const count = { holdId: ID, action: 'count' as const, expectedToken: 'tok', expectedClosedSiteIds: [SITE_A] as string[] | null }
  const keep = { holdId: ID, action: 'keep' as const, expectedToken: 'tok', expectedClosedSiteIds: null }
  beforeEach(() => { h.holds = [HOLD]; h.resolve = { data: { outcome: 'counted_at_attempt', notified: true }, error: null } })

  // FAILS IF the action drops the token or the confirmed closed sites (the database then cannot refuse a stale choice), or audits in the app as well as in the resolver's own transaction (P1-7).
  it('sends the token and the confirmed sites, names B from the list, and writes no app-side audit', async () => {
    const res = await resolveClosedCellHold(count)
    expect(h.rpcs.find(r => r.name === 'dar_resolve_closed_cell_hold')?.args).toEqual({ p_hold_id: ID, p_action: 'count_at_attempt', p_expected_token: 'tok', p_expected_closed_sites: [SITE_A] })
    expect(res).toMatchObject({ ok: true, outcome: 'counted_at_attempt', notified: true, bSiteName: 'Site B', bDarHref: '/dashboard/admin/manhour/dar/dB/2026-12-01', guardName: 'Tizuse Sefose' })
    expect(h.audit).not.toHaveBeenCalled()
  })

  // FAILS IF a deadlock that survives every retry is a silent failure instead of the try-again sentence (and a refresh of the stale list), or is retried more than 3 tries in all.
  it('40P01 every time: 3 tries in all, then the try-again text with a refresh, no audit', async () => {
    h.resolve = { data: null, error: { code: '40P01', message: 'deadlock detected' } }
    const res = await resolveClosedCellHold(keep)
    expect(res).toEqual({ error: "Someone else was changing this guard's day. Try again.", refresh: true })
    expect(h.rpcs.filter(r => r.name === 'dar_resolve_closed_cell_hold')).toHaveLength(3)
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('a changed hold (EWT01), a hold no longer on the list, and a gate refusal each answer with a sentence', async () => {
    h.resolve = { data: null, error: { code: 'EWT01', message: 'changed' } }
    expect(await resolveClosedCellHold(keep)).toMatchObject({ refresh: true, error: expect.stringContaining('changed while you were looking') })
    h.holds = []
    expect(await resolveClosedCellHold(keep)).toMatchObject({ refresh: true, error: expect.stringContaining('no longer on the list') })
    h.sectionEdit = { ok: false, error: 'read only' }
    expect(await resolveClosedCellHold(keep)).toEqual({ error: 'read only' })
  })

  // FAILS IF a database without the hold functions (#3091 not applied yet) makes Keep / Count report a save failure instead of "no longer on the list".
  it('answers "no longer on the list" when the hold functions do not exist yet', async () => {
    h.holdsError = { code: 'PGRST202' }
    expect(await resolveClosedCellHold(keep)).toMatchObject({ refresh: true, error: expect.stringContaining('no longer on the list') })
    expect(h.rpcs.map(r => r.name)).toEqual(['dar_closed_cell_holds'])
  })

  // FAILS IF a malformed request (Count without its sites, Keep with sites, a bad id) reaches the database.
  it('rejects malformed input before the resolver', async () => {
    h.rpcs = []
    expect(await resolveClosedCellHold({ ...count, expectedClosedSiteIds: null })).toHaveProperty('error')
    expect(await resolveClosedCellHold({ ...keep, expectedClosedSiteIds: [SITE_A] })).toHaveProperty('error')
    expect(await resolveClosedCellHold({ ...keep, holdId: 'nope' })).toHaveProperty('error')
    expect(h.rpcs).toHaveLength(0)
  })
})
