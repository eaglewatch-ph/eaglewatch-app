// app/dashboard/reports/securityassistant/critical-incident/__tests__/resend-incident-email-wrote.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest'

// resendIncidentEmail has no revalidatePath, so its callers (IncidentViewSheet,
// CriticalIncidentDetail) repaint themselves: on success, on a rejection, and on a returned
// { error, wrote: true } — an error AFTER the notification_settings upsert. A refusal BEFORE the
// upsert (auth / admin / section gate, incident gone, review email in flight, empty To) writes
// nothing and carries no `wrote`: no repaint.
const h = vi.hoisted(() => ({
  user: { id: 'u1' } as { id: string } | null,
  roles: ['admin'] as string[],
  gate: { ok: true } as { ok: true } | { ok: false; error: string },
  incident: null as Record<string, unknown> | null,
  upsert: vi.fn(),
  upsertError: null as { message: string } | null,
  /** What ci_claim_email_send answers (the default: this request wins the one-send-at-a-time claim). */
  claim: { outcome: 'won', token: 'tok' } as { outcome: string; token?: string },
  rpcCalls: [] as Array<{ name: string; args: Record<string, unknown> }>,
  /** The service-role client (site / company contacts). */
  admin: null as unknown,
  /** The login's incident read error (`.single()` with no row answers PGRST116). */
  incidentError: null as { code?: string; message: string } | null,
  /** The filters of the post-send last_emailed snapshot update (table sa_critical_incidents), in call order. */
  snapshotFilters: null as Array<[string, string, unknown]> | null,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => h.gate,
  requireSectionView: async () => ({ ok: true }),
  requireSettingsEditAction: async () => ({ ok: true }),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/email', () => ({ emailDeliveryAvailable: vi.fn(async () => true) }))
vi.mock('@/lib/email', () => ({ sendIncidentEmail: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/critical-incidents/incident-share-link', async (orig) => ({ ...(await orig<object>()), resolveIncidentShareLink: vi.fn(async () => null) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin, hasAdminClient: () => false }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: h.user } }) },
    rpc: async (name: string, args: Record<string, unknown>) => {
      h.rpcCalls.push({ name, args })
      return { data: name === 'ci_claim_email_send' ? [h.claim] : true, error: null }
    },
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      chain.select = () => chain
      for (const m of ['eq', 'is']) chain[m] = (col: string, val: unknown) => { h.snapshotFilters?.push([m, col, val]); return chain }
      chain.or = (expr: string) => { h.snapshotFilters?.push(['or', '', expr]); return chain }
      chain.update = () => { if (table === 'sa_critical_incidents') h.snapshotFilters = []; return chain }
      chain.single = async () => (table === 'profiles' ? { data: { status: 'active', roles: h.roles } } : { data: h.incident, error: h.incidentError })
      chain.maybeSingle = async () => ({ data: { value: '' } }) // app_settings: always-notify mailbox off
      chain.upsert = (...a: unknown[]) => { h.upsert(table, ...a); return Promise.resolve({ error: h.upsertError }) }
      return chain
    },
  }),
}))

import { resendIncidentEmail, resendIncidentEmailToLastRecipients } from '../actions'
import { createFakeSupabase } from './fake-supabase'
import { CI_REVIEW_EMAIL_IN_FLIGHT, CI_STATUS_CONFLICT } from '@/lib/critical-incidents/status-transition'

function fd(e: Record<string, string>) { const f = new FormData(); for (const [k, v] of Object.entries(e)) f.set(k, v); return f }

beforeEach(() => {
  vi.clearAllMocks()
  h.user = { id: 'u1' }
  h.roles = ['admin']
  h.gate = { ok: true }
  h.incident = null
  h.upsertError = null
  h.claim = { outcome: 'won', token: 'tok' }
  h.rpcCalls = []
  h.snapshotFilters = null
  h.admin = null
  h.incidentError = null
})

describe('resendIncidentEmail: which returned errors follow a write', () => {
  it('not signed in: { error } with no `wrote`, nothing upserted', async () => {
    h.user = null
    const r = await resendIncidentEmail('i1', {}, fd({}))
    expect(r).toEqual({ error: 'Not authenticated.' })
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('not an admin: { error } with no `wrote`, nothing upserted', async () => {
    h.roles = ['guard']
    const r = await resendIncidentEmail('i1', {}, fd({}))
    expect(r).toEqual({ error: 'Admin access required.' })
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('section gate refuses: { error } with no `wrote`, nothing upserted', async () => {
    h.gate = { ok: false, error: 'No edit access to this section.' }
    const r = await resendIncidentEmail('i1', {}, fd({}))
    expect(r).toEqual({ error: 'No edit access to this section.' })
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('F3: incident not found: refused BEFORE the defaults are saved — no `wrote`, nothing upserted', async () => {
    h.incident = null
    const r = await resendIncidentEmail('i1', {}, fd({ notification_emails: 'a@x.com' }))
    expect(r).toEqual({ error: 'Incident not found.' })
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('F3: no recipients (all groups off, empty To): refused BEFORE the defaults are saved — no `wrote`, nothing upserted', async () => {
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null }
    const off = Object.fromEntries(
      ['detachment_email', 'client_recipients', 'sa_ops', 'client_cc', 'client_bcc'].map((k) => [`include_${k}`, 'false']),
    )
    const r = await resendIncidentEmail('i1', {}, fd({ notification_emails: '', ...off }))
    expect(r).toEqual({ error: 'Add at least one recipient (all groups are off and the To box is empty).' })
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('F2: a review email still in flight: refused before the defaults are saved — no `wrote`, nothing upserted', async () => {
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null, status: 'email_sent', reviewed_at: new Date().toISOString(), last_emailed_at: null }
    const r = await resendIncidentEmail('i1', {}, fd({ notification_emails: 'a@x.com' }))
    expect(r).toEqual({ error: CI_REVIEW_EMAIL_IN_FLIGHT })
    expect(h.upsert).not.toHaveBeenCalled()
  })

  it('a send that can go out saves the defaults first: success has no `wrote`, and the upsert ran once', async () => {
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null, status: 'email_sent', reviewed_at: '2026-01-01T00:00:00Z', last_emailed_at: '2026-01-01T00:00:05Z' }
    const r = await resendIncidentEmail('i1', {}, fd({ notification_emails: 'a@x.com' }))
    expect(r).toMatchObject({ success: true })
    expect(h.upsert).toHaveBeenCalledTimes(1)
  })

  it('C7: a failed defaults upsert is logged ([ci-settings]) and does not change the result', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.upsertError = { message: 'rls denied' }
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null, status: 'email_sent', reviewed_at: '2026-01-01T00:00:00Z', last_emailed_at: '2026-01-01T00:00:05Z' }
    const r = await resendIncidentEmail('i1', {}, fd({ notification_emails: 'a@x.com' }))
    expect(r).toMatchObject({ success: true })
    expect(err.mock.calls.some((c) => String(c[0]).includes('[ci-settings]'))).toBe(true)
    err.mockRestore()
  })
})

// #2915: one send at a time per incident. The claim is taken after the pure checks and BEFORE the defaults are saved.
describe('resendIncidentEmail: the per-incident send claim', () => {
  const INC = { id: 'i1', submitted_by: 'u2', detachments: null, status: 'email_sent', reviewed_at: '2026-01-01T00:00:00Z', last_emailed_at: '2026-01-01T00:00:05Z', review_id: 'gen-1' }
  const send = () => resendIncidentEmail('i1', {}, fd({ notification_emails: 'a@x.com' }))

  it('claims for the status and review generation it read, then sends', async () => {
    h.incident = INC
    expect(await send()).toMatchObject({ success: true })
    expect(h.rpcCalls[0]).toEqual({ name: 'ci_claim_email_send', args: { p_incident_id: 'i1', p_expect_status: 'email_sent', p_expect_review_id: 'gen-1' } })
  })
  it('the row was reopened / re-reviewed since it was read (changed) → conflict copy, no defaults write, no send', async () => {
    h.incident = INC
    h.claim = { outcome: 'changed' }
    expect(await send()).toEqual({ error: CI_STATUS_CONFLICT })
    expect(h.upsert).not.toHaveBeenCalled()
  })
  it('another send holds the claim (in_flight) → the in-flight copy, no defaults write', async () => {
    h.incident = INC
    h.claim = { outcome: 'in_flight' }
    expect(await send()).toEqual({ error: CI_REVIEW_EMAIL_IN_FLIGHT })
    expect(h.upsert).not.toHaveBeenCalled()
  })
  it('denied (RLS refused the claim) → the permission copy, never the in-flight one', async () => {
    h.incident = INC
    h.claim = { outcome: 'denied' }
    expect(await send()).toEqual({ error: 'You no longer have permission to change this incident.' })
    expect(h.upsert).not.toHaveBeenCalled()
  })
  it('an old-code review still sending (recent reviewed_at, no last_emailed_at) is refused even when the claim is won', async () => {
    h.incident = { ...INC, reviewed_at: new Date().toISOString(), last_emailed_at: null }
    expect(await send()).toEqual({ error: CI_REVIEW_EMAIL_IN_FLIGHT })
    expect(h.rpcCalls).toEqual([])
  })
})

describe('resendIncidentEmailToLastRecipients: refuses a review email still in flight', () => {
  const snap = { to: ['a@x.com'] }
  it('recent reviewed_at with no later last_emailed_at: refused with the in-flight copy, nothing written', async () => {
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null, status: 'email_sent', reviewed_at: new Date().toISOString(), last_emailed_at: null, last_email_recipients: snap }
    const r = await resendIncidentEmailToLastRecipients('i1')
    expect(r).toEqual({ error: CI_REVIEW_EMAIL_IN_FLIGHT })
    expect(h.upsert).not.toHaveBeenCalled()
  })
  it('#2915: a changed row is refused with the conflict copy and nothing is sent; a held claim gets the in-flight copy', async () => {
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null, status: 'email_sent', reviewed_at: '2026-01-01T00:00:00Z', last_emailed_at: '2026-01-01T00:00:05Z', last_email_recipients: snap }
    h.claim = { outcome: 'changed' }
    expect(await resendIncidentEmailToLastRecipients('i1')).toEqual({ error: CI_STATUS_CONFLICT })
    h.claim = { outcome: 'in_flight' }
    expect(await resendIncidentEmailToLastRecipients('i1')).toEqual({ error: CI_REVIEW_EMAIL_IN_FLIGHT })
  })
  it('R1-B4: the claim names the recipient snapshot the replay read (last_emailed_at), so a send that finished since is a conflict, not a replay of old recipients', async () => {
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null, status: 'email_sent', reviewed_at: '2026-01-01T00:00:00Z', last_emailed_at: '2026-01-01T00:00:05Z', review_id: 'gen-1', last_email_recipients: snap }
    await resendIncidentEmailToLastRecipients('i1')
    expect(h.rpcCalls[0].args).toEqual({
      p_incident_id: 'i1', p_expect_status: 'email_sent', p_expect_review_id: 'gen-1',
      p_check_last_emailed: true, p_expect_last_emailed_at: '2026-01-01T00:00:05Z',
    })
  })
  it('R1-B6: an incident with a NULL status is claimed with a null expectation (never undefined, which drops the argument)', async () => {
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null, status: null, reviewed_at: null, last_emailed_at: '2026-01-01T00:00:05Z', last_email_recipients: snap }
    await resendIncidentEmailToLastRecipients('i1')
    await resendIncidentEmail('i1', {}, fd({ notification_emails: 'a@x.com' }))
    expect(h.rpcCalls.filter((c) => c.name === 'ci_claim_email_send').map((c) => c.args.p_expect_status)).toEqual([null, null])
  })
  it('R2-B2: a single resend on a Resolved incident writes its snapshot fenced on the claim token only, so a resolved/unresolved toggle mid-send cannot drop the recipients', async () => {
    // Catches: a status predicate on the post-send snapshot matching 0 rows after the toggle, losing recipients / messageId / last_emailed_at of a delivered resend.
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null, status: 'resolved', reviewed_at: null, last_emailed_at: null }
    await resendIncidentEmail('i1', {}, fd({ notification_emails: 'a@x.com' }))
    expect(h.snapshotFilters).toContainEqual(['eq', 'email_send_claim', 'tok'])
    expect(h.snapshotFilters?.some(([op, col]) => op === 'eq' && col === 'status')).toBe(false)
  })
  it('R3-B1: that same resend snapshot still excludes email_sent, so it cannot overwrite a review that moved the row there meanwhile', async () => {
    // Catches: a resend claimed on a Resolved row overwriting the recipients / messageId a newer (old-version) review just saved.
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null, status: 'resolved', reviewed_at: null, last_emailed_at: null }
    await resendIncidentEmail('i1', {}, fd({ notification_emails: 'a@x.com' }))
    expect(h.snapshotFilters).toContainEqual(['or', '', 'status.is.null,status.neq.email_sent'])
  })
  it('R1-B1: the same snapshot of a send claimed on a reviewed (email_sent) incident stays fenced on its status', async () => {
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null, status: 'email_sent', reviewed_at: '2026-01-01T00:00:00Z', last_emailed_at: '2026-01-01T00:00:05Z', last_email_recipients: snap }
    await resendIncidentEmailToLastRecipients('i1')
    expect(h.snapshotFilters).toContainEqual(['eq', 'status', 'email_sent'])
  })
  it('the review send finished (or the claim is old): the replay goes out', async () => {
    h.incident = { id: 'i1', submitted_by: 'u2', detachments: null, status: 'email_sent', reviewed_at: '2026-01-01T00:00:00Z', last_emailed_at: '2026-01-01T00:00:05Z', last_email_recipients: snap }
    expect(await resendIncidentEmailToLastRecipients('i1')).toMatchObject({ success: true, to: ['a@x.com'] })
  })
})

// Failure caught: a recipients read that failed is answered "Incident not found.", so the admin stops looking instead of
// trying again.
describe('resends: a failed read is not a missing incident', () => {
  const run = [
    ['resendIncidentEmail', () => resendIncidentEmail('i1', {}, fd({}))],
    ['resendIncidentEmailToLastRecipients', () => resendIncidentEmailToLastRecipients('i1')],
  ] as const

  it.each(run)('%s: failed contact read → retry text, nothing written', async (_name, send) => {
    const failed = createFakeSupabase(() => ({ error: { message: 'timeout' } }))
    h.admin = failed.client
    h.incident = { id: 'i1', status: 'email_sent', detachments: { id: 'd1', name: 'S' } }
    expect(await send()).toEqual({ error: 'Could not read the recipients. Nothing was sent. Try again.' })
    expect(h.upsert).not.toHaveBeenCalled()
    expect(h.rpcCalls).toEqual([])
  })

  it.each(run)('%s: no such incident still says so', async (_name, send) => {
    h.incidentError = { code: 'PGRST116', message: 'no rows' }
    expect(await send()).toEqual({ error: 'Incident not found.' })
  })
})
