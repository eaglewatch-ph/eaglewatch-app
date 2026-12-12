import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createFakeSupabase, hasFilter, type FakeOp, type FakeResult } from './fake-supabase'

const h = vi.hoisted(() => ({
  respond: (() => undefined) as (op: unknown) => unknown,
  client: null as unknown,
  send: vi.fn(),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
  requireSettingsEditAction: async () => ({ ok: true }),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/email', () => ({ sendIncidentEmail: h.send }))
vi.mock('@/lib/critical-incidents/incident-share-link', async (orig) => ({
  ...(await orig<object>()), resolveIncidentShareLink: vi.fn(async () => null),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(), hasAdminClient: () => false }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))

import { updateIncidentStatus } from '../actions'
import { logAuditEvent } from '@/lib/audit-log'
import { CI_EMAIL_SEND_INDETERMINATE, CI_REVIEW_CLAIM_LOST, CI_REVIEW_EMAIL_IN_FLIGHT, CI_STATUS_CONFLICT, CI_STATUS_RECHECK_FAILED } from '@/lib/critical-incidents/status-transition'

const PRIOR = { review_status: 'pending', reviewer_id: null, reviewed_at: null }
const EXISTING = { submitted_by: 'u2', resolved_at: '2026-10-01T00:00:00.000Z', status: 'resolved', assigned_to: null, review_id: 'gen-1', ...PRIOR }
const INCIDENT = {
  id: 'i1', submitted_by: 'u2', risk_category: 'red', incident_date: '2026-10-01', created_at: '2026-10-01T00:00:00Z',
  photo_urls: [], video_urls: [], cctv_form_url: null,
  detachments: { name: 'Store', email: null, client_email_recipients: [], client_id: 'c1', clients: { client_email_recipients: [], client_email_cc: [], client_email_bcc: [] } },
  security_assistants: { full_name: 'SA' },
}
function fd(e: Record<string, string>) { const f = new FormData(); for (const [k, v] of Object.entries(e)) f.set(k, v); return f }
const SEND = { new_status: 'email_sent', notification_emails: 'ops@x.ph' }

/** Default world: admin, incident resolved, every conditional write matches. */
function world(over: Partial<{
  claim: (op: FakeOp) => FakeResult; rollback: (op: FakeOp) => FakeResult; reread: unknown; rereadError: string
  existing: unknown; roles: string[]; snapshot: (op: FakeOp) => FakeResult; settings: (op: FakeOp) => FakeResult
  sendClaim: (op: FakeOp) => FakeResult; release: (op: FakeOp) => FakeResult
}> = {}) {
  return (op: FakeOp): FakeResult | undefined => {
    if (op.table === 'rpc:ci_claim_email_send' && over.sendClaim) return over.sendClaim(op)
    if (op.table === 'rpc:ci_release_email_send' && over.release) return over.release(op)
    if (op.table === 'profiles') return { data: { status: 'active', roles: over.roles ?? ['admin'] } }
    if (op.table === 'notification_settings' && over.settings) return over.settings(op)
    if (op.table === 'app_settings') return { data: { value: '' } }
    if (op.table === 'sa_critical_incidents' && op.kind === 'select') {
      if (op.columns?.startsWith('submitted_by, resolved_at')) return { data: over.existing ?? EXISTING }
      if (op.columns === 'status') return over.rereadError ? { error: { message: over.rereadError } } : { data: over.reread ?? null }
      return { data: INCIDENT }
    }
    if (op.table === 'sa_critical_incidents' && op.kind === 'update') {
      if (op.patch?.status === 'email_sent') return over.claim ? over.claim(op) : { data: [{ id: 'i1' }] }
      // the post-send snapshot is fenced on the claimed status too, so it is told apart by its patch, before the rollback
      if ('last_emailed_at' in (op.patch ?? {})) return over.snapshot ? over.snapshot(op) : { data: null }
      if (hasFilter(op, 'eq', 'status', 'email_sent')) return over.rollback ? over.rollback(op) : { data: [{ id: 'i1' }] }
      return { data: [{ id: 'i1' }] }
    }
    return { data: null }
  }
}
let fake: ReturnType<typeof createFakeSupabase>
function use(respond: (op: FakeOp) => FakeResult | undefined) { fake = createFakeSupabase(respond); h.client = fake.client }
const claims = () => fake.ops.filter((o) => o.kind === 'update' && o.patch?.status === 'email_sent')
const rpcs = (name: string) => fake.ops.filter((o) => o.table === `rpc:${name}`)
const snapshots = () => fake.ops.filter((o) => o.kind === 'update' && 'last_emailed_at' in (o.patch ?? {}))
const rollbacks = () => fake.ops.filter((o) => o.kind === 'update' && hasFilter(o, 'eq', 'status', 'email_sent') && !('last_emailed_at' in (o.patch ?? {})))

beforeEach(() => {
  vi.clearAllMocks()
  h.send.mockResolvedValue({ ok: true, providerMessageId: 'm1' })
  use(world())
})
afterEach(() => vi.restoreAllMocks())

describe('updateIncidentStatus → email_sent (claim-then-send)', () => {
  it('claims with a conditional UPDATE on status=resolved, then sends with an idempotency key', async () => {
    const r = await updateIncidentStatus('i1', {}, fd(SEND))
    expect(r).toEqual({ success: true })
    const [claim] = claims()
    expect(hasFilter(claim, 'eq', 'status', 'resolved')).toBe(true)
    expect(hasFilter(claim, 'is', 'deleted_at', null)).toBe(true)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send.mock.calls[0][0].idempotencyKey).toBe(`ci-review/i1/${claim.patch!.reviewed_at}`)
  })

  it('P2-9: the review claim never writes resolved_by', async () => {
    await updateIncidentStatus('i1', {}, fd(SEND))
    expect(claims()[0].patch).not.toHaveProperty('resolved_by')
  })

  it('concurrent claims: one send — the loser sees the conflict copy and sends nothing', async () => {
    let won = false
    use(world({
      claim: () => { if (won) return { data: [] }; won = true; return { data: [{ id: 'i1' }] } },
      reread: { status: 'email_sent' },
    }))
    const [a, b] = await Promise.all([updateIncidentStatus('i1', {}, fd(SEND)), updateIncidentStatus('i1', {}, fd(SEND))])
    expect([a, b]).toContainEqual({ success: true })
    expect([a, b]).toContainEqual({ error: CI_STATUS_CONFLICT })
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it('claim matched nothing because the incident is gone → "no longer exists", no send', async () => {
    use(world({ claim: () => ({ data: [] }), reread: null }))
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({ error: 'This incident no longer exists.' })
    expect(h.send).not.toHaveBeenCalled()
  })

  it('C6: claim lost and the row is back in Resolved (the winner\'s send failed and rolled back) → "someone else handled it", NOT the permission copy', async () => {
    use(world({ claim: () => ({ data: [] }), reread: { status: 'resolved' } }))
    const r = await updateIncidentStatus('i1', {}, fd(SEND))
    expect(r).toEqual({ error: CI_REVIEW_CLAIM_LOST })
    expect(CI_REVIEW_CLAIM_LOST).toBe('Someone else just handled this — refresh and try again.')
    expect(h.send).not.toHaveBeenCalled()
  })

  it('B3: the claim loser\'s status re-read FAILS → "couldn\'t check", a tagged log, never "no longer exists"', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    use(world({ claim: () => ({ data: [] }), rereadError: 'timeout' }))
    const r = await updateIncidentStatus('i1', {}, fd(SEND))
    expect(r).toEqual({ error: CI_STATUS_RECHECK_FAILED })
    expect(CI_STATUS_RECHECK_FAILED).toBe("Couldn't check this incident — refresh and try again.")
    expect(err.mock.calls.some((c) => String(c[0]).includes('[ci-status]'))).toBe(true)
    expect(h.send).not.toHaveBeenCalled()
  })

  it('no To recipient → refused with NO writes at all', async () => {
    const r = await updateIncidentStatus('i1', {}, fd({ new_status: 'email_sent', notification_emails: '', include_sa_ops: 'false', include_detachment_email: 'false', include_client_recipients: 'false' }))
    expect(r).toEqual({ error: 'Add at least one recipient (all groups are off and the To box is empty).' })
    expect(fake.ops.filter((o) => o.kind !== 'select')).toEqual([])
  })

  it('failed send rolls back: conditional on OUR claim, prior review state restored (never the notes), wrote:true', async () => {
    h.send.mockResolvedValue({ ok: false, error: 'Resend 422: invalid to' })
    const r = await updateIncidentStatus('i1', {}, fd(SEND))
    expect(r).toEqual({ error: 'The email could not be sent (Resend 422: invalid to). The incident is back in Resolved — fix the problem and try again.', wrote: true })
    const [claim] = claims()
    const [back] = rollbacks()
    // ONE write: the prior review state back AND the send claim freed, conditional on OUR token
    expect(back.patch).toEqual({ status: 'resolved', ...PRIOR, email_send_claim: null, email_send_claimed_at: null })
    expect(back.patch).not.toHaveProperty('reviewer_notes')
    expect(hasFilter(back, 'eq', 'email_send_claim', 'tok-1')).toBe(true)
    expect(hasFilter(claim, 'eq', 'email_send_claim', 'tok-1')).toBe(true)
  })

  it('failed send keeps the reviewer notes typed for it (owner decision 2026-10-07)', async () => {
    h.send.mockResolvedValue({ ok: false, error: 'Resend 422: invalid to' })
    await updateIncidentStatus('i1', {}, fd({ ...SEND, reviewer_notes: 'checked with the client' }))
    const [claim] = claims()
    const [back] = rollbacks()
    expect(claim.patch).toMatchObject({ reviewer_notes: 'checked with the client' }) // the claim saved them…
    expect(back.patch).not.toHaveProperty('reviewer_notes')                          // …and the rollback leaves them alone
  })

  it('C9: a send that THROWS is a failed send too (rolled back) — generic copy, the raw message only in the log', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.send.mockRejectedValue(new Error('socket hang up'))
    const r = await updateIncidentStatus('i1', {}, fd(SEND))
    expect(r).toEqual({ error: "The email couldn't be sent — try again. The incident is back in Resolved.", wrote: true })
    expect(JSON.stringify(r)).not.toContain('socket hang up')
    expect(rollbacks()).toHaveLength(1)
    expect(err.mock.calls.some((c) => String(c[0]).includes('[ci-status]') && String((c[1] as { error?: { message?: string } } | undefined)?.error?.message).includes('socket hang up'))).toBe(true)
  })

  it('C9: a thrown send whose rollback also fails → generic stranded copy', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.send.mockRejectedValue(new Error('socket hang up'))
    use(world({ rollback: () => ({ data: [] }) }))
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({
      error: "The email couldn't be sent, and the incident could not be moved back to Resolved — refresh and check it.", wrote: true,
    })
  })

  it('C7: the recipient defaults are saved AFTER the rollback, not before', async () => {
    h.send.mockResolvedValue({ ok: false, error: 'Resend 500' })
    await updateIncidentStatus('i1', {}, fd(SEND))
    const iRollback = fake.ops.findIndex((o) => o.kind === 'update' && hasFilter(o, 'eq', 'status', 'email_sent'))
    const iUpsert = fake.ops.findIndex((o) => o.kind === 'upsert' && o.table === 'notification_settings')
    expect(iRollback).toBeGreaterThan(-1)
    expect(iUpsert).toBeGreaterThan(iRollback)
  })

  it('C7: a failed defaults upsert is logged and does not change the result (sent / not sent)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    use(world({ settings: () => ({ error: { message: 'rls denied' } }) }))
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({ success: true })
    expect(err.mock.calls.some((c) => String(c[0]).includes('[ci-settings]'))).toBe(true)
    h.send.mockResolvedValue({ ok: false, error: 'Resend 500' })
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toMatchObject({ wrote: true, error: expect.stringContaining('Resend 500') })
  })

  it('C10: the post-send last_emailed UPDATE failing is logged and the email still counts as sent (no rollback)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    use(world({ snapshot: () => ({ error: { message: 'write failed' } }) }))
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({ success: true })
    expect(rollbacks()).toHaveLength(0)
    expect(err.mock.calls.some((c) => String(c[0]).includes('[ci-email]'))).toBe(true)
  })

  it('C10: a post-send step that THROWS never rolls a delivered email back', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(logAuditEvent).mockRejectedValueOnce(new Error('audit down'))
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({ success: true })
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(rollbacks()).toHaveLength(0)
    expect(err.mock.calls.some((c) => String(c[0]).includes('[ci-email]'))).toBe(true)
  })

  it('the admin\'s recipient choices are saved even when the send fails', async () => {
    h.send.mockResolvedValue({ ok: false, error: 'Resend 500' })
    await updateIncidentStatus('i1', {}, fd(SEND))
    const up = fake.ops.find((o) => o.kind === 'upsert' && o.table === 'notification_settings')
    expect(up?.patch).toMatchObject({ type: 'critical_incident', emails: 'ops@x.ph' })
  })

  it('rollback matched no row → different copy + [ci-status] log', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.send.mockResolvedValue({ ok: false, error: 'Email paused (master switch)' })
    use(world({ rollback: () => ({ data: [] }) }))
    const r = await updateIncidentStatus('i1', {}, fd(SEND))
    expect(r).toEqual({ error: 'The email could not be sent (Email paused (master switch)), and the incident could not be moved back to Resolved — refresh and check it.', wrote: true })
    expect(err.mock.calls.some((c) => String(c[0]).includes('[ci-status]'))).toBe(true)
  })

  it('rollback errored → same stranded copy + [ci-status] log', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.send.mockResolvedValue({ ok: false, error: 'Resend 500' })
    use(world({ rollback: () => ({ data: null, error: { message: 'db down' } }) }))
    const r = await updateIncidentStatus('i1', {}, fd(SEND))
    expect(r).toMatchObject({ wrote: true, error: expect.stringContaining('could not be moved back to Resolved') })
    expect(err.mock.calls.some((c) => String(c[0]).includes('[ci-status]'))).toBe(true)
  })

  it('retry after rollback: the incident is resolved again, so a second Send claims and sends', async () => {
    // Stateful fake: the row's status really moves. A claim wins only while the
    // row is 'resolved'; a rollback only undoes OUR claim. If the rollback never
    // ran, the second claim would find 'email_sent' and lose.
    let status = 'resolved'
    use((op) => {
      if (op.table === 'sa_critical_incidents' && op.kind === 'update') {
        if (op.patch?.status === 'email_sent') {
          if (status !== 'resolved') return { data: [] }
          status = 'email_sent'
          return { data: [{ id: 'i1' }] }
        }
        // the post-send snapshot is fenced on status = email_sent too, but it is not the rollback
        if (hasFilter(op, 'eq', 'status', 'email_sent') && !('last_emailed_at' in (op.patch ?? {}))) {
          if (status !== 'email_sent') return { data: [] }
          status = 'resolved'
          return { data: [{ id: 'i1' }] }
        }
      }
      if (op.table === 'sa_critical_incidents' && op.kind === 'select' && op.columns === 'status') return { data: { status } }
      return world()(op)
    })
    h.send.mockResolvedValueOnce({ ok: false, error: 'Resend 500' }).mockResolvedValueOnce({ ok: true })
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toMatchObject({ wrote: true })
    expect(status).toBe('resolved')
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({ success: true })
    expect(status).toBe('email_sent')
    expect(h.send).toHaveBeenCalledTimes(2)
  })
})

describe('updateIncidentStatus → resolved / unresolved (conditional too)', () => {
  it('unresolved → resolved writes resolved_by and is conditional on status=unresolved', async () => {
    use(world({ existing: { ...EXISTING, status: 'unresolved', resolved_at: null } }))
    expect(await updateIncidentStatus('i1', {}, fd({ new_status: 'resolved' }))).toEqual({ success: true })
    const w = fake.ops.find((o) => o.kind === 'update')!
    expect(w.patch).toMatchObject({ status: 'resolved', resolved_by: 'u1' })
    expect(hasFilter(w, 'eq', 'status', 'unresolved')).toBe(true)
  })
  it('a concurrent change in between → conflict copy', async () => {
    use((op) => {
      if (op.kind === 'update') return { data: [] }
      if (op.columns === 'status') return { data: { status: 'resolved' } }
      return world({ existing: { ...EXISTING, status: 'unresolved' } })(op)
    })
    expect(await updateIncidentStatus('i1', {}, fd({ new_status: 'resolved' }))).toEqual({ error: CI_STATUS_CONFLICT })
  })
  it('the plain toggle path (not the claim) keeps the permission refusal when the row is unchanged', async () => {
    // resolved → unresolved: the conditional write matched nothing, yet the row is still 'resolved'.
    use((op) => {
      if (op.kind === 'update') return { data: [] }
      if (op.columns === 'status') return { data: { status: 'resolved' } }
      return world()(op)
    })
    expect(await updateIncidentStatus('i1', {}, fd({ new_status: 'unresolved' }))).toEqual({ error: 'You no longer have permission to change this incident.' })
  })
  it('C8: a NON-admin submitter can toggle resolved → unresolved, and the write is conditional on status', async () => {
    use(world({ roles: ['sa'], existing: { ...EXISTING, submitted_by: 'u1', status: 'resolved' } }))
    expect(await updateIncidentStatus('i1', {}, fd({ new_status: 'unresolved' }))).toEqual({ success: true })
    const w = fake.ops.find((o) => o.kind === 'update')!
    expect(w.patch).toMatchObject({ status: 'unresolved' })
    expect(hasFilter(w, 'eq', 'status', 'resolved')).toBe(true)
    expect(hasFilter(w, 'is', 'deleted_at', null)).toBe(true)
  })
  it('C8: a non-admin who is neither submitter nor assignee is refused with no write', async () => {
    use(world({ roles: ['sa'] }))
    expect(await updateIncidentStatus('i1', {}, fd({ new_status: 'unresolved' }))).toEqual({ error: 'Permission denied.' })
    expect(fake.ops.filter((o) => o.kind !== 'select')).toEqual([])
  })
  it('same status with no notes → success with no write', async () => {
    expect(await updateIncidentStatus('i1', {}, fd({ new_status: 'resolved' }))).toEqual({ success: true })
    expect(fake.ops.filter((o) => o.kind === 'update')).toEqual([])
  })
  it('an unknown new_status is refused before anything is written', async () => {
    expect(await updateIncidentStatus('i1', {}, fd({ new_status: 'bogus' }))).toEqual({ error: 'Pick a status.' })
    expect(fake.ops.filter((o) => o.kind !== 'select')).toEqual([])
  })
})

// #2915: one email send at a time per incident (review AND resend share the claim ci_claim_email_send).
describe('updateIncidentStatus → email_sent: the per-incident send claim', () => {
  it('claims for status resolved + the review generation it read, BEFORE the review UPDATE; the UPDATE carries a fresh review_id and our token', async () => {
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({ success: true })
    const [c] = rpcs('ci_claim_email_send')
    expect(c.rpc!.args).toEqual({ p_incident_id: 'i1', p_expect_status: 'resolved', p_expect_review_id: 'gen-1' })
    expect(fake.ops.indexOf(c)).toBeLessThan(fake.ops.indexOf(claims()[0]))
    expect(claims()[0].patch).toMatchObject({ review_id: expect.stringMatching(/^[0-9a-f-]{36}$/) })
    expect(claims()[0].patch!.review_id).not.toBe('gen-1')
    expect(hasFilter(claims()[0], 'eq', 'email_send_claim', 'tok-1')).toBe(true)
  })
  it('a live claim held by another send (in_flight) → in-flight copy; no review UPDATE, no send', async () => {
    use(world({ sendClaim: () => ({ data: [{ outcome: 'in_flight', token: null }] }) }))
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({ error: CI_REVIEW_EMAIL_IN_FLIGHT })
    expect(claims()).toHaveLength(0)
    expect(h.send).not.toHaveBeenCalled()
  })
  it('re-reviewed / reopened since it was read (changed) → conflict copy, no send; gone → not found; denied → permission copy', async () => {
    for (const [outcome, error] of [
      ['changed', CI_STATUS_CONFLICT], ['gone', 'This incident no longer exists.'], ['denied', 'You no longer have permission to change this incident.'],
    ]) {
      use(world({ sendClaim: () => ({ data: [{ outcome, token: null }] }) }))
      expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({ error })
    }
    expect(h.send).not.toHaveBeenCalled()
  })
  it('a claim RPC that errors shows a fixed sentence (never the database text), nothing is written or sent', async () => {
    // Catches: the raw database error message (table / constraint names) reaching the user.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    use(world({ sendClaim: () => ({ error: { message: 'rpc down' } }) }))
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({ error: "Couldn't start sending this email — refresh and try again." })
    expect(claims()).toHaveLength(0)
    expect(h.send).not.toHaveBeenCalled()
  })
  it('the review UPDATE matched nothing after a won claim → the claim is released and the conflict is explained', async () => {
    use(world({ claim: () => ({ data: [] }), reread: { status: 'email_sent' } }))
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({ error: CI_STATUS_CONFLICT })
    expect(rpcs('ci_release_email_send').map((o) => o.rpc!.args)).toEqual([{ p_incident_id: 'i1', p_token: 'tok-1' }])
    expect(h.send).not.toHaveBeenCalled()
  })
  it('a delivered send: the snapshot UPDATE is fenced by our token and clears the claim itself (no extra release call)', async () => {
    await updateIncidentStatus('i1', {}, fd(SEND))
    const [snap] = snapshots()
    expect(hasFilter(snap, 'eq', 'email_send_claim', 'tok-1')).toBe(true)
    expect(snap.patch).toMatchObject({ email_send_claim: null, email_send_claimed_at: null })
    expect(rpcs('ci_release_email_send')).toHaveLength(0)
  })
  it('a failed send: the snapshot keeps the claim (the rollback frees it) — it never clears the claim of a send that did not go out', async () => {
    h.send.mockResolvedValue({ ok: false, error: 'Resend 500' })
    await updateIncidentStatus('i1', {}, fd(SEND))
    expect(snapshots()[0].patch).not.toHaveProperty('email_send_claim')
  })
  it('the send runs under a deadline (claim + lease - 2 min) so it cannot outlive its lease', async () => {
    const before = Date.now()
    await updateIncidentStatus('i1', {}, fd(SEND))
    const { notAfter } = h.send.mock.calls[0][0] as { notAfter: number }
    expect(notAfter).toBeGreaterThanOrEqual(before + 8 * 60_000)
    expect(notAfter).toBeLessThanOrEqual(Date.now() + 8 * 60_000)
  })
  it('a release that THROWS (after a delivered email) changes nothing: success, no rollback, one send', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    // snapshot write errors ⇒ the code releases the claim; that release throws
    use(world({ snapshot: () => ({ error: { message: 'write failed' } }), release: () => { throw new Error('rpc exploded') } }))
    expect(await updateIncidentStatus('i1', {}, fd(SEND))).toEqual({ success: true })
    expect(rollbacks()).toHaveLength(0)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(err.mock.calls.some((c) => String(c[0]).includes('[ci-email]'))).toBe(true)
  })
})

// #3010 round 1 (R1-B1, B2, B5, F1): what a review does around a failed or unconfirmed send.
describe('updateIncidentStatus → email_sent: review-round fixes', () => {
  it('R1-B5: the rollback is fenced on the review it made (reviewed_at + reviewer_id) next to the token', async () => {
    // Catches: a failed sender undoing another admin\'s completed review during the mixed-deploy window (a review by the previous
    // deploy leaves our token in place; only reviewed_at / reviewer_id tell the two reviews apart).
    h.send.mockResolvedValue({ ok: false, error: 'Resend 500' })
    await updateIncidentStatus('i1', {}, fd(SEND))
    const [claim] = claims()
    const [back] = rollbacks()
    expect(hasFilter(back, 'eq', 'reviewed_at', claim.patch!.reviewed_at)).toBe(true)
    expect(hasFilter(back, 'eq', 'reviewer_id', 'u1')).toBe(true)
    expect(hasFilter(back, 'eq', 'email_send_claim', 'tok-1')).toBe(true)
  })

  it('R1-F1: a rollback that does not apply frees the claim (token-fenced release), so the stranded row is repairable at once', async () => {
    // Catches: "An email is still being sent" refusing the repair of a stranded row for the rest of the 10 minute lease.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    h.send.mockResolvedValue({ ok: false, error: 'Resend 500' })
    use(world({ rollback: () => ({ data: [] }) }))
    const r = await updateIncidentStatus('i1', {}, fd(SEND))
    expect(r).toMatchObject({ wrote: true, error: expect.stringContaining('could not be moved back to Resolved') })
    expect(rpcs('ci_release_email_send').map((o) => o.rpc!.args)).toEqual([{ p_incident_id: 'i1', p_token: 'tok-1' }])
  })

  it('R1-B2: a provider TIMEOUT is not a failed send: no rollback, the claim is freed, the user is told it may have been sent', async () => {
    // Catches: a timeout after the provider accepted the mail rolling the review back and inviting an immediate second send.
    h.send.mockResolvedValue({ ok: false, error: CI_EMAIL_SEND_INDETERMINATE, indeterminate: true })
    const r = await updateIncidentStatus('i1', {}, fd(SEND))
    expect(r).toEqual({ error: `${CI_EMAIL_SEND_INDETERMINATE} The incident stays Reviewed & Emailed.`, wrote: true })
    expect(rollbacks()).toHaveLength(0)
    expect(rpcs('ci_release_email_send').map((o) => o.rpc!.args)).toEqual([{ p_incident_id: 'i1', p_token: 'tok-1' }])
    expect(h.send).toHaveBeenCalledTimes(1)
  })

  it('R1-B1: the post-send snapshot is fenced on the status the send was claimed for, and a refused snapshot of a delivered send frees the claim', async () => {
    // Catches: a send resuming after a reopen (lease already over) and recording itself on the reopened row, claim left held.
    await updateIncidentStatus('i1', {}, fd(SEND))
    expect(hasFilter(snapshots()[0], 'eq', 'status', 'email_sent')).toBe(true)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    use(world({ snapshot: () => ({ data: [] }) }))
    await updateIncidentStatus('i1', {}, fd(SEND))
    expect(rpcs('ci_release_email_send')).toHaveLength(1)
  })
})
