import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createFakeSupabase, hasFilter, type FakeOp, type FakeResult } from './fake-supabase'

const h = vi.hoisted(() => ({ client: null as unknown, admin: null as unknown, send: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
  requireSettingsEditAction: async () => ({ ok: true }),
}))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<object>()), logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/notifications/email', () => ({ emailDeliveryAvailable: vi.fn(async () => true) }))
vi.mock('@/lib/email', () => ({ sendIncidentEmail: h.send }))
vi.mock('@/lib/critical-incidents/incident-share-link', async (orig) => ({ ...(await orig<object>()), resolveIncidentShareLink: vi.fn(async () => null) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin, hasAdminClient: () => false }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.client }))

import { bulkUpdateIncidentStatus, bulkReopenIncidents, bulkResendIncidentEmail } from '../actions'
import { formatCiBulkSummary } from '@/lib/critical-incidents/bulk-summary'
import { CI_BULK_READ_FAILED, CI_REVIEW_EMAIL_IN_FLIGHT } from '@/lib/critical-incidents/status-transition'

const mk = (id: string, status: string) => ({
  id, status, submitted_by: 'u2', risk_category: 'red', incident_date: '2026-10-01', created_at: '2026-10-01T00:00:00Z',
  photo_urls: [], video_urls: [], cctv_form_url: null, review_status: 'pending', reviewer_id: null, reviewed_at: null,
  detachments: { name: 'S', email: null, client_email_recipients: [], client_id: 'c1', clients: { client_email_recipients: [], client_email_cc: [], client_email_bcc: [] } },
  security_assistants: { full_name: 'SA' },
})
type Row = Omit<ReturnType<typeof mk>, 'reviewed_at' | 'detachments'> & {
  reviewed_at: string | null; last_emailed_at?: string | null
  review_id?: string | null; email_send_claim?: string | null; email_send_claimed_at?: string | null
  detachments: Omit<ReturnType<typeof mk>['detachments'], 'client_email_recipients'> & { client_email_recipients: string[] }
}
let rows: Row[] = []
let fake: ReturnType<typeof createFakeSupabase>
function use(over: (op: FakeOp) => FakeResult | undefined = () => undefined) {
  fake = createFakeSupabase((op) => {
    const o = over(op); if (o) return o
    if (op.table === 'profiles') return { data: { status: 'active', roles: ['admin'] } }
    if (op.table === 'app_settings') return { data: { value: '' } }
    if (op.table === 'sa_critical_incidents' && op.kind === 'select') {
      const inF = op.filters.find((f) => f[0] === 'in')
      const ids = (inF?.[2] as string[]) ?? []
      return { data: rows.filter((r) => ids.includes(r.id)) }
    }
    if (op.table === 'sa_critical_incidents' && op.kind === 'update') {
      const inF = op.filters.find((f) => f[0] === 'in')
      const idF = op.filters.find((f) => f[0] === 'eq' && f[1] === 'id')
      const ids = inF ? (inF[2] as string[]) : idF ? [idF[2] as string] : []
      return { data: ids.map((id) => ({ id })) }
    }
    return { data: null }
  })
  h.client = fake.client
}
const updates = () => fake.ops.filter((o) => o.kind === 'update' && o.patch && 'status' in o.patch)

beforeEach(() => { vi.clearAllMocks(); h.send.mockResolvedValue({ ok: true }); rows = []; use() })

describe('bulk caps and reads', () => {
  it('status batch over 200 → error, nothing read or written', async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `i${i}`)
    expect(await bulkUpdateIncidentStatus(ids, 'resolved')).toEqual({ error: 'You selected 201 incidents. Change at most 200 in one batch — narrow the selection.' })
    expect(fake.ops.filter((o) => o.table === 'sa_critical_incidents')).toEqual([])
  })
  it('email batch over 50 → error', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `i${i}`)
    expect(await bulkUpdateIncidentStatus(ids, 'email_sent', 'ops@x.ph')).toMatchObject({ error: expect.stringContaining('Email at most 50') })
    expect(await bulkResendIncidentEmail(ids, 'ops@x.ph')).toMatchObject({ error: expect.stringContaining('Email at most 50') })
  })
  it('duplicates do not count toward the cap', async () => {
    rows = [mk('a', 'unresolved')]
    expect(await bulkUpdateIncidentStatus(Array(300).fill('a'), 'resolved')).toEqual({ ok: true, processed: 1, skipped: 0, failed: 0, failedIds: [] })
  })
  it('a read error → CI_BULK_READ_FAILED and NO writes', async () => {
    rows = [mk('a', 'unresolved')]
    use((op) => (op.kind === 'select' && op.table === 'sa_critical_incidents' ? { error: { message: 'timeout' } } : undefined))
    expect(await bulkUpdateIncidentStatus(['a'], 'resolved')).toEqual({ error: CI_BULK_READ_FAILED })
    expect(updates()).toEqual([])
  })
})

describe('mark resolved / reopen: conditional chunked writes', () => {
  it('70 eligible → two chunks, each conditional on status=unresolved; ineligible counted as skipped', async () => {
    rows = [...Array.from({ length: 70 }, (_, i) => mk(`u${i}`, 'unresolved')), mk('r0', 'resolved')]
    const r = await bulkUpdateIncidentStatus(rows.map((x) => x.id), 'resolved')
    expect(r).toEqual({ ok: true, processed: 70, skipped: 1, failed: 0, failedIds: [] })
    expect(updates()).toHaveLength(2)
    expect(updates().every((u) => hasFilter(u, 'eq', 'status', 'unresolved'))).toBe(true)
    expect(updates()[0].patch).toMatchObject({ status: 'resolved', resolved_by: 'u1' })
  })
  it('someone changed some rows first → those come back skipped, not processed', async () => {
    rows = ['a', 'b', 'c'].map((id) => mk(id, 'unresolved'))
    use((op) => (op.kind === 'update' ? { data: [{ id: 'a' }] } : undefined))
    expect(await bulkUpdateIncidentStatus(['a', 'b', 'c'], 'resolved')).toEqual({ ok: true, processed: 1, skipped: 2, failed: 0, failedIds: [] })
  })
  it('a chunk write error → those rows counted failed, the run continues', async () => {
    rows = Array.from({ length: 60 }, (_, i) => mk(`u${i}`, 'unresolved'))
    let n = 0
    use((op) => (op.kind === 'update' ? (n++ === 0 ? { error: { message: 'deadlock' } } : undefined) : undefined))
    expect(await bulkUpdateIncidentStatus(rows.map((x) => x.id), 'resolved')).toEqual({ ok: true, processed: 10, skipped: 0, failed: 50, failedIds: rows.slice(0, 50).map((x) => x.id) })
  })
  it('reopen email_sent → resolved resets the review, conditional on status=email_sent', async () => {
    rows = [mk('s', 'email_sent')]
    expect(await bulkReopenIncidents(['s'], 'resolved')).toEqual({ ok: true, processed: 1, skipped: 0, failed: 0, failedIds: [] })
    expect(hasFilter(updates()[0], 'eq', 'status', 'email_sent')).toBe(true)
    expect(updates()[0].patch).toMatchObject({ status: 'resolved', review_status: 'pending', reviewer_id: null })
  })
})

describe('review & email: per-row claim-then-send', () => {
  it('sends only after a won claim; a lost claim is skipped; a failed send is rolled back and counted failed', async () => {
    rows = ['a', 'b', 'c'].map((id) => mk(id, 'resolved'))
    use((op) => {
      if (op.kind === 'update' && op.patch?.status === 'email_sent' && hasFilter(op, 'eq', 'id', 'b')) return { data: [] } // lost race
      return undefined
    })
    h.send.mockImplementation(async (p: { incidentId: string }) => (p.incidentId === 'c' ? { ok: false, error: 'Resend 500' } : { ok: true }))
    const r = await bulkUpdateIncidentStatus(['a', 'b', 'c'], 'email_sent', 'ops@x.ph')
    expect(r).toEqual({ ok: true, processed: 1, skipped: 1, failed: 1, skippedNoRecipients: 0, rollbackFailed: 0, failedIds: ['c'] })
    expect(h.send).toHaveBeenCalledTimes(2) // a and c — never b
    expect(h.send.mock.calls.map((c) => c[0].idempotencyKey)).toEqual([
      expect.stringMatching(/^ci-bulk\/a\//), expect.stringMatching(/^ci-bulk\/c\//),
    ])
    const rollback = fake.ops.find((o) => o.kind === 'update' && o.patch?.status === 'resolved' && hasFilter(o, 'eq', 'id', 'c'))
    expect(rollback && hasFilter(rollback, 'eq', 'status', 'email_sent')).toBe(true)
  })
  it('a row with nobody on To is skipped BEFORE any claim (per-row check)', async () => {
    rows = [mk('a', 'resolved')]
    const r = await bulkUpdateIncidentStatus(['a'], 'email_sent', '', '', '', {
      detachment_email: { include: false, channel: 'to' }, client_recipients: { include: false, channel: 'to' },
      sa_ops: { include: false, channel: 'to' }, client_cc: { include: true, channel: 'cc' }, client_bcc: { include: true, channel: 'bcc' },
    })
    // cc/bcc groups are ON, so the coarse batch pre-check passes (AUTO_GROUP_KEYS includes them);
    // the per-row resolveIncidentRecipientSet(...).to is empty → counted, never claimed, never sent.
    expect(r).toEqual({ ok: true, processed: 0, skipped: 0, failed: 0, skippedNoRecipients: 1, rollbackFailed: 0, failedIds: [] })
    expect(updates()).toEqual([])
    expect(h.send).not.toHaveBeenCalled()
  })
  it('all groups off + empty To → the coarse pre-check refuses the batch with no DB work', async () => {
    rows = [mk('a', 'resolved')]
    const r = await bulkUpdateIncidentStatus(['a'], 'email_sent', '', '', '', {
      detachment_email: { include: false, channel: 'to' }, client_recipients: { include: false, channel: 'to' },
      sa_ops: { include: false, channel: 'to' }, client_cc: { include: false, channel: 'cc' }, client_bcc: { include: false, channel: 'bcc' },
    })
    expect(r).toEqual({ error: 'Add at least one recipient — all category toggles are off and the To box is empty.' })
    expect(fake.ops.filter((o) => o.table === 'sa_critical_incidents')).toEqual([])
    expect(fake.ops.filter((o) => o.table === 'notification_settings')).toEqual([])
  })
  it('a refused review batch (read error) does not overwrite the saved recipient defaults', async () => {
    rows = [mk('a', 'resolved')]
    use((op) => (op.kind === 'select' && op.table === 'sa_critical_incidents' ? { error: { message: 'timeout' } } : undefined))
    expect(await bulkUpdateIncidentStatus(['a'], 'email_sent', 'ops@x.ph')).toEqual({ error: CI_BULK_READ_FAILED })
    expect(fake.ops.filter((o) => o.table === 'notification_settings')).toEqual([])
  })
})

describe('review & email: send throws, rollback fails, count invariant', () => {
  it('A1: a claim that errors is failed AND in failedIds; a lost claim is skipped and is not', async () => {
    rows = ['a', 'b', 'c'].map((id) => mk(id, 'resolved'))
    use((op) => {
      if (op.kind === 'update' && op.patch?.status === 'email_sent' && hasFilter(op, 'eq', 'id', 'a')) return { error: { message: 'deadlock' } }
      if (op.kind === 'update' && op.patch?.status === 'email_sent' && hasFilter(op, 'eq', 'id', 'b')) return { data: [] }
      return undefined
    })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await bulkUpdateIncidentStatus(['a', 'b', 'c'], 'email_sent', 'ops@x.ph')
    err.mockRestore()
    expect(r).toEqual({ ok: true, processed: 1, skipped: 1, failed: 1, skippedNoRecipients: 0, rollbackFailed: 0, failedIds: ['a'] })
  })
  it('a send that THROWS is counted failed and the claim is rolled back', async () => {
    rows = [mk('a', 'resolved')]
    h.send.mockRejectedValue(new Error('socket hang up'))
    const r = await bulkUpdateIncidentStatus(['a'], 'email_sent', 'ops@x.ph')
    expect(r).toEqual({ ok: true, processed: 0, skipped: 0, failed: 1, skippedNoRecipients: 0, rollbackFailed: 0, failedIds: ['a'] })
    const rollback = fake.ops.find((o) => o.kind === 'update' && o.patch?.status === 'resolved' && hasFilter(o, 'eq', 'id', 'a'))
    expect(rollback && hasFilter(rollback, 'eq', 'status', 'email_sent')).toBe(true)
  })
  it('a send that fails AND a rollback that matches no row → rollbackFailed (its own bucket), not failed', async () => {
    rows = ['a', 'b', 'c', 'd'].map((id) => mk(id, 'resolved'))
    use((op) => {
      // rollback of 'c' matches nothing (somebody moved it); the others roll back fine
      if (op.kind === 'update' && op.patch?.status === 'resolved' && hasFilter(op, 'eq', 'id', 'c')) return { data: [] }
      return undefined
    })
    h.send.mockImplementation(async (p: { incidentId: string }) => (p.incidentId === 'a' ? { ok: true } : { ok: false, error: 'Resend 500' }))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await bulkUpdateIncidentStatus(['a', 'b', 'c', 'd'], 'email_sent', 'ops@x.ph')
    err.mockRestore()
    expect(r).toEqual({ ok: true, processed: 1, skipped: 0, failed: 2, skippedNoRecipients: 0, rollbackFailed: 1, failedIds: ['b', 'c', 'd'] })
    // the sum invariant: every unique id lands in exactly one bucket
    if (!('ok' in r)) throw new Error('unreachable')
    expect(r.processed + r.skipped + r.failed + (r.skippedNoRecipients ?? 0) + (r.rollbackFailed ?? 0)).toBe(4)
    expect(formatCiBulkSummary('email_sent', r)).toEqual({
      tone: 'error',
      message: 'Reviewed & emailed 1 · 2 not sent — left in Resolved & Pending Review · 1 not sent and could not be moved back — check Reviewed & Emailed',
    })
  })
})

describe('C7: the bulk recipient-defaults upsert is checked', () => {
  it('an upsert error is logged ([ci-settings]) and the batch result is unchanged (review + resend)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    rows = [mk('a', 'resolved'), mk('b', 'email_sent')]
    use((op) => (op.table === 'notification_settings' ? { error: { message: 'rls denied' } } : undefined))
    expect(await bulkUpdateIncidentStatus(['a'], 'email_sent', 'ops@x.ph')).toEqual({ ok: true, processed: 1, skipped: 0, failed: 0, skippedNoRecipients: 0, rollbackFailed: 0, failedIds: [] })
    expect(await bulkResendIncidentEmail(['b'], 'ops@x.ph')).toEqual({ ok: true, processed: 1, skipped: 0, failed: 0, skippedNoRecipients: 0, failedIds: [] })
    expect(err.mock.calls.filter((c) => String(c[0]).includes('[ci-settings]'))).toHaveLength(2)
    err.mockRestore()
  })
})

describe('F2: resend skips a row whose review email is still being sent', () => {
  const minsAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
  const inFlightRow = (id: string) => ({ ...mk(id, 'email_sent'), reviewed_at: minsAgo(0.5) })

  it('recent reviewed_at and no last_emailed_at → skipped, not sent; others still go', async () => {
    rows = [inFlightRow('a'), mk('b', 'email_sent')]
    expect(await bulkResendIncidentEmail(['a', 'b'], 'ops@x.ph')).toEqual({ ok: true, processed: 1, skipped: 0, failed: 0, skippedNoRecipients: 0, skippedInFlight: 1, failedIds: [] })
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send.mock.calls[0][0].incidentId).toBe('b')
  })
  it('the review send finished (last_emailed_at >= reviewed_at), or the claim is old (stranded) → resent', async () => {
    const reviewed = minsAgo(1)
    rows = [
      { ...mk('done', 'email_sent'), reviewed_at: reviewed, last_emailed_at: minsAgo(0.5) },
      { ...mk('stranded', 'email_sent'), reviewed_at: minsAgo(10), last_emailed_at: null },
    ]
    expect(await bulkResendIncidentEmail(['done', 'stranded'], 'ops@x.ph')).toEqual({ ok: true, processed: 2, skipped: 0, failed: 0, skippedNoRecipients: 0, failedIds: [] })
  })
  it('every selected row in flight → success counts (0 processed, all skippedInFlight), defaults NOT overwritten, nothing sent', async () => {
    rows = [inFlightRow('a'), inFlightRow('b'), mk('c', 'resolved')]
    const r = await bulkResendIncidentEmail(['a', 'b', 'c'], 'ops@x.ph')
    expect(r).toEqual({ ok: true, processed: 0, skipped: 1, failed: 0, skippedNoRecipients: 0, skippedInFlight: 2, failedIds: [] })
    expect(formatCiBulkSummary('resend', r)).toEqual({ tone: 'warning', message: '1 skipped (already changed) · 2 skipped (an email is still being sent)' })
    expect(fake.ops.filter((o) => o.table === 'notification_settings')).toEqual([])
    expect(h.send).not.toHaveBeenCalled()
  })
})

describe('reopen resolved → unresolved', () => {
  it('steps a resolved row back to unresolved, conditional on status=resolved', async () => {
    rows = [mk('r', 'resolved'), mk('u', 'unresolved')]
    expect(await bulkReopenIncidents(['r', 'u'], 'unresolved')).toEqual({ ok: true, processed: 1, skipped: 1, failed: 0, failedIds: [] })
    expect(updates()).toHaveLength(1)
    expect(hasFilter(updates()[0], 'eq', 'status', 'resolved')).toBe(true)
    expect(updates()[0].patch).toMatchObject({ status: 'unresolved' })
  })
})

describe('a read failure on a LATER chunk fails the whole request', () => {
  it('60 ids, the second chunk\'s read errors → CI_BULK_READ_FAILED, nothing written (status batch)', async () => {
    rows = Array.from({ length: 60 }, (_, i) => mk(`u${i}`, 'unresolved'))
    use((op) => {
      if (op.kind !== 'select' || op.table !== 'sa_critical_incidents') return undefined
      const ids = (op.filters.find((f) => f[0] === 'in')?.[2] as string[]) ?? []
      return ids.includes('u55') ? { error: { message: 'timeout' } } : undefined
    })
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await bulkUpdateIncidentStatus(rows.map((x) => x.id), 'resolved')).toEqual({ error: CI_BULK_READ_FAILED })
    err.mockRestore()
    expect(updates()).toEqual([])
  })
})

describe('resend: counts are honest', () => {
  it('not-email_sent rows are skipped, failures counted, each send keyed', async () => {
    rows = [mk('a', 'email_sent'), mk('b', 'email_sent'), mk('c', 'resolved')]
    h.send.mockImplementation(async (p: { incidentId: string }) => (p.incidentId === 'b' ? { ok: false, error: 'x' } : { ok: true }))
    expect(await bulkResendIncidentEmail(['a', 'b', 'c'], 'ops@x.ph')).toEqual({ ok: true, processed: 1, skipped: 1, failed: 1, skippedNoRecipients: 0, failedIds: ['b'] })
    expect(h.send.mock.calls[0][0].idempotencyKey).toMatch(/^ci-bulk-resend\/a\//)
    expect(updates()).toEqual([]) // a resend never changes status
  })
  it('A2: a row with nobody on To is skipped (no recipients), not failed, and never dispatches', async () => {
    // Batch To is blank and the groups are on: only a row with its own client list has a To.
    const withTo = { ...mk('a', 'email_sent'), detachments: { ...mk('a', 'email_sent').detachments, client_email_recipients: ['c@client.ph'] } }
    rows = [withTo, mk('b', 'email_sent'), mk('c', 'resolved')]
    const r = await bulkResendIncidentEmail(['a', 'b', 'c'], '')
    expect(r).toEqual({ ok: true, processed: 1, skipped: 1, failed: 0, skippedNoRecipients: 1, failedIds: [] })
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send.mock.calls[0][0].incidentId).toBe('a')
    if (!('ok' in r)) throw new Error('unreachable')
    expect(r.processed + r.skipped + r.failed + (r.skippedNoRecipients ?? 0)).toBe(3)
    expect(formatCiBulkSummary('resend', r)).toEqual({ tone: 'warning', message: 'Resent 1 email · 1 skipped (already changed) · 1 skipped (no recipients)' })
  })
  it('A1: a send that throws is in failedIds; no-To and in-flight skips never are', async () => {
    const inFlight = { ...mk('f', 'email_sent'), reviewed_at: new Date(Date.now() - 30_000).toISOString() }
    const noTo = mk('n', 'email_sent')
    const withTo = (id: string) => ({ ...mk(id, 'email_sent'), detachments: { ...mk(id, 'email_sent').detachments, client_email_recipients: ['c@client.ph'] } })
    rows = [withTo('ok'), withTo('boom'), withTo('bad'), noTo, inFlight]
    h.send.mockImplementation(async (p: { incidentId: string }) => {
      if (p.incidentId === 'boom') throw new Error('socket hang up')
      return p.incidentId === 'bad' ? { ok: false, error: 'x' } : { ok: true }
    })
    const r = await bulkResendIncidentEmail(['ok', 'boom', 'bad', 'n', 'f'], '')
    expect(r).toEqual({ ok: true, processed: 1, skipped: 0, failed: 2, skippedNoRecipients: 1, skippedInFlight: 1, failedIds: ['boom', 'bad'] })
  })
  it('no qualifying rows → refused, and the saved recipient defaults are NOT overwritten', async () => {
    rows = [mk('c', 'resolved')]
    expect(await bulkResendIncidentEmail(['c'], 'ops@x.ph')).toMatchObject({ error: expect.stringContaining('none of the selected qualify') })
    expect(fake.ops.filter((o) => o.table === 'notification_settings')).toEqual([])
    expect(h.send).not.toHaveBeenCalled()
  })
})

// A deactivated / pending / rejected profile keeps its stored roles: the bulk gate refuses it exactly like a role-less caller.
describe('bulk gate: an inactive admin-tier profile', () => {
  it.each([['inactive'], ['pending'], ['rejected']])('a %s admin is refused like a role-less caller: nothing read, nothing written', async (status) => {
    use((op) => (op.table === 'profiles' ? { data: { status, roles: ['admin', 'super_admin', 'department_manager'] } } : undefined))
    const refused = await bulkUpdateIncidentStatus(['i1'], 'resolved')
    expect(refused).toEqual({ error: 'Admin access required.' })
    expect(fake.ops.filter((o) => o.table === 'sa_critical_incidents')).toEqual([])
    use((op) => (op.table === 'profiles' ? { data: { status: 'active', roles: [] } } : undefined))
    expect(await bulkUpdateIncidentStatus(['i1'], 'resolved')).toEqual(refused)
  })
})

// #2915: the per-incident send claim in the bulk paths. Rows are keyed by id in the fake's claim answers.
describe('bulk review & resend: the per-incident send claim', () => {
  const claimOf = (answers: Record<string, string | { error: string }>) => (op: FakeOp): FakeResult | undefined => {
    if (op.table !== 'rpc:ci_claim_email_send') return undefined
    const a = answers[op.rpc!.args.p_incident_id as string]
    if (a === undefined) return undefined // the fake's default: won
    return typeof a === 'string' ? { data: [{ outcome: a, token: a === 'won' ? 'tok-x' : null }] } : { error: { message: a.error } }
  }
  const rpcs = (name: string) => fake.ops.filter((o) => o.table === `rpc:${name}`)
  const sum = (r: unknown) => {
    const x = r as { processed: number; skipped: number; failed: number; skippedNoRecipients?: number; rollbackFailed?: number; skippedInFlight?: number }
    return x.processed + x.skipped + x.failed + (x.skippedNoRecipients ?? 0) + (x.rollbackFailed ?? 0) + (x.skippedInFlight ?? 0)
  }

  it('review: every claim outcome lands in exactly one bucket, and only a won claim sends', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    rows = ['won', 'busy', 'moved', 'gone', 'denied', 'rpcerr'].map((id) => mk(id, 'resolved'))
    use(claimOf({ busy: 'in_flight', moved: 'changed', gone: 'gone', denied: 'denied', rpcerr: { error: 'rpc down' } }))
    const r = await bulkUpdateIncidentStatus(rows.map((x) => x.id), 'email_sent', 'ops@x.ph')
    err.mockRestore()
    expect(r).toEqual({
      ok: true, processed: 1, skipped: 3, failed: 1, skippedNoRecipients: 0, rollbackFailed: 0, skippedInFlight: 1, failedIds: ['rpcerr'],
    })
    expect(sum(r)).toBe(6)
    expect(h.send.mock.calls.map((c) => c[0].incidentId)).toEqual(['won'])
    expect(formatCiBulkSummary('email_sent', r as never).message).toContain('1 skipped (an email is still being sent)')
  })
  it('review: the claim is asked for status resolved + the review generation the batch read; the review UPDATE carries a new review_id and the token', async () => {
    rows = [{ ...mk('a', 'resolved'), review_id: 'gen-7' }]
    await bulkUpdateIncidentStatus(['a'], 'email_sent', 'ops@x.ph')
    expect(rpcs('ci_claim_email_send')[0].rpc!.args).toEqual({ p_incident_id: 'a', p_expect_status: 'resolved', p_expect_review_id: 'gen-7' })
    const claim = updates()[0]
    expect(claim.patch!.review_id).not.toBe('gen-7')
    expect(hasFilter(claim, 'eq', 'email_send_claim', 'tok-1')).toBe(true)
  })
  it('review: the review UPDATE matching nothing after a won claim → released + skipped; erroring → released + failed + in failedIds', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    rows = ['a', 'b'].map((id) => mk(id, 'resolved'))
    use((op) => {
      if (op.kind === 'update' && op.patch?.status === 'email_sent' && hasFilter(op, 'eq', 'id', 'a')) return { data: [] }
      if (op.kind === 'update' && op.patch?.status === 'email_sent' && hasFilter(op, 'eq', 'id', 'b')) return { error: { message: 'deadlock' } }
      return undefined
    })
    const r = await bulkUpdateIncidentStatus(['a', 'b'], 'email_sent', 'ops@x.ph')
    err.mockRestore()
    expect(r).toMatchObject({ processed: 0, skipped: 1, failed: 1, failedIds: ['b'] })
    expect(rpcs('ci_release_email_send')).toHaveLength(2)
    expect(h.send).not.toHaveBeenCalled()
  })
  it('review: a failed send rolls back with the claim freed in the same write, fenced by the token', async () => {
    rows = [mk('a', 'resolved')]
    h.send.mockResolvedValue({ ok: false, error: 'Resend 500' })
    await bulkUpdateIncidentStatus(['a'], 'email_sent', 'ops@x.ph')
    const back = fake.ops.find((o) => o.kind === 'update' && o.patch?.status === 'resolved')!
    expect(back.patch).toMatchObject({ email_send_claim: null, email_send_claimed_at: null })
    expect(hasFilter(back, 'eq', 'email_send_claim', 'tok-1')).toBe(true)
    expect(hasFilter(back, 'eq', 'status', 'email_sent')).toBe(true)
  })

  const minsAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
  it('resend: a row whose read shows a live claim is excluded and counted once; an expired claim is not', async () => {
    rows = [
      { ...mk('live', 'email_sent'), email_send_claim: 'x', email_send_claimed_at: minsAgo(1) },
      { ...mk('expired', 'email_sent'), email_send_claim: 'y', email_send_claimed_at: minsAgo(11) },
      mk('free', 'email_sent'),
    ]
    const r = await bulkResendIncidentEmail(['live', 'expired', 'free'], 'ops@x.ph')
    expect(r).toEqual({ ok: true, processed: 2, skipped: 0, failed: 0, skippedNoRecipients: 0, skippedInFlight: 1, failedIds: [] })
    expect(rpcs('ci_claim_email_send').map((o) => o.rpc!.args.p_incident_id)).toEqual(['expired', 'free'])
  })
  it('resend: the claim is taken per row right before its send, for the status + review generation read; each outcome has one bucket', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    rows = ['won', 'busy', 'moved', 'gone', 'denied', 'rpcerr'].map((id) => ({ ...mk(id, 'email_sent'), review_id: 'gen-2' }))
    use(claimOf({ busy: 'in_flight', moved: 'changed', gone: 'gone', denied: 'denied', rpcerr: { error: 'rpc down' } }))
    const r = await bulkResendIncidentEmail(rows.map((x) => x.id), 'ops@x.ph')
    err.mockRestore()
    expect(r).toEqual({ ok: true, processed: 1, skipped: 3, failed: 1, skippedNoRecipients: 0, skippedInFlight: 1, failedIds: ['rpcerr'] })
    expect(sum(r)).toBe(6)
    expect(rpcs('ci_claim_email_send')[0].rpc!.args).toEqual({ p_incident_id: 'won', p_expect_status: 'email_sent', p_expect_review_id: 'gen-2' })
    expect(h.send.mock.calls.map((c) => c[0].incidentId)).toEqual(['won'])
  })
  it('resend: a failed send releases the claim; a delivered one leaves release to the snapshot (no extra call)', async () => {
    rows = ['ok', 'bad'].map((id) => mk(id, 'email_sent'))
    h.send.mockImplementation(async (p: { incidentId: string }) => (p.incidentId === 'bad' ? { ok: false, error: 'x' } : { ok: true }))
    await bulkResendIncidentEmail(['ok', 'bad'], 'ops@x.ph')
    expect(rpcs('ci_release_email_send').map((o) => o.rpc!.args.p_incident_id)).toEqual(['bad'])
  })
  it('resend: a release that throws after a DELIVERED send never moves the row into failed (counted once, as processed)', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    rows = [mk('a', 'email_sent')]
    // the snapshot write errors ⇒ the code releases the claim; that release throws
    use((op) => {
      if (op.table === 'rpc:ci_release_email_send') throw new Error('rpc exploded')
      if (op.kind === 'update' && 'last_emailed_at' in (op.patch ?? {})) return { error: { message: 'write failed' } }
      return undefined
    })
    expect(await bulkResendIncidentEmail(['a'], 'ops@x.ph')).toEqual({ ok: true, processed: 1, skipped: 0, failed: 0, skippedNoRecipients: 0, failedIds: [] })
    err.mockRestore()
  })
})

// #3010 round 1 (R1-B1, B2, B5, F1) in the bulk paths.
describe('bulk: review-round fixes', () => {
  const releases = () => fake.ops.filter((o) => o.table === 'rpc:ci_release_email_send').map((o) => o.rpc!.args)

  it('R1-B5 + R1-F1: the bulk rollback is fenced on reviewed_at + reviewer_id, and one that does not apply frees the claim', async () => {
    // Catches: undoing another admin\'s completed review (mixed deploy), and a stranded row refusing its repair for the lease.
    rows = [mk('a', 'resolved')]
    use((op) => (op.kind === 'update' && op.patch?.status === 'resolved' && hasFilter(op, 'eq', 'id', 'a') ? { data: [] } : undefined))
    h.send.mockResolvedValue({ ok: false, error: 'Resend 500' })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const r = await bulkUpdateIncidentStatus(['a'], 'email_sent', 'ops@x.ph')
    expect(r).toMatchObject({ ok: true, rollbackFailed: 1, failedIds: ['a'] })
    const claim = fake.ops.find((o) => o.kind === 'update' && o.patch?.status === 'email_sent')!
    const back = fake.ops.find((o) => o.kind === 'update' && o.patch?.status === 'resolved')!
    expect(hasFilter(back, 'eq', 'reviewed_at', claim.patch!.reviewed_at)).toBe(true)
    expect(hasFilter(back, 'eq', 'reviewer_id', 'u1')).toBe(true)
    expect(releases()).toEqual([{ p_incident_id: 'a', p_token: 'tok-1' }])
  })

  it('R1-B2: a review send that TIMES OUT is unconfirmed: not rolled back, not retryable (not in failedIds), claim freed, said in the summary', async () => {
    // Catches: a timeout after the provider accepted the mail rolling the review back and inviting a second send.
    rows = [mk('a', 'resolved'), mk('b', 'resolved')]
    h.send.mockImplementation(async (p: { incidentId: string }) => (p.incidentId === 'b' ? { ok: false, error: 'timed out', indeterminate: true } : { ok: true }))
    const r = await bulkUpdateIncidentStatus(['a', 'b'], 'email_sent', 'ops@x.ph')
    expect(r).toEqual({ ok: true, processed: 1, skipped: 0, failed: 0, skippedNoRecipients: 0, rollbackFailed: 0, sendUnconfirmed: 1, failedIds: [] })
    expect(fake.ops.filter((o) => o.kind === 'update' && o.patch?.status === 'resolved')).toEqual([])
    expect(releases()).toEqual([{ p_incident_id: 'b', p_token: 'tok-2' }])
    expect(formatCiBulkSummary('email_sent', r)).toMatchObject({ tone: 'error', message: expect.stringContaining('1 timed out — may have been sent, check delivery before sending again') })
  })

  it('R1-B2: a bulk resend that TIMES OUT is unconfirmed, not failed (its id is not offered for an immediate retry)', async () => {
    rows = [mk('a', 'email_sent')]
    h.send.mockResolvedValue({ ok: false, error: 'timed out', indeterminate: true })
    expect(await bulkResendIncidentEmail(['a'], 'ops@x.ph')).toEqual({ ok: true, processed: 0, skipped: 0, failed: 0, skippedNoRecipients: 0, sendUnconfirmed: 1, failedIds: [] })
    expect(releases()).toEqual([{ p_incident_id: 'a', p_token: 'tok-1' }])
  })

  it('R1-B1: reopening a reviewed row leaves a row alone while its send claim is younger than the lease; the other reopens still use the plain write', async () => {
    // Catches: one row mid-send failing (database 55006) the whole chunk of 50, or a reopen sliding in under a live send.
    rows = [mk('s', 'email_sent')]
    await bulkReopenIncidents(['s'], 'resolved')
    const orFilter = updates()[0].filters.find((f) => f[0] === 'or')
    expect(String(orFilter?.[1])).toMatch(/^email_send_claim\.is\.null,email_send_claimed_at\.lt\.\d{4}-\d\d-\d\dT/)
    rows = [mk('r', 'resolved')]
    use()
    await bulkReopenIncidents(['r'], 'unresolved')
    expect(updates()[0].filters.some((f) => f[0] === 'or')).toBe(false)
  })
})

// Failure caught: a bulk send reads its incidents on the caller's own login, which cannot read a site's or a client's
// addresses, and so leaves the client out of To, cc and bcc without a word.
describe('bulk sends take the client recipients from the server read', () => {
  const CONTACT_COLUMN = /client_email_|\bemail\b/
  const SITE = {
    id: 'd1', email: null, client_id: 'c1', client_email_recipients: [],
    clients: { client_email_recipients: ['to@client.ph'], client_email_cc: ['cc@client.ph'], client_email_bcc: ['bcc@client.ph'] },
  }
  function useTwoClients(status: string, contacts: FakeResult) {
    use((op) => {
      if (op.table !== 'sa_critical_incidents' || op.kind !== 'select') return undefined
      if (CONTACT_COLUMN.test(op.columns ?? '')) return { error: { message: 'permission denied' } }
      return { data: [{ ...mk('a', status), detachments: { id: 'd1', name: 'S', client_id: 'c1' } }] }
    })
    const admin = createFakeSupabase((op) => (op.table === 'detachments' ? contacts : { data: null }))
    h.admin = admin.client
  }
  const sends = [
    ['review & email', 'resolved', () => bulkUpdateIncidentStatus(['a'], 'email_sent', '')],
    ['resend', 'email_sent', () => bulkResendIncidentEmail(['a'], '')],
  ] as const

  it.each(sends)('%s mails the client To, cc and bcc', async (_name, status, run) => {
    useTwoClients(status, { data: [SITE] })
    expect(await run()).toMatchObject({ ok: true, processed: 1, skippedNoRecipients: 0 })
    expect(h.send).toHaveBeenCalledWith(expect.objectContaining({
      recipientEmails: ['to@client.ph'], ccEmails: ['cc@client.ph'], bccEmails: ['bcc@client.ph'],
    }))
  })

  // Failure caught: the site moves to another company between the two reads, and the send takes that company's lists.
  it.each(sends)('%s: a contact read that names another company than the incident read sends and writes nothing', async (_name, status, run) => {
    useTwoClients(status, { data: [{ ...SITE, client_id: 'c2' }] })
    expect(await run()).toEqual({ error: CI_BULK_READ_FAILED })
    expect(h.send).not.toHaveBeenCalled()
    expect(fake.ops.filter((o) => o.kind !== 'select')).toEqual([])
  })

  it.each(sends)('%s: a failed contact read sends and writes nothing', async (_name, status, run) => {
    useTwoClients(status, { error: { message: 'timeout' } })
    expect(await run()).toEqual({ error: CI_BULK_READ_FAILED })
    expect(h.send).not.toHaveBeenCalled()
    expect(fake.ops.filter((o) => o.kind !== 'select')).toEqual([])
  })
})
