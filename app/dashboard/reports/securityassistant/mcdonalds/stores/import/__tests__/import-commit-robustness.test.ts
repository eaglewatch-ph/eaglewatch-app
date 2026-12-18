import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// The import confirm is ONE database call (mcdo_import_commit, B1): these tests drive commitImport / reviseImportPlan / discardImport against an in-memory
// copy of the function (fake-import-admin.ts), so each case reads what a call did to the stores, and name the production failure it would catch.
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, fn: (u: { id: string }, ...a: unknown[]) => unknown) => (...a: unknown[]) => fn({ id: 'u1' }, ...a),
}))
vi.mock('@/lib/audit-log', async (orig) => ({
  ...(await orig<object>()),
  logAuditEvent: vi.fn(async () => {}),
  resolveAuditContext: vi.fn(async () => ({ actor: { id: 'u1', email: 'Admin@pgtap.test', role: 'admin' }, ip: '203.0.113.9', userAgent: 'test-agent' })),
}))
vi.mock('@/lib/admin-rbac/require', async (orig) => ({ ...(await orig<object>()), requireSectionEdit: async () => ({ ok: true }) }))
// The notice delivery is the outbox's (notice-outbox.test.ts proves it); here only that the action asks for it.
vi.mock('@/lib/mcdo-stores/import/notice-outbox', () => ({
  deliverImportNotices: vi.fn(async () => ({ outcome: 'done', failed: 0 })),
  sweepImportNotices: vi.fn(async () => ({ rows: 0 })),
}))
// U1 runs the REAL sweep (vi.importActual below) with only the notifiers stubbed
const notif = vi.hoisted(() => ({ admins: vi.fn(async (_n?: unknown) => ({ inAppExpected: true, inAppRowId: 'r1', emailSent: false })), supervisors: vi.fn(async (_n?: unknown) => ({ emailSent: false, inAppExpected: true, inAppWritten: true })) }))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: notif.admins }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: notif.supervisors }))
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

import { db, resetDb, fakeAdmin, fileRow as row, storeRow as store, stagePreview as stage, importCalls, lost } from './fake-import-admin'
import { commitImport, parseImport, reviseImportPlan, discardImport } from '../actions'
import { logAuditEvent } from '@/lib/audit-log'
import { conflictSeen } from '@/lib/mcdo-stores/import/types'
import { deliverImportNotices } from '@/lib/mcdo-stores/import/notice-outbox'
import { makeOutboxFake } from '@/lib/mcdo-stores/import/__tests__/outbox-fake'

const commit = (extra: Record<string, unknown> = {}) => commitImport({ importId: 'imp1', decisions: [], confirmClose: true, closeIds: [], payloadRev: 0, ...extra } as never)
// The commit's history row is written by the database function (db.auditRows); the app still writes the others (discard) through logAuditEvent.
const auditActions = () => [...(logAuditEvent as unknown as { mock: { calls: [{ action: string }][] } }).mock.calls.map((a) => a[0].action), ...db.auditRows.map((r) => r.action as string)]
const noEffects = () => { expect(auditActions()).toEqual([]); expect(deliverImportNotices).not.toHaveBeenCalled() }
const attemptOf = (i: number) => importCalls()[i].args.p_attempt as string
const answer = (data: Record<string, unknown>) => () => ({ data, error: null, status: 200 })
const error = (code: string, status = 400) => () => ({ data: null, error: { code, message: 'secret store Acme' }, status })

const T = {
  stale: 'Store records were changed while you were importing, so nothing was imported. Please press Confirm again.',
  nothing: 'The import did not go through, so nothing was imported. Please try again.',
  maybe: 'The import may have finished. Reload the page to check before trying again.',
  already: 'This import was already committed.',
  review: 'The preview changed since you reviewed it, so nothing was imported. Check the updated preview, then confirm again.',
  busy: 'Another import confirmation is running. Wait a moment, then reload the page to check before trying again.',
  discarded: 'This import was discarded. Upload the file again to import it.',
}

// Five stores: s1/s2 change, s3/s4 are unchanged, s5 is absent from the file (closed), and a Brand New row is new.
const fiveStores = () => [
  store({ id: 's1', store_code: '1', store_name: 'Alpha' }), store({ id: 's2', store_code: '2', store_name: 'Beta' }),
  store({ id: 's3', store_code: '3', store_name: 'Gamma' }), store({ id: 's4', store_code: '4', store_name: 'Delta4' }), store({ id: 's5', store_code: '5', store_name: 'Epsilon' }),
]
const fiveRows = () => [
  row({ store_code: '1', store_name: 'Alpha', rgm_name: 'Bob' }), row({ store_code: '2', store_name: 'Beta', rgm_name: 'Bob' }),
  row({ store_code: '3', store_name: 'Gamma' }), row({ store_code: '4', store_name: 'Delta4' }), row({ store_code: '9', store_name: 'Brand New' }),
]
const one = () => stage([store({ id: 's1' })], [row({ rgm_name: 'Bob' })])

beforeEach(() => { resetDb(); vi.clearAllMocks(); vi.spyOn(console, 'error').mockImplementation(() => undefined) })
afterEach(() => vi.restoreAllMocks())

describe('commitImport: one call, every bucket', () => {
  it('commits insert, clean, reopened, both conflict choices, stamp and closure in ONE call: every touched store has exactly one write, the snapshot is the stores as read, and nothing else is written', async () => {
    const stores = [
      store({ id: 's1', store_code: '1', store_name: 'Alpha' }),
      store({ id: 's2', store_code: '2', store_name: 'Beta', closed_at: '2026-06-01T00:00:00Z' }),
      store({ id: 's3', store_code: '3', store_name: 'Gamma', manually_edited: true }),
      store({ id: 's4', store_code: '4', store_name: 'Delta4', manually_edited: true }),
      store({ id: 's5', store_code: '5', store_name: 'Epsilon' }),
      store({ id: 's6', store_code: '6', store_name: 'Zeta' }),
      store({ id: 's7', store_code: '7', store_name: 'Eta' }),
    ]
    const asRead = structuredClone(stores)
    stage(stores, [
      row({ store_code: '1', store_name: 'Alpha', rgm_name: 'Bob' }), row({ store_code: '2', store_name: 'Beta', rgm_name: 'Bob' }),
      row({ store_code: '3', store_name: 'Gamma', rgm_name: 'Bob' }), row({ store_code: '4', store_name: 'Delta4', rgm_name: 'Bob' }),
      row({ store_code: '5', store_name: 'Epsilon' }), row({ store_code: '7', store_name: 'Eta' }), row({ store_code: '9', store_name: 'Brand New' }),
    ])
    const res = await commit({ closeIds: ['s6'], decisions: [{ key: '3|gamma', take: 'file', seen: conflictSeen([{ field: 'rgm_name', from: 'Ann', to: 'Bob' }]) }] })
    expect(res).toMatchObject({ ok: true })
    expect(importCalls()).toHaveLength(1)
    const { p_writes, p_snapshot, p_inserts } = importCalls()[0].args
    expect((p_writes as { id: string }[]).map((w) => w.id).sort()).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7'])
    expect(p_snapshot).toEqual(asRead)
    expect(p_inserts).toHaveLength(1)
    const by = (id: string) => db.stores.find((s) => s.id === id)!
    expect(by('s1').rgm_name).toBe('Bob')                       // clean
    expect(by('s2')).toMatchObject({ closed_at: null, rgm_name: 'Bob' }) // reopened (null written, not skipped)
    expect(by('s3')).toMatchObject({ rgm_name: 'Bob', manually_edited: false }) // conflict, take file
    expect(by('s4')).toMatchObject({ rgm_name: 'Ann', manually_edited: true, source_quarter: 'Sep 2026' }) // conflict, keep mine: stamped only
    expect(by('s5').source_quarter).toBe('Sep 2026')            // stamp
    expect(by('s6').closed_at).toEqual(expect.any(String))      // closure
    expect(db.stores.find((s) => s.store_code === '9')).toBeTruthy()
    expect(db.calls.filter((c) => c.table === 'mcdo_stores' || c.table === 'detachments')).toEqual([])
    expect(db.imp).toMatchObject({ status: 'committed', counts: expect.objectContaining({ new: 1, closed: 1 }) })
  })

  it('reads the stores with edited_at and the newest committed import in B1 order (committed_at DESC NULLS LAST, id DESC)', async () => {
    one()
    await commit()
    expect(db.reads.find((r) => r.table === 'mcdo_stores')!.cols).toContain('edited_at') // without it the function answers 22023 for every import
    const newest = db.reads.find((r) => r.table === 'mcdo_store_imports' && r.filters.some(([, c, v]) => c === 'status' && v === 'committed'))!
    expect(newest.orders).toEqual([['committed_at', false, false], ['id', false, undefined]]) // another order answers `stale` on every tie or null
  })

  it('runs the success path once: the one history row of the database function, held-send re-check, one notice delivery, and hands back the committed plan without the internal key', async () => {
    one()
    const res = await commit() as { ok: true; plan: Record<string, unknown> }
    expect(auditActions()).toEqual(['mcdo_import.commit'])
    expect(deliverImportNotices).toHaveBeenCalledTimes(1)
    expect(res.plan).toMatchObject({ quarter: 'Sep 2026' })
    expect('_presentKeys' in res.plan).toBe(false)
  })

  it('a failed stores read stops with a constant message and calls nothing', async () => {
    one(); db.failStoreRead = true
    const res = await commit()
    expect(res).toMatchObject({ error: expect.stringContaining('nothing was changed') })
    expect(JSON.stringify(res)).not.toContain('boom')
    expect(db.rpcCalls).toEqual([])
  })
})

describe('commitImport: inputs changed between the reads and the lock', () => {
  it('stale, then committed: the second call carries a fresh snapshot (another store changed, closures unchanged)', async () => {
    stage([store({ id: 's1' }), store({ id: 's2', store_code: '2', store_name: 'Beta' })], [row({ rgm_name: 'Bob' }), row({ store_code: '2', store_name: 'Beta' })])
    db.script.push((apply) => { db.stores[1].updated_at = '2026-06-01T00:00:00Z'; return apply() })
    expect(await commit()).toMatchObject({ ok: true })
    expect(importCalls()).toHaveLength(2)
    expect((importCalls()[1].args.p_snapshot as { id: string; updated_at: string }[]).find((s) => s.id === 's2')!.updated_at).toBe('2026-06-01T00:00:00Z')
    expect(auditActions()).toEqual(['mcdo_import.commit'])
  })

  it('a store of the closure list closed by someone else meanwhile: a refreshed review, no second call (closures bound to what the operator saw)', async () => {
    stage(fiveStores(), fiveRows())
    db.script.push((apply) => { db.stores[4].closed_at = '2026-09-01T00:00:00Z'; return apply() })
    const res = await commit({ closeIds: ['s5'] }) as { error: string; plan: { closed: unknown[] } }
    expect(res).toMatchObject({ error: T.review, plan: { closed: [] } })
    expect(importCalls()).toHaveLength(1)
    noEffects()
  })

  it('three stale answers: STALE_TEXT, no audit, no notices', async () => {
    one()
    for (let i = 0; i < 3; i++) db.script.push((apply) => { db.stores[0].updated_at = `2026-06-0${i + 1}T00:00:00Z`; return apply() })
    expect(await commit()).toEqual({ error: T.stale })
    expect(importCalls()).toHaveLength(3)
    noEffects()
  })

  it('an import committed between the reads makes the call stale and the retry names it (never a silent commit on the old list)', async () => {
    one()
    db.script.push((apply) => { db.importRows.push({ id: 'c2', status: 'committed', committed_at: '2026-09-20T00:00:00Z', parsed_payload: {} }); return apply() })
    expect(await commit()).toMatchObject({ ok: true })
    expect(importCalls()[0].args.p_latest_import_id).toBeNull()
    expect(importCalls()[1].args.p_latest_import_id).toBe('c2')
  })

  it('a hand edit between the reads that makes the file older is found on the later round: needConfirmOlder, nothing imported', async () => {
    stage([store({ id: 's1' })], [row({ rgm_name: 'Bob' })], { fileSavedAt: '2026-09-05T00:00:00Z', fileDateBasis: 'workbook' })
    db.script.push((apply) => { Object.assign(db.stores[0], { manually_edited: true, edited_at: '2026-09-07T00:00:00Z' }); return apply() })
    const res = await commit()
    expect(res).toMatchObject({ needConfirmOlder: true, olderFile: { liveBasis: 'manual-edit' } })
    expect(importCalls()).toHaveLength(1)
    expect(db.imp).toMatchObject({ status: 'preview' })
  })
})

describe('commitImport: what the operator reviewed', () => {
  it('closures changed (one more, or one swapped at the same count): REVIEW_AGAIN with the current plan and its close-confirm need, no call', async () => {
    stage(fiveStores(), fiveRows())
    const more = await commit({ closeIds: [] }) as { error: string; plan: { closed: { id: string }[]; completeness: { closeConfirmRequired: boolean } }; needConfirm: boolean; payloadRev: number }
    expect(more).toMatchObject({ error: T.review, payloadRev: 0 })
    expect(more.plan.closed.map((c) => c.id)).toEqual(['s5'])
    expect(more.needConfirm).toBe(more.plan.completeness.closeConfirmRequired)
    expect(await commit({ closeIds: ['s4'] })).toMatchObject({ error: T.review })
    expect(db.rpcCalls).toEqual([])
  })

  // Failure caught: a File choice made on a row showing only the phone change also replaced an email another admin edited since (the choice was keyed by store only).
  it('a File decision made on other field changes than the row shows now: REVIEW_AGAIN with the current plan, no call; the same decision on unchanged changes commits', async () => {
    stage([store({ id: 's3', store_code: '3', store_name: 'Gamma', manually_edited: true, om_email: 'new+synthetic@mcd.com.ph' })],
      [row({ store_code: '3', store_name: 'Gamma', rgm_name: 'Bob', om_email: 'old+synthetic@mcd.com.ph' })])
    const sawPhoneOnly = conflictSeen([{ field: 'rgm_name', from: 'Ann', to: 'Bob' }])
    const res = await commit({ decisions: [{ key: '3|gamma', take: 'file', seen: sawPhoneOnly }] }) as { error: string; plan: { changedConflict: { changes: unknown[] }[] } }
    expect(res).toMatchObject({ error: T.review, payloadRev: 0 })
    expect(res.plan.changedConflict[0].changes).toHaveLength(2)
    expect(await commit({ decisions: [{ key: '3|gamma', take: 'file' }] })).toMatchObject({ error: T.review })   // an unbound File decision is never applied
    expect(db.rpcCalls).toEqual([])
    const sawBoth = conflictSeen(res.plan.changedConflict[0].changes as never)
    expect(await commit({ decisions: [{ key: '3|gamma', take: 'file', seen: sawBoth }] })).toMatchObject({ ok: true })
    expect(db.stores[0]).toMatchObject({ rgm_name: 'Bob', om_email: 'old+synthetic@mcd.com.ph' })
  })

  // Failure caught: Confirm refused "Take file" on every retry once "Apply blanks" added a blank clear to the same row: the screen signed the changes without it, the server with it.
  it('a File decision on a row that also gets an approved blank clear commits on the changes the preview showed (blank clears are bound by Apply blanks, not by the signature)', async () => {
    stage([store({ id: 's3', store_code: '3', store_name: 'Gamma', manually_edited: true, om_email: 'old+synthetic@mcd.com.ph' }), store({ id: 's4', store_code: '4', store_name: 'Delta4', om_email: 'keep+synthetic@mcd.com.ph' })],
      [row({ store_code: '3', store_name: 'Gamma', rgm_name: 'Bob', om_email: null }), row({ store_code: '4', store_name: 'Delta4', om_email: 'keep+synthetic@mcd.com.ph' })])
    const sawName = conflictSeen([{ field: 'rgm_name', from: 'Ann', to: 'Bob' }])   // what the preview (built without blanks) showed
    const res = await commit({ applyBlanks: ['om_email'], decisions: [{ key: '3|gamma', take: 'file', seen: sawName }] })
    expect(res).toMatchObject({ ok: true })
    expect(db.stores[0]).toMatchObject({ rgm_name: 'Bob', om_email: null })
  })

  it('the preview was revised before this action read it: REVIEW_AGAIN with the new revision, decisions are not applied', async () => {
    one(); db.imp!.payload_rev = 3
    expect(await commit({ payloadRev: 2 })).toMatchObject({ error: T.review, payloadRev: 3, plan: expect.anything() })
    expect(db.rpcCalls).toEqual([])
  })

  it('the preview was revised between the read and the write (payload_changed): REVIEW_AGAIN with the new revision, one call', async () => {
    one()
    db.script.push((apply) => { db.imp!.payload_rev = 1; return apply() })
    expect(await commit()).toMatchObject({ error: T.review, payloadRev: 1 })
    expect(importCalls()).toHaveLength(1)
    noEffects()
  })

  it('an older file asks every round, not only the first: refused without confirmOlder (nothing written, details returned), accepted with it', async () => {
    stage([store({ id: 's1' })], [row({ rgm_name: 'Bob' })], { fileSavedAt: '2026-08-01T00:00:00Z', fileDateBasis: 'workbook' })
    db.importRows = [{ id: 'c1', status: 'committed', committed_at: '2026-09-10T00:00:00Z', parsed_payload: { fileSavedAt: '2026-08-20T00:00:00Z', fileDateBasis: 'workbook' } }]
    expect(await commit()).toMatchObject({ needConfirmOlder: true, olderFile: { fileSavedAt: '2026-08-01T00:00:00Z', basis: 'workbook', liveAsOf: '2026-08-20T00:00:00Z', liveBasis: 'import' } })
    expect(db.rpcCalls).toEqual([])
    db.importRows[0].id = 'c1'
    expect(await commit({ confirmOlder: true })).toMatchObject({ ok: true })
  })

  it('a newer file, an unknown file date and a commit-time fallback behave as before', async () => {
    stage([store({ id: 's1' })], [row({ rgm_name: 'Bob' })], { fileSavedAt: '2026-09-05T00:00:00Z', fileDateBasis: 'workbook' })
    db.importRows = [{ id: 'c1', status: 'committed', committed_at: '2026-09-10T00:00:00Z', parsed_payload: { fileSavedAt: '2026-08-20T00:00:00Z', fileDateBasis: 'workbook' } }]
    expect(await commit()).toMatchObject({ ok: true })
    stage([store({ id: 's1' })], [row({ rgm_name: 'Bob' })], { fileSavedAt: '2026-09-05T00:00:00Z', fileDateBasis: 'workbook' })
    db.importRows = [{ id: 'c1', status: 'committed', committed_at: '2026-09-10T00:00:00Z', parsed_payload: {} }]
    expect(await commit()).toMatchObject({ needConfirmOlder: true })
    stage([store({ id: 's1', manually_edited: true, edited_at: '2026-09-07T00:00:00Z' })], [row()])
    db.importRows = []
    expect(await commit()).toMatchObject({ ok: true })
  })

  it('cannot read the newest import: refuses with a fixed message and calls nothing', async () => {
    stage([store({ id: 's1' })], [row({ rgm_name: 'Bob' })], { fileSavedAt: '2026-08-01T00:00:00Z', fileDateBasis: 'workbook' })
    db.failNewestRead = true
    const res = await commit({ confirmOlder: true })
    expect(res).toMatchObject({ error: expect.stringContaining('nothing was imported') })
    expect(JSON.stringify(res)).not.toContain('boom')
    expect(db.rpcCalls).toEqual([])
  })
})

describe('commitImport: refusals and legacy rows', () => {
  it('already committed or discarded: the right text and no call, no notices (a double confirm)', async () => {
    one(); db.imp!.status = 'committed'
    expect(await commit()).toEqual({ error: T.already })
    db.imp!.status = 'discarded'
    expect(await commit()).toEqual({ error: T.discarded })
    expect(db.rpcCalls).toEqual([])
    noEffects()
  })

  it('another confirm won while this one waited (not_preview from the function): ALREADY_TEXT, no notices', async () => {
    one()
    db.script.push((apply) => { db.imp!.status = 'committed'; db.imp!.commit_attempt = 'other'; return apply() })
    expect(await commit()).toEqual({ error: T.already })
    noEffects()
  })

  it('a preview that holds a pre-image (an old app stopped half-way), or the function answering legacy_partial: LEGACY_TEXT, no write', async () => {
    one(); db.imp!.pre_image = { version: 1, inserted: [], updated: [] }
    const res = await commit()
    expect(res).toEqual({ error: expect.stringContaining('stopped half-way') })
    expect((res as { error: string }).error).toContain('Discard the stopped attempt under Import history')
    expect(db.rpcCalls).toEqual([])
    one(); db.script.push(answer({ status: 'legacy_partial' }))
    expect(await commit()).toMatchObject({ error: expect.stringContaining('stopped half-way') })
    expect(db.stores[0].rgm_name).toBe('Ann')
  })

  it('a definite database refusal: NOTHING_TEXT; the log carries only { op, code }, never the database text', async () => {
    one(); db.script.push(error('23505'))
    expect(await commit()).toEqual({ error: T.nothing })
    expect(console.error).toHaveBeenCalledWith('[commitImport] import commit refused', { op: 'commit', code: '23505' })
    expect(JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain('Acme')
    noEffects()
  })

  it('the lock timeout on the FIRST call is BUSY_TEXT (the database refused; nothing was imported)', async () => {
    one(); db.script.push(error('55P03'))
    expect(await commit()).toEqual({ error: T.busy })
    expect(importCalls()).toHaveLength(1)
  })
})

describe('commitImport: a lost answer', () => {
  it('the call landed and the answer was lost: the replay (same attempt, same payload) answers committed, the success path runs ONCE', async () => {
    one()
    db.script.push((apply) => { apply(); return lost() })
    expect(await commit()).toMatchObject({ ok: true })
    expect(importCalls()).toHaveLength(2)
    expect(attemptOf(1)).toBe(attemptOf(0))
    expect(importCalls()[1].args.p_snapshot).toEqual(importCalls()[0].args.p_snapshot)
    expect(auditActions()).toEqual(['mcdo_import.commit'])
    expect(deliverImportNotices).toHaveBeenCalledTimes(1)
  })

  it('the original never landed: the replay commits, success once', async () => {
    one()
    db.script.push(() => lost())
    expect(await commit()).toMatchObject({ ok: true })
    expect(db.imp).toMatchObject({ status: 'committed', commit_attempt: attemptOf(0) })
    expect(auditActions()).toEqual(['mcdo_import.commit'])
  })

  it('a REPLAY answered with the lock timeout is not final: it is sent once more and its `committed` runs the success path once (F1)', async () => {
    one()
    db.script.push(() => lost(), error('55P03'))
    expect(await commit()).toMatchObject({ ok: true })
    expect(importCalls()).toHaveLength(3)
    expect(new Set([0, 1, 2].map(attemptOf)).size).toBe(1)
    expect(auditActions()).toEqual(['mcdo_import.commit'])
    expect(deliverImportNotices).toHaveBeenCalledTimes(1)
  })

  it('no answer from the replay either, row committed by THIS attempt: success once', async () => {
    one()
    db.script.push((apply) => { apply(); return lost() }, () => lost())
    expect(await commit()).toMatchObject({ ok: true })
    expect(auditActions()).toEqual(['mcdo_import.commit'])
  })

  it('no answer from the replay, row committed by ANOTHER attempt: ALREADY_TEXT and no effects', async () => {
    one()
    const other = () => { db.imp!.status = 'committed'; db.imp!.commit_attempt = 'other'; return lost() }
    db.script.push(other, () => lost())
    expect(await commit()).toEqual({ error: T.already })
    noEffects()
  })

  it('no answer from any call and the row is still a preview, or cannot be read: MAYBE_TEXT, no effects (the call may still land)', async () => {
    one()
    db.script.push(() => lost(), () => lost())
    expect(await commit()).toEqual({ error: T.maybe })
    one(); db.failReread = true
    db.script.push(() => lost(), () => lost())
    expect(await commit()).toEqual({ error: T.maybe })
    noEffects()
  })

  it('two lock timeouts on the replays, then nothing readable: MAYBE_TEXT, never "nothing was imported"', async () => {
    one()
    db.script.push(() => lost(), error('55P03'), error('55P03'))
    expect(await commit()).toEqual({ error: T.maybe })
    expect(importCalls()).toHaveLength(3)
  })

  // Failure caught: the first call committed, its answer was lost, and the replay was cut short (57014): the action said "nothing was imported" and skipped the audit and notices.
  it('a replay the database refuses (statement timeout) after a first call that landed: judged from the row, success once', async () => {
    one()
    db.script.push((apply) => { apply(); return lost() }, error('57014'))
    expect(await commit()).toMatchObject({ ok: true })
    expect(auditActions()).toEqual(['mcdo_import.commit'])
    expect(deliverImportNotices).toHaveBeenCalledTimes(1)
  })

  it('a replay the database refuses and the row still a preview: MAYBE_TEXT, never "nothing was imported" (the first call may still land)', async () => {
    one()
    db.script.push(() => lost(), error('22023'))
    expect(await commit()).toEqual({ error: T.maybe })
    noEffects()
  })
})

describe('commitImport: the notices survive a lost answer (U1)', () => {
  // Failure caught (the s79b gap): the commit landed, both answers and the read-back failed, and the action's own notices and history row never happened: the import was committed with
  // nothing sent and no history. Now the function recorded both in its transaction and the cron sweep delivers each notice once.
  it('replay and read-back both fail: MAYBE_TEXT, the action delivered nothing, the row holds the notices and the one history row; the real sweep delivers each notice once, a second sweep nothing', async () => {
    stage(fiveStores().map((x) => (x.id === 's1' || x.id === 's5' ? { ...x, detachment_id: 'd1' } : x)), fiveRows())
    db.script.push((apply) => { apply(); return lost() }, () => lost())
    db.failReread = true
    expect(await commit({ closeIds: ['s5'] })).toEqual({ error: T.maybe })
    expect(deliverImportNotices).not.toHaveBeenCalled()
    expect(db.imp).toMatchObject({ status: 'committed', notices_sent_at: null })
    expect(auditActions()).toEqual(['mcdo_import.commit'])

    const real = await vi.importActual<typeof import('@/lib/mcdo-stores/import/notice-outbox')>('@/lib/mcdo-stores/import/notice-outbox')
    const fake = makeOutboxFake()
    fake.rows.push(db.imp!)
    fake.tables = { detachments: [{ id: 'd1' }], mcdo_stores: [{ id: 's1', detachment_id: 'd1', closed_at: null }, { id: 's5', detachment_id: 'd1', closed_at: '2026-12-01T00:00:00Z' }], employees: [{ id: 'g1', detachment_id: 'd1' }, { id: 'g2', detachment_id: 'd1' }] }
    await real.sweepImportNotices(fake.admin)
    expect(notif.supervisors).toHaveBeenCalledTimes(1)
    expect(notif.supervisors.mock.calls[0]![0]).toMatchObject({ detachmentId: 'd1', type: 'mcdo_import.contact_changed' })
    expect(notif.admins).toHaveBeenCalledTimes(1)
    expect(notif.admins.mock.calls[0]![0]).toMatchObject({ type: 'mcdo_store.closed_needs_offboarding', payload: { storeCount: 1, guardCount: 2 } })
    expect(db.imp!.notices_sent_at).toEqual(expect.any(String))
    await real.sweepImportNotices(fake.admin)
    expect(notif.supervisors).toHaveBeenCalledTimes(1)
    expect(notif.admins).toHaveBeenCalledTimes(1)
  })
})

describe('reviseImportPlan: compare-and-set on the payload revision', () => {
  const op = { type: 'edit', key: '1|alpha', row: row({ rgm_name: 'Cy' }) } as never
  const saved = () => db.calls.find((c) => c.table === 'mcdo_store_imports' && c.op === 'update')

  it('saves on the revision the operator saw, bumps it, and returns the new one', async () => {
    one()
    const res = await reviseImportPlan({ importId: 'imp1', op, payloadRev: 0 })
    expect(res).toMatchObject({ ok: true, payloadRev: 1 })
    expect(saved()!.payload).toMatchObject({ payload_rev: 1 })
    expect(saved()!.filters).toEqual(expect.arrayContaining([['eq', 'status', 'preview'], ['eq', 'payload_rev', 0]]))
    expect(db.imp!.payload_rev).toBe(1)
  })

  it('a revision from another tab (read) or between read and write (0 rows): REVISE_CONFLICT with the current preview; nothing is overwritten', async () => {
    one(); db.imp!.payload_rev = 4
    const stale = await reviseImportPlan({ importId: 'imp1', op, payloadRev: 3 })
    expect(stale).toMatchObject({ error: 'This preview was changed in another tab, so your edit was not saved. Please try again.', payloadRev: 4, plan: expect.anything() })
    expect(saved()).toBeUndefined()
    db.imp!.payload_rev = 4
    const raced = reviseImportPlan({ importId: 'imp1', op, payloadRev: 4 })
    db.imp!.payload_rev = 5   // another tab wins after the read
    expect(await raced).toMatchObject({ error: expect.stringContaining('changed in another tab') })
    expect((db.imp!.parsed_payload as { rows: { rgm_name: string }[] }).rows[0].rgm_name).toBe('Bob')
  })

  it('0 rows because the import was committed meanwhile: ALREADY_TEXT, not a retry prompt', async () => {
    one()
    const p = reviseImportPlan({ importId: 'imp1', op, payloadRev: 0 })
    db.imp!.status = 'committed'
    expect(await p).toEqual({ error: T.already })
  })

  it('a failed stores read leaves the stored payload alone and says nothing was changed', async () => {
    one(); db.failStoreRead = true
    expect(await reviseImportPlan({ importId: 'imp1', op, payloadRev: 0 })).toMatchObject({ error: expect.stringContaining('nothing was changed') })
    expect(db.calls).toEqual([])
  })
})

describe('discardImport', () => {
  it('discards a preview that holds a pre-image (allow) and audits it', async () => {
    one(); db.imp!.pre_image = { version: 1, inserted: [], updated: [] }
    expect(await discardImport('imp1')).toEqual({ ok: true })
    expect(db.imp!.status).toBe('discarded')
    expect(auditActions()).toEqual(['mcdo_import.discard'])
  })

  it('0 rows (committed, or no pre-image, or gone): "This import is no longer waiting." and nothing changes (deny)', async () => {
    one()
    expect(await discardImport('imp1')).toEqual({ error: 'This import is no longer waiting.' })   // a plain preview is not a stopped import
    db.imp!.status = 'committed'; db.imp!.pre_image = { version: 1, inserted: [], updated: [] }
    expect(await discardImport('imp1')).toEqual({ error: 'This import is no longer waiting.' })
    expect(db.imp!.status).toBe('committed')
    expect(auditActions()).toEqual([])
  })
})

describe('parseImport / reviseImportPlan carry the file date', () => {
  const NOW_ISO = new Date().toISOString()
  const csv = 'store_code,store_name,region,rgm_name\n1,Alpha,North,Bob\n'
  const form = (name: string, extra: Record<string, string> = {}) => {
    const fd = new FormData()
    fd.set('quarter', 'Sep 2026')
    fd.set('file', new File([csv], name, { type: 'text/csv' }))
    for (const [k, v] of Object.entries(extra)) fd.set(k, v)
    return fd
  }
  const inserted = () => db.calls.find((c) => c.table === 'mcdo_store_imports' && c.op === 'insert')!.payload as { parsed_payload: Record<string, unknown> }
  const setup = () => { db.stores = [store({ id: 's1', rgm_name: 'Ann' })] }

  it('stores the browser last-modified date when the file carries none, warns when older than the live data, and returns the payload revision', async () => {
    setup()
    db.importRows = [{ id: 'c1', status: 'committed', committed_at: '2026-09-10T00:00:00Z', parsed_payload: {} }]
    const res = await parseImport(form('stores.csv', { fileLastModified: String(Date.parse('2026-08-01T00:00:00Z')) })) as { ok: true; payloadRev: number; plan: { olderFile?: Record<string, string> } }
    expect(res.ok).toBe(true)
    expect(res.payloadRev).toBe(0)
    expect(inserted().parsed_payload).toMatchObject({ fileSavedAt: '2026-08-01T00:00:00.000Z', fileDateBasis: 'browser' })
    expect(res.plan.olderFile).toEqual({ fileSavedAt: '2026-08-01T00:00:00.000Z', basis: 'browser', liveAsOf: '2026-09-10T00:00:00Z', liveBasis: 'import' })
  })

  it('ignores an implausible browser date and falls back to the date in the file name', async () => {
    setup()
    const res = await parseImport(form('Org Chart 2026-09-15.csv', { fileLastModified: String(Date.now() + 10 * 24 * 3600 * 1000) })) as { ok: true; plan: { olderFile?: unknown } }
    expect(inserted().parsed_payload).toMatchObject({ fileSavedAt: '2026-09-15T12:00:00.000Z', fileDateBasis: 'file-name' })
    expect(res.plan.olderFile).toBeUndefined()
  })

  it('no usable date anywhere: stored as unknown, no warning', async () => {
    setup()
    db.importRows = [{ id: 'c1', status: 'committed', committed_at: NOW_ISO, parsed_payload: {} }]
    const res = await parseImport(form('stores.csv')) as { ok: true; plan: { olderFile?: unknown } }
    expect(inserted().parsed_payload).toMatchObject({ fileSavedAt: null, fileDateBasis: null })
    expect(res.plan.olderFile).toBeUndefined()
  })

  it('revise keeps the file date in the stored payload and re-checks the live data', async () => {
    db.stores = [store({ id: 's1', rgm_name: 'Ann' })]
    stage(db.stores, [row({ rgm_name: 'Bob' })], { fileSavedAt: '2026-08-01T00:00:00.000Z', fileDateBasis: 'workbook' })
    db.importRows = [{ id: 'c1', status: 'committed', committed_at: '2026-09-10T00:00:00Z', parsed_payload: {} }]
    const res = await reviseImportPlan({ importId: 'imp1', op: { type: 'edit', key: '1|alpha', row: row({ rgm_name: 'Cy' }) } as never, payloadRev: 0 }) as { ok: true; plan: { olderFile?: unknown } }
    expect(res.ok).toBe(true)
    expect(db.imp!.parsed_payload).toMatchObject({ fileSavedAt: '2026-08-01T00:00:00.000Z', fileDateBasis: 'workbook' })
    expect(res.plan.olderFile).toMatchObject({ liveBasis: 'import' })
  })
})

describe('commitImport: a column missing two imports running is flagged as a repeat', () => {
  // Catches: markPreviousDrops ran only in parseImport, so the commit's notice always said alsoMissingLastImport: false and the
  // "also missing from the previous import" escalation (high priority, repeat sentence) never reached the admins.
  it('quarter 2 committed without the column quarter 1 also lacked: the owed notice marks it as a repeat of quarter 1', async () => {
    const absent = { absentFields: ['oc_email'], presenceBasis: 'header' }
    stage([store({ id: 's1' })], [row({ rgm_name: 'Bob' })], absent, { source_quarter: 'Jun 2026' })
    expect(await commit()).toMatchObject({ ok: true })
    expect(importCalls()[0].args.p_notices.droppedColumns).toEqual([{ field: 'oc_email', blanked: 0, alsoMissingLastImport: false }])

    db.importRows.push(db.imp!)
    stage(db.stores, [row({ rgm_name: 'Cy' })], absent, { id: 'imp2', source_quarter: 'Sep 2026' })
    expect(await commit({ importId: 'imp2' })).toMatchObject({ ok: true })
    expect(importCalls()[1].args.p_notices.droppedColumns).toEqual([{ field: 'oc_email', blanked: 0, alsoMissingLastImport: true }])
  })
})

describe('the re-shown preview keeps the repeat flag', () => {
  // Catches: reloadReview rebuilt the plan without markPreviousDrops, so after a revise or a refused Confirm the preview lost its
  // "also missing from the previous import" line while the commit notice still called the column a repeat.
  it('quarter 2 lacks the column quarter 1 also lacked: the preview handed back by a successful revise, a revise conflict and a refused Confirm still marks it as a repeat of quarter 1', async () => {
    const absent = { absentFields: ['oc_email'], presenceBasis: 'header' }
    stage([store({ id: 's1' })], [row({ rgm_name: 'Bob' })], absent, { source_quarter: 'Jun 2026' })
    expect(await commit()).toMatchObject({ ok: true })

    db.importRows.push(db.imp!)
    stage(db.stores, [row({ rgm_name: 'Cy' })], absent, { id: 'imp2', source_quarter: 'Sep 2026' })
    const repeat = [{ field: 'oc_email', alsoMissingLastImport: true, previousQuarter: 'Jun 2026' }]
    const saved = await reviseImportPlan({ importId: 'imp2', op: { type: 'edit', key: '1|alpha', row: row({ rgm_name: 'Eve' }) } as never, payloadRev: 0 }) as { ok: true; plan: { columnBlanking: unknown[] } }
    expect(saved.ok).toBe(true)
    expect(saved.plan.columnBlanking).toMatchObject(repeat)
    const stale = await reviseImportPlan({ importId: 'imp2', op: { type: 'edit', key: '1|alpha', row: row({ rgm_name: 'Dee' }) } as never, payloadRev: 7 }) as { error: string; plan: { columnBlanking: unknown[] } }   // another tab's revision: the conflict hands back the current preview
    expect(stale.error).toContain('changed in another tab')
    expect(stale.plan.columnBlanking).toMatchObject(repeat)
    const refused = await commit({ importId: 'imp2', payloadRev: 0, closeIds: ['s9'] }) as { error: string; plan: { columnBlanking: unknown[] } }   // closures differ from the plan: REVIEW_AGAIN
    expect(refused).toMatchObject({ error: T.review })
    expect(refused.plan.columnBlanking).toMatchObject(repeat)
  })
})
