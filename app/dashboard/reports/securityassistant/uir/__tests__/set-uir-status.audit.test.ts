// app/dashboard/reports/securityassistant/uir/__tests__/set-uir-status.audit.test.ts
//
// Single-row UIR Approve / Revise / Reject / Return writes an audit_log row, via
// a compare-and-set in TypeScript: every write is conditional on the status the
// request read, so the audit row's `from` is always the real previous status and
// two racing requests can never both log (or silently overwrite) one transition.
// A miss whose re-read shows a DIFFERENT status than the one this request read means another reviewer decided in between:
// the loser gets the conflict message (no write, no audit) instead of overwriting a decision it never saw.
//
// The fake supabase holds REAL mutable row state, so a conditional update can
// match or miss. Mock harness mirrors share-actions.test.ts.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const requireSaOrAdmin = vi.hoisted(() => vi.fn())
const assertSaUirAccess = vi.hoisted(() => vi.fn())
const requireSectionEdit = vi.hoisted(() => vi.fn())
const logAuditEvent = vi.hoisted(() => vi.fn())

type Row = { id: string; store_id: string | null; detachment_id: string | null; review_status: string; deleted_at: string | null; reviewer_notes: string | null }
type UpdateCall = { patch: Record<string, unknown>; eqs: [string, unknown][] }

const db = vi.hoisted(() => ({
  row: null as unknown as Row | null,
  updates: [] as UpdateCall[],
  reads: 0,
  updateError: null as { message: string } | null,
  /** Awaited at the start of each read; lets a test hold two requests at their first read. */
  readGate: null as null | ((n: number) => Promise<void>),
  /** Runs at the start of the nth update (1-based), before matching: a competing request landing between read and write. */
  beforeUpdate: null as null | ((n: number) => void),
  /** The next N conditional updates match nothing although the status is unchanged (some OTHER column moved the row). */
  forceMiss: 0,
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireSaOrAdmin, assertSaUirAccess }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionView: vi.fn(), requireSectionEdit }))
vi.mock('@/lib/audit-log', async (orig) => ({
  ...(await orig<typeof import('@/lib/audit-log')>()),
  logAuditEvent,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => {
        let filtersDeleted = false
        const c = {
          eq: () => c,
          // Like the update fake, the soft-delete filter is a real match condition: a read that does NOT chain
          // .is('deleted_at', null) still sees a soft-deleted row (as PostgREST would), so dropping it turns a test red.
          is: (col: string, v: unknown) => { if (col === 'deleted_at' && v === null) filtersDeleted = true; return c },
          maybeSingle: async () => {
            db.reads += 1
            if (db.readGate) await db.readGate(db.reads)
            const r = db.row
            return { data: r && (!filtersDeleted || r.deleted_at === null) ? { ...r } : null, error: null }
          },
        }
        return c
      },
      update: (patch: Record<string, unknown>) => {
        const call: UpdateCall = { patch, eqs: [] }
        db.updates.push(call)
        const n = db.updates.length
        const c = {
          eq: (col: string, v: unknown) => { call.eqs.push([col, v]); return c },
          // Like the select fake, honour the soft-delete filter: it is just another match condition.
          is: (col: string, v: unknown) => { call.eqs.push([col, v]); return c },
          select: async () => {
            db.beforeUpdate?.(n)
            if (db.updateError) return { data: null, error: db.updateError }
            if (db.forceMiss > 0) { db.forceMiss -= 1; return { data: [], error: null } }
            const r = db.row
            const match = !!r && call.eqs.every(([col, v]) => (r as Record<string, unknown>)[col] === v)
            if (!match) return { data: [], error: null }
            Object.assign(r!, patch)
            return { data: [{ id: r!.id }], error: null }
          },
          // The old unconditional path awaited the builder directly (no .select).
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
            db.beforeUpdate?.(n)
            if (db.updateError) return Promise.resolve({ error: db.updateError }).then(res, rej)
            const r = db.row
            const match = !!r && call.eqs.every(([col, v]) => (r as Record<string, unknown>)[col] === v)
            if (match) Object.assign(r!, patch)
            return Promise.resolve({ error: null }).then(res, rej)
          },
        }
        return c
      },
    }),
  }),
}))

import {
  setUirStatus, approveUirAction, reviseUirAction, rejectUirAction, returnToPendingUirAction,
} from '../actions'

const RETRY = 'This report changed while you were deciding. Reload it and try again.'

function fd(e: Record<string, string>) { const f = new FormData(); for (const [k, v] of Object.entries(e)) f.set(k, v); return f }
function seed(status: string) {
  db.row = { id: 'u1', store_id: 's1', detachment_id: 'd1', review_status: status, deleted_at: null, reviewer_notes: null }
}
const audits = () => logAuditEvent.mock.calls.map((c) => c[0])
const REASON = { rejection_reason: 'not enough detail' }

beforeEach(() => {
  vi.clearAllMocks()
  db.row = null; db.updates = []; db.reads = 0; db.updateError = null; db.readGate = null; db.beforeUpdate = null; db.forceMiss = 0
  requireSaOrAdmin.mockResolvedValue({ userId: 'rev1', isAdmin: false, storeIds: ['s1'], detachmentIds: ['d1'] }) // own scope covers the seeded row (s1 / d1)
  assertSaUirAccess.mockReturnValue(true)
  requireSectionEdit.mockResolvedValue({ ok: true })
  logAuditEvent.mockResolvedValue(undefined)
})

describe('setUirStatus audit row', () => {
  // MUTATION: swap two action keys in SINGLE_ACTION_BY_STATUS -> the matching row below goes red.
  it.each([
    ['approved', 'pending', 'uir.approve', {}],
    ['for_revision', 'pending', 'uir.revise', {}],
    ['rejected', 'pending', 'uir.reject', REASON],
    ['pending', 'approved', 'uir.return_to_pending', {}],
  ] as const)('%s (from %s) logs exactly one %s row', async (to, from, action, extra) => {
    seed(from)
    const r = await setUirStatus('u1', to, fd(extra))
    expect(r).toEqual({ success: true })
    expect(db.row!.review_status).toBe(to)
    expect(audits()).toEqual([
      { action, resourceType: 'guard_uir', resourceId: 'u1', metadata: { from, to } },
    ])
    expect(db.updates[0].eqs).toContainEqual(['review_status', from])
  })

  it('wrappers: approve / revise / reject / return each log their own action', async () => {
    seed('pending')
    expect(await approveUirAction('u1', {}, fd({}))).toEqual({ success: true })
    expect(await returnToPendingUirAction('u1', {}, fd({}))).toEqual({ success: true })
    expect(await reviseUirAction('u1', {}, fd({}))).toEqual({ success: true })
    expect(await rejectUirAction('u1', {}, fd(REASON))).toEqual({ success: true })
    expect(audits().map((a) => [a.action, a.metadata])).toEqual([
      ['uir.approve', { from: 'pending', to: 'approved' }],
      ['uir.return_to_pending', { from: 'approved', to: 'pending' }],
      ['uir.revise', { from: 'pending', to: 'for_revision' }],
      ['uir.reject', { from: 'for_revision', to: 'rejected' }],
    ])
  })

  it('audit failure never fails the action', async () => {
    seed('pending')
    logAuditEvent.mockRejectedValue(new Error('audit down'))
    expect(await setUirStatus('u1', 'approved')).toEqual({ success: true })
    expect(db.row!.review_status).toBe('approved')
  })
})

describe('setUirStatus concurrency (compare-and-set)', () => {
  // (a) MUTATION: drop the .eq('review_status', s) from the update -> both calls write and log, red.
  it('(a) two same-status calls: first wins, second sees the other decision and gets the conflict, ONE audit row total', async () => {
    seed('pending')
    const waiting: (() => void)[] = []
    db.readGate = (n) => n <= 2
      ? new Promise<void>((res) => { waiting.push(res); if (waiting.length === 2) waiting.forEach((w) => w()) })
      : Promise.resolve()
    const [r1, r2] = await Promise.all([setUirStatus('u1', 'approved'), setUirStatus('u1', 'approved')])
    expect(r1).toEqual({ success: true })
    expect(r2).toEqual({ error: RETRY })
    expect(audits()).toEqual([
      { action: 'uir.approve', resourceType: 'guard_uir', resourceId: 'u1', metadata: { from: 'pending', to: 'approved' } },
    ])
    // The loser issues no second write.
    expect(db.updates.map((u) => u.eqs.find(([c]) => c === 'review_status')![1])).toEqual(['pending', 'pending'])
    expect(db.row!.review_status).toBe('approved')
  })

  // (a2) MUTATION: make the same-status write unconditional -> silent re-approve over `rejected`, red; retry over the new status -> second update, red.
  it('(a2) competing transition right before a same-status write: conflict, the other decision stands, no write, no audit', async () => {
    seed('approved')
    db.beforeUpdate = (n) => { if (n === 1) db.row!.review_status = 'rejected' }
    expect(await setUirStatus('u1', 'approved')).toEqual({ error: RETRY })
    expect(db.updates).toHaveLength(1)
    expect(db.row!.review_status).toBe('rejected')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // (b) MUTATION: retry the loser's patch over the status it re-read (the old behaviour) -> Reject lands over Approve, red.
  it('(b) opposing decisions: the first decision stands, the second gets the conflict (no overwrite, no audit)', async () => {
    seed('pending')
    const waiting: (() => void)[] = []
    db.readGate = (n) => n <= 2
      ? new Promise<void>((res) => { waiting.push(res); if (waiting.length === 2) waiting.forEach((w) => w()) })
      : Promise.resolve()
    const [a, b] = await Promise.all([setUirStatus('u1', 'approved'), setUirStatus('u1', 'rejected', fd(REASON))])
    expect(a).toEqual({ success: true })
    expect(b).toEqual({ error: RETRY })
    expect(audits().map((x) => [x.action, x.metadata])).toEqual([
      ['uir.approve', { from: 'pending', to: 'approved' }],
    ])
    expect(db.updates).toHaveLength(2)
    expect(db.row!.review_status).toBe('approved')
    expect(db.row!.reviewer_notes).toBeNull()
  })

  it('(b2) sequential decisions are unaffected: A approves, then B (reading approved) rejects', async () => {
    seed('pending')
    expect(await setUirStatus('u1', 'approved')).toEqual({ success: true })
    expect(await setUirStatus('u1', 'rejected', fd(REASON))).toEqual({ success: true })
    expect(audits().map((x) => x.metadata)).toEqual([{ from: 'pending', to: 'approved' }, { from: 'approved', to: 'rejected' }])
    expect(db.row!.review_status).toBe('rejected')
  })

  // MUTATION: treat any miss as a conflict (no retry) -> red.
  it('(b3) a miss with the status UNCHANGED (another column moved) is retried and succeeds, one audit row', async () => {
    seed('pending')
    db.forceMiss = 1
    expect(await setUirStatus('u1', 'approved')).toEqual({ success: true })
    expect(db.updates).toHaveLength(2)
    for (const u of db.updates) expect(u.eqs).toContainEqual(['review_status', 'pending'])
    expect(db.row!.review_status).toBe('approved')
    expect(audits().map((x) => x.metadata)).toEqual([{ from: 'pending', to: 'approved' }])
  })

  // (c) MUTATION: restore an unconditional write after 3 misses -> a 4th update without the eq, red.
  it('(c) three consecutive misses with the status unchanged: retry error, no unconditional write, no audit', async () => {
    seed('pending')
    db.forceMiss = 3
    expect(await setUirStatus('u1', 'approved')).toEqual({ error: RETRY })
    expect(db.updates).toHaveLength(3)
    for (const u of db.updates) expect(u.eqs.map(([c]) => c)).toContain('review_status')
    expect(db.row!.review_status).toBe('pending') // nothing of ours was written
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // MUTATION (3d-2, deferred minor from #1625): drop .is('deleted_at', null) from the retry re-read -> it finds the soft-deleted row, the status
  // differs, and the reviewer gets the conflict message instead of 'UIR not found.', red.
  it('row moved and deleted between read and write: re-read finds nothing, UIR not found, no audit', async () => {
    seed('pending')
    db.beforeUpdate = (n) => { if (n === 1) Object.assign(db.row!, { review_status: 'rejected', deleted_at: '2026-11-03T00:00:00Z' }) }
    expect(await setUirStatus('u1', 'approved')).toEqual({ error: 'UIR not found.' })
    expect(db.updates).toHaveLength(1)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  // MUTATION (3d-2): drop .is('deleted_at', null) from the first read -> the deleted row is decided on (no 'UIR not found.'), red.
  it('already soft-deleted when the request starts: UIR not found, no write attempted, no audit', async () => {
    seed('pending')
    db.row!.deleted_at = '2026-11-03T00:00:00Z'
    expect(await setUirStatus('u1', 'approved')).toEqual({ error: 'UIR not found.' })
    expect(db.updates).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  // MUTATION: drop .is('deleted_at', null) from the conditional update -> the decision and notes land on the deleted row, red.
  // (Dropping it from the retry re-read instead -> the re-read finds the deleted row with the same status, the retry misses again and the
  // reviewer gets the conflict message instead of 'UIR not found.', red.)
  it('soft-deleted between read and write (status unchanged): UIR not found, row untouched, no audit', async () => {
    seed('pending')
    db.beforeUpdate = (n) => { if (n === 1) db.row!.deleted_at = '2026-11-03T00:00:00Z' }
    expect(await setUirStatus('u1', 'approved', fd({ reviewer_notes: 'late note' }))).toEqual({ error: 'UIR not found.' })
    expect(db.row!.review_status).toBe('pending')
    expect(db.row!.reviewer_notes).toBeNull()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('setUirStatus writes no audit row when nothing changed', () => {
  it('same status: conditional notes write, nothing logged', async () => {
    seed('approved')
    const r = await setUirStatus('u1', 'approved', fd({ reviewer_notes: 'looks fine' }))
    expect(r).toEqual({ success: true })
    expect(db.updates).toHaveLength(1)
    expect(db.updates[0].eqs).toContainEqual(['review_status', 'approved'])
    expect(db.updates[0].patch.reviewer_notes).toBe('looks fine')
    expect(db.row!.reviewer_notes).toBe('looks fine')
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  // MUTATION: log before checking the row count / error -> this case goes red.
  it('update error: fixed DB message as today, no audit', async () => {
    seed('pending')
    db.updateError = { message: 'boom' }
    expect(await setUirStatus('u1', 'approved')).toEqual({ error: 'boom' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('access denied: no write, no audit', async () => {
    seed('pending')
    db.row = { ...db.row!, store_id: 's9', detachment_id: 'd9' } // outside the viewer's own scope (s1 / d1) on both axes
    assertSaUirAccess.mockReturnValue(false)
    expect(await setUirStatus('u1', 'approved')).toEqual({ error: 'Access denied for this UIR.' })
    expect(db.updates).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('section edit denied: no write, no audit', async () => {
    seed('pending')
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'No edit access.' })
    expect(await setUirStatus('u1', 'approved')).toEqual({ error: 'No edit access.' })
    expect(db.updates).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('UIR not found: no write, no audit', async () => {
    db.row = null
    expect(await setUirStatus('u1', 'approved')).toEqual({ error: 'UIR not found.' })
    expect(db.updates).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('reject without a reason (patch builder error): no write, no audit', async () => {
    seed('pending')
    expect(await setUirStatus('u1', 'rejected', fd({}))).toEqual({ error: 'Rejection reason is required.' })
    expect(db.updates).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
})
