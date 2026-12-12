import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// A recode rewrites mcdo_stores.store_code; the linked detachment keeps its OWN copy of that code and the sync trigger moves it inside the same
// statement (migration 20261127100000). The confirm and the Undo are each ONE database function now (mcdo_import_commit / mcdo_import_revert), run here
// against an in-memory copy (fake-import-admin.ts) so a case reads the effect on the stores, not the shape of a request.
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, fn: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/audit-log', async (orig) => ({
  ...(await orig<object>()), logAuditEvent: vi.fn(async () => {}),
  resolveAuditContext: vi.fn(async () => ({ actor: { id: 'u1', email: 'Admin@pgtap.test', role: 'admin' }, ip: '203.0.113.9', userAgent: 'test-agent' })),
}))
vi.mock('@/lib/admin-rbac/require', async (orig) => ({ ...(await orig<object>()), requireSectionEdit: async () => ({ ok: true }) }))
vi.mock('@/lib/mcdo-stores/import/notice-outbox', () => ({
  deliverImportNotices: vi.fn(async () => ({ outcome: 'done', failed: 0 })),
  sweepImportNotices: vi.fn(async () => ({ rows: 0 })),
}))
vi.mock('@/lib/mcdo-stores/derived', () => ({ resolveDerivedForDetachments: async () => new Map() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) c[m] = () => c
      c.single = async () => ({ data: { status: 'active', roles: ['admin'] } })
      return c
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => fakeAdmin() }))

import { db, resetDb, fakeAdmin, fileRow, storeRow, stagePreview, importCalls, lost } from './fake-import-admin'
import { commitImport, revertImport } from '../actions'
import { logAuditEvent, resolveAuditContext } from '@/lib/audit-log'

const row = (o: Record<string, unknown> = {}) => fileRow({ store_code: '1064', store_name: 'Monumento', ...o })
const store = (o: Record<string, unknown> = {}) => storeRow({ id: 's1', store_code: '1036', store_name: 'Monumento', detachment_id: 'det-1', ...o })
const commit = (extra: Record<string, unknown> = {}) => commitImport({ importId: 'imp1', decisions: [], confirmClose: true, closeIds: [], payloadRev: 0, ...extra } as never)
// the Undo's audit rows are written by the function itself (the fake keeps them in db.auditRows); the app must write none for an Undo
const auditCalls = () => db.auditRows.map((r) => ({ action: r.action as string, metadata: r.metadata as Record<string, unknown> }))
const appUndoAudits = () => (logAuditEvent as unknown as { mock: { calls: [{ action: string }][] } }).mock.calls.filter((c) => c[0].action === 'mcdo_import.revert')

beforeEach(() => { resetDb(); vi.clearAllMocks(); vi.spyOn(console, 'error').mockImplementation(() => undefined) })
afterEach(() => vi.restoreAllMocks())

const before = { id: 's1', store_code: '1036', store_name: 'Monumento', region: 'North', pc: 'AYA',
  om_name: null, om_phone: null, om_email: null, oc_name: null, oc_phone: null, oc_email: null,
  rgm_name: 'Ann', rgm_contact: '1', rgm_email: 'a@x', closed_at: null, manually_edited: false,
  source_quarter: null, last_imported_at: null, updated_at: null }
const detBefore = { id: 'det-1', store_code: '1036', store_id: 's1' }
const stageUndo = (pre: Record<string, unknown>, stores: Record<string, unknown>[] = []) => {
  db.stores = stores
  db.imp = { id: 'imp1', status: 'committed', committed_at: '2026-09-01T00:00:00Z', pre_image: { version: 1, inserted: [], updated: [], ...pre } }
}
const undone = (r: unknown) => expect(r).toMatchObject({ ok: true })
const NOT_RUN = 'The undo could not run, so nothing was undone. Please try again.'
const MAYBE = 'The undo may have finished. Reload the page to check before trying again.'

describe('commitImport: the linked detachment follows a recode without any detachments write', () => {
  it('a recode of a linked store is one write entry carrying the new code; no detachments request and no direct store write exist', async () => {
    stagePreview([store()], [row({ rgm_name: 'Bob' })])
    undone(await commit())
    expect((importCalls()[0].args.p_writes as { id: string; set: Record<string, unknown> }[])[0]).toMatchObject({ id: 's1', set: { store_code: '1064' } })
    expect(db.calls.filter((c) => c.table === 'detachments' || c.table === 'mcdo_stores')).toEqual([])
  })

  it('a failed call writes nothing; the retry commits; Undo removes the insert and restores the row', async () => {
    stagePreview([store({ detachment_id: null })], [row(), row({ store_code: '2000', store_name: 'New Place' })])
    db.script.push(() => ({ data: null, error: { code: '23505', message: 'secret' }, status: 409 }))
    expect(await commit()).toMatchObject({ error: expect.stringContaining('nothing was imported') })
    expect(db.stores).toHaveLength(1)
    expect(db.stores[0].store_code).toBe('1036')
    expect(db.imp).toMatchObject({ status: 'preview', pre_image: null })

    undone(await commit())
    expect(db.stores).toHaveLength(2)
    expect(db.stores[0].store_code).toBe('1064')
    const added = db.stores[1].id as string

    undone(await revertImport('imp1'))
    expect(db.stores.map((s) => s.id)).toEqual(['s1'])
    expect(db.stores[0]).toMatchObject({ store_code: '1036', updated_at: '2026-05-01T00:00:00Z', source_quarter: 'May 2026' })
    expect(added).toEqual(expect.any(String))
  })

  it('a snapshot of more than 1,000 stores is read in full (paged), so the function can count it', async () => {
    const stores = Array.from({ length: 1100 }, (_, i) => store({ id: `f${i}`, store_code: `F${i}`, store_name: `Filler ${i}`, detachment_id: null }))
    stagePreview(stores, stores.map((s) => row({ store_code: s.store_code, store_name: s.store_name })))
    undone(await commit())
    expect(importCalls()[0].args.p_snapshot).toHaveLength(1100)
  })
})

describe('commitImport: the post-commit match list reads every store', () => {
  it('a store past the 1,000-row read cap is still offered as a match', async () => {
    const fillers = Array.from({ length: 1100 }, (_, i) => store({ id: `f${i}`, store_code: `F${i}`, store_name: `Filler ${i}`, detachment_id: 'det-f' }))
    const late = store({ id: 'late', store_code: '2000', store_name: 'Monumento', detachment_id: null })
    stagePreview([...fillers, late], [...fillers.map((s) => row({ store_code: s.store_code, store_name: s.store_name })), row({ store_code: '2000', store_name: 'Monumento' })])
    db.detachments = [{ id: 'det-9', store_code: null, name: 'Monumento' }]
    const res = await commit() as { ok: true; matches: { high: { store: { id: string } }[]; medium: { store: { id: string } }[] } }
    expect(res.ok).toBe(true)
    expect([...res.matches.high, ...res.matches.medium].map((m) => m.store.id)).toEqual(['late'])
  })
})

describe('revertImport: one call restores and deletes', () => {
  it('restores the old store_code and a null closed_at, deletes the inserted store, marks the import reverted, and makes no detachments write', async () => {
    stageUndo({ inserted: ['n1'], updated: [before], detachments: [detBefore] },
      [store({ store_code: '1064', closed_at: '2026-09-01T00:00:00Z' }), { id: 'n1', detachment_id: null }])
    expect(await revertImport('imp1')).toEqual({ ok: true, counts: { deleted: 1, restored: 1, detachmentsSkipped: 0 } })
    expect(db.stores).toHaveLength(1)
    expect(db.stores[0]).toMatchObject({ store_code: '1036', closed_at: null })
    expect(db.imp).toMatchObject({ status: 'reverted', reverted_by: 'u1' })
    expect(importCalls('mcdo_import_revert')).toEqual([{ fn: 'mcdo_import_revert', args: {
      p_import_id: 'imp1', p_actor: 'u1', p_attempt: expect.any(String),
      p_audit: { actor_email: 'Admin@pgtap.test', actor_role: 'admin', ip: '203.0.113.9', user_agent: 'test-agent' },
    } }])
    expect(db.calls).toEqual([])
    expect(auditCalls().map((c) => [c.action, c.metadata])).toEqual([['mcdo_import.revert', { deleted: 1, restored: 1, detachmentsSkipped: 0 }]])
    expect(appUndoAudits()).toEqual([])   // the action itself writes no Undo audit row
  })

  // Failure caught: the audit actor could not be resolved (a failed session read) and the call went out anyway: the function refuses that role after the app had
  // already spent the call, or (without the refusal) the row recorded a wrong actor.
  it('an actor that cannot be resolved (session read failed) stops before the call: nothing undone, no call', async () => {
    stageUndo({ inserted: ['n1'], updated: [before] }, [store({ store_code: '1064' }), { id: 'n1', detachment_id: null }])
    vi.mocked(resolveAuditContext).mockResolvedValueOnce({ actor: { role: 'anonymous' }, ip: null, userAgent: null } as never)
    expect(await revertImport('imp1')).toEqual({ error: NOT_RUN })
    expect(importCalls('mcdo_import_revert')).toEqual([])
    expect(db.imp!.status).toBe('committed')
  })

  // Failure caught (R6-B1): an admin demoted after the gate but before the audit context was read still ran the service-role Undo, and the audit row named a guard as its actor.
  it('an actor whose role is no longer admin-tier when the audit context is read (demoted since the gate) stops before the call: nothing undone, no call', async () => {
    stageUndo({ inserted: ['n1'], updated: [before] }, [store({ store_code: '1064' }), { id: 'n1', detachment_id: null }])
    vi.mocked(resolveAuditContext).mockResolvedValueOnce({ actor: { id: 'u1', email: 'Admin@pgtap.test', role: 'guard' }, ip: null, userAgent: null } as never)
    expect(await revertImport('imp1')).toEqual({ error: NOT_RUN })
    expect(importCalls('mcdo_import_revert')).toEqual([])
    expect(db.imp!.status).toBe('committed')
  })

  // Failure caught (R6-B2): a link save moved the store after the action read it and before the function locked it; the audit row and Import history kept the pre-call
  // count (0) although the restore then left that post alone. The count the function makes under its locks is the one audited and shown.
  it('a store re-linked between the look-up and the call: the function\'s own count is audited and shown', async () => {
    stageUndo({ updated: [before], detachments: [detBefore] }, [store({ store_code: '1064', detachment_id: 'det-1' })])
    db.script.push((apply) => { db.stores[0].detachment_id = 'det-9'; return apply() })
    expect(await revertImport('imp1')).toEqual({ ok: true, counts: { deleted: 0, restored: 1, detachmentsSkipped: 1 } })
    expect(auditCalls()).toEqual([{ action: 'mcdo_import.revert', metadata: { deleted: 0, restored: 1, detachmentsSkipped: 1 } }])
  })

  it.each([
    ['unlinked after the import', [{ id: 's1', detachment_id: null }], [detBefore], 1],
    ['re-linked to another detachment', [{ id: 's1', detachment_id: 'det-9' }], [detBefore], 1],
    ['the originating store no longer exists', [], [detBefore], 1],
    ['a legacy entry without the store id is never guessed', [{ id: 's1', detachment_id: 'det-1' }], [{ id: 'det-1', store_code: '1036' }], 1],
    ['still linked: nothing skipped', [{ id: 's1', detachment_id: 'det-1' }], [detBefore], 0],
  ])('%s: skipped count only (the restore itself carries the code)', async (_n, stores, detachments, skipped) => {
    stageUndo({ updated: [before], detachments }, stores as Record<string, unknown>[])
    expect(await revertImport('imp1')).toMatchObject({ ok: true, counts: { detachmentsSkipped: skipped } })
  })

  it('a failed look-up before the call (stores read) stops with nothing undone and no call: an unreadable link must not read as "unlinked"', async () => {
    stageUndo({ inserted: ['n1'], updated: [before], detachments: [detBefore] }, [{ id: 'n1', detachment_id: null }])
    db.failStoreRead = true
    expect(await revertImport('imp1')).toEqual({ error: NOT_RUN })
    expect(importCalls('mcdo_import_revert')).toEqual([])
    expect(db.imp!.status).toBe('committed')
  })

  it('look-ups send at most 50 ids per request and still cover every store (hard rule h12)', async () => {
    const N = 120
    const ids = Array.from({ length: N }, (_, i) => `n${i}`)
    stageUndo({ inserted: ids, detachments: ids.map((id, i) => ({ id: `det-${i}`, store_code: `A${i}`, store_id: `u${i}` })) },
      [...ids.map((id, i) => ({ id, detachment_id: `det-${i}` })), ...ids.map((_, i) => ({ id: `u${i}`, detachment_id: `det-${i}` }))])
    undone(await revertImport('imp1'))
    const lists = db.reads.flatMap((r) => r.filters.filter(([m, c]) => m === 'in' && c === 'id').map(([, , v]) => v as string[]))
    expect(Math.max(...lists.map((l) => l.length))).toBeLessThanOrEqual(50)
    expect(new Set(lists.flat()).size).toBe(2 * N)
  })
})

describe('revertImport: every answer of the function reads as its own text', () => {
  const stage = () => stageUndo({ inserted: ['n1'], updated: [before] }, [store({ store_code: '1064' }), { id: 'n1', detachment_id: null }])
  const answers: [string, Record<string, unknown>, string][] = [
    ['newer', { status: 'newer' }, 'A newer import has since been committed — only the most recent import can be undone.'],
    ['already undone', { status: 'not_committed', import_status: 'reverted' }, 'This import was already undone.'],
    ['not committed', { status: 'not_committed', import_status: 'preview' }, 'Only a committed import can be undone.'],
    ['no undo record', { status: 'no_undo' }, 'This import predates undo support and cannot be undone automatically.'],
    ['newer capture version', { status: 'bad_version' }, 'This import was captured by a newer importer and cannot be undone here.'],
  ]
  it.each(answers)('%s ⇒ its own text, nothing changed', async (_n, data, text) => {
    stage(); db.script.push(() => ({ data, error: null, status: 200 }))
    expect(await revertImport('imp1')).toEqual({ error: text })
    expect(db.stores).toHaveLength(2)
    expect(auditCalls()).toEqual([])
  })

  it('a reference that landed after the check refuses the whole call (23503): the "started using" text and nothing was undone', async () => {
    stage(); db.referenced.add('n1')
    expect(await revertImport('imp1')).toEqual({ error: expect.stringContaining('started using an imported store while the undo ran') })
    expect(db.stores).toHaveLength(2)
    expect(db.stores[0].store_code).toBe('1064')
    expect(db.imp!.status).toBe('committed')
  })

  it('a deadlock is retried once; two in a row say "same moment"; another database refusal says "could not run"; the log never carries the database text', async () => {
    stage()
    const dead = () => ({ data: null, error: { code: '40P01', message: 'deadlock on Acme' }, status: 409 })
    db.script.push(dead, () => ({ data: null, error: { code: '40P01', message: 'deadlock on Acme' }, status: 409 }))
    expect(await revertImport('imp1')).toEqual({ error: 'Someone changed these stores at the same moment, so nothing was undone. Please try again.' })
    expect(importCalls('mcdo_import_revert')).toHaveLength(2)
    db.rpcCalls = []; db.script.push(dead)
    undone(await revertImport('imp1'))   // the retry lands
    // the restore hit a unique index (23505), a malformed record (22023): rolled back whole, never read as "may have finished"
    for (const code of ['23505', '22023', 'P0001']) {
      stage(); db.script.push(() => ({ data: null, error: { code, message: 'duplicate key on Acme' }, status: 409 }))
      expect(await revertImport('imp1')).toEqual({ error: NOT_RUN })
      expect(db.stores[0].store_code).toBe('1064')
    }
    // a confirm is running (advisory lock wait > 5 s): nothing was undone, safe to retry, said so
    stage(); db.script.push(() => ({ data: null, error: { code: '55P03', message: 'lock timeout Acme' }, status: 400 }))
    expect(await revertImport('imp1')).toEqual({ error: 'Another import is being confirmed, so nothing was undone. Wait a moment, then try Undo again.' })
    expect(console.error).toHaveBeenCalledWith('[revertImport] undo failed', { op: 'revert', code: '55P03' })
    expect(JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain('Acme')
  })

  it('the answer was lost but the undo landed: re-reads the row and runs the success path once', async () => {
    stage(); db.script.push((apply) => { apply(); return lost() })
    undone(await revertImport('imp1'))
    expect(auditCalls().map((c) => c.action)).toEqual(['mcdo_import.revert'])
  })

  // Failure caught: two admins start Undo, this one loses its answer and sees the OTHER admin's reverted row: it claimed the Undo and wrote a second audit event.
  it('the answer was lost and the row was reverted by another admin: "already undone", no audit, no re-check', async () => {
    stage(); db.script.push((apply) => { apply(); Object.assign(db.imp!, { reverted_by: 'other-admin', revert_attempt: 'other-admins-attempt' }); return lost() })
    expect(await revertImport('imp1')).toEqual({ error: 'This import was already undone.' })
    expect(appUndoAudits()).toEqual([])   // the action claims nothing; the one row there is the winning Undo's own
    expect(auditCalls()).toHaveLength(1)
  })

  // Failure caught: one admin's second Undo (two tabs, both started while the import was committed) lost its answer, recovery saw the row reverted under the same admin
  // and audited (with the record's counts, not the real ones) the reversal the other tab made. Only the call whose own attempt landed claims it.
  it('the answer was lost and the row was reverted by the SAME admin\'s other Undo: "already undone", no audit, no re-check', async () => {
    stage(); db.script.push((apply) => { apply(); db.imp!.revert_attempt = 'the-other-tabs-attempt'; return lost() })   // reverted_by stays u1
    expect(await revertImport('imp1')).toEqual({ error: 'This import was already undone.' })
    expect(appUndoAudits()).toEqual([])   // the action claims nothing; the one row there is the winning Undo's own
    expect(auditCalls()).toHaveLength(1)
  })

  // Failure caught: the replay of a landed call wrote a second audit row, or the app wrote its own on top of the function's.
  it('the answer was lost and the Undo landed under this caller: the one audit row is the function\'s own, with the real counts', async () => {
    stage(); db.script.push((apply) => { apply(); return lost() })
    undone(await revertImport('imp1'))
    expect(auditCalls()).toEqual([{ action: 'mcdo_import.revert', metadata: { deleted: 1, restored: 1, detachmentsSkipped: 0 } }])
    expect(appUndoAudits()).toEqual([])
  })

  // Failure caught: the connection dropped while the Undo's transaction was still running; the recovery read saw the row still committed and said "may have finished",
  // and when the transaction then committed nothing audited it or re-checked the held sends. The same attempt is sent again: it waits on the lock, so the original finishes first.
  it('the answer was lost while the Undo was still running: the same attempt is replayed, waits for it, and the reversal is audited once', async () => {
    stage()
    let land: () => unknown = () => undefined
    db.script.push((apply) => { land = apply; return lost() }, (apply) => { land(); return apply() })   // the original commits while the replay waits on the lock
    undone(await revertImport('imp1'))
    const calls = importCalls('mcdo_import_revert')
    expect(calls).toHaveLength(2)
    expect(calls[1].args.p_attempt).toBe(calls[0].args.p_attempt)
    expect(auditCalls().map((c) => c.action)).toEqual(['mcdo_import.revert'])
  })

  // Failure caught: a first call that never landed was replayed, the replay did the Undo itself and its own counts were audited as estimates.
  it('the answer was lost and nothing landed: the replay does the Undo itself and its real counts are audited', async () => {
    stage(); db.script.push(() => lost())
    undone(await revertImport('imp1'))
    expect(importCalls('mcdo_import_revert')).toHaveLength(2)
    expect(auditCalls()[0].metadata).toMatchObject({ deleted: 1, restored: 1 })
  })

  it('the answer was lost and the replay hit the lock timeout: sent once more, like the commit', async () => {
    stage(); db.script.push((apply) => { apply(); return lost() }, () => ({ data: null, error: { code: '55P03', message: 'lock' }, status: 400 }))
    undone(await revertImport('imp1'))
    expect(importCalls('mcdo_import_revert')).toHaveLength(3)
    expect(auditCalls()).toHaveLength(1)
  })

  it('the answer was lost, the replay has no answer either, and the row still reads committed, or cannot be read, or the answer is unreadable: "may have finished", the action audits nothing', async () => {
    stage(); db.script.push(() => lost(), () => lost())
    expect(await revertImport('imp1')).toEqual({ error: MAYBE })
    expect(auditCalls()).toEqual([])   // nothing landed, so no row
    stage(); db.failReread = true; db.script.push((apply) => { apply(); return lost() }, () => lost())
    expect(await revertImport('imp1')).toEqual({ error: MAYBE })
    expect(auditCalls()).toHaveLength(1)   // this one landed: its row was written by the function, not by the action
    stage(); db.script.push(() => ({ data: null, error: null }), () => ({ data: null, error: null }))
    expect(await revertImport('imp1')).toEqual({ error: MAYBE })
    expect(appUndoAudits()).toEqual([])
  })

  // Failure caught (R5-B1): the first call and both replays lose their answers while the original transaction is still open, the row read still says committed, the
  // action answers "may have finished", and the original then commits: with the audit written by the action nothing would ever audit it.
  it('the original Undo commits only AFTER the action gave up: its audit row still exists, once, written by the Undo itself', async () => {
    stage()
    let land: () => unknown = () => undefined
    const waited = () => ({ data: null, error: { code: '55P03', message: 'lock' }, status: 400 })   // each replay's own 5 s wait on the advisory lock runs out
    db.script.push((apply) => { land = apply; return lost() }, waited, waited)
    expect(await revertImport('imp1')).toEqual({ error: MAYBE })
    expect(importCalls('mcdo_import_revert')).toHaveLength(3)   // the call and both replays
    expect(auditCalls()).toEqual([])
    land()   // the original transaction commits just afterwards
    expect(db.imp!.status).toBe('reverted')
    expect(auditCalls()).toEqual([{ action: 'mcdo_import.revert', metadata: { deleted: 1, restored: 1, detachmentsSkipped: 0 } }])
    expect(appUndoAudits()).toEqual([])
  })
})
