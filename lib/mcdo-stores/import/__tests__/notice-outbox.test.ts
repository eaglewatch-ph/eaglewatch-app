import { describe, it, expect, vi, beforeEach } from 'vitest'

// The notice outbox (#3152): each case names the production failure it catches. The import row is an in-memory emulation of the claim / guard / progress / finish UPDATEs
// (eq, is, not, or, select) and of the Undo trigger; the renderers are stubbed here (their own texts and the notifier results are proved in lifecycle-notify.test.ts).
const h = vi.hoisted(() => ({ render: vi.fn(), notifyAdmins: vi.fn(), notifySupervisors: vi.fn(), useReal: false }))
vi.mock('server-only', () => ({}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => h.notifyAdmins(...a) }))
vi.mock('@/lib/notifications/supervisor-notify', () => ({ notifySupervisors: (...a: unknown[]) => h.notifySupervisors(...a) }))
vi.mock('../lifecycle-notify', async (orig) => {
  const real = await orig<typeof import('../lifecycle-notify')>()
  return { ...real, renderNoticeItem: (...a: Parameters<typeof real.renderNoticeItem>) => (h.useReal ? real.renderNoticeItem(...a) : h.render(...a)) }
})

import { deliverImportNotices, sweepImportNotices } from '../notice-outbox'
import { IMPORT_FIELDS } from '../types'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { makeOutboxFake } from './outbox-fake'

type Row = Record<string, any>
const T0 = Date.parse('2026-12-07T01:00:00.000Z')
let t = T0
const now = () => t
const iso = (ms: number) => new Date(ms).toISOString()
const fake = makeOutboxFake()
const rows = fake.rows

const NOTICES = {
  v: 1, quarter: 'Sep 2026',
  contact: [
    { detachmentId: 'dA', stores: [{ storeId: 'sA1', storeCode: 'A1', storeName: 'Store A', fields: ['rgm_name'] }] },
    { detachmentId: 'dB', stores: [{ storeId: 'sB1', storeCode: 'B1', storeName: 'Store B', fields: ['rgm_name'] }] },
  ],
  closed: [], droppedColumns: [], layoutSuspect: [{ sheet: 'Sheet 1', storeCount: 3 }],
}   // items: 0 = layout-suspect, 1 = contact dA, 2 = contact dB
const mk = (o: Row = {}): Row => ({
  id: 'imp1', status: 'committed', committed_at: iso(T0 - 60_000), notices: NOTICES, notices_done: [], notices_emailed: [],
  notices_claim: null, notices_claimed_at: null, notices_sent_at: null, ...o,
})
const stage = (...rs: Row[]) => { rows.length = 0; rows.push(...rs) }

const admin = fake.admin
/** The Undo transaction: the status moves and the trigger cancels what is owed. */
const undo = (r: Row) => Object.assign(r, { status: 'reverted', notices_sent_at: iso(t), notices_claim: null, notices_claimed_at: null, notices_emailed: [] })
const sent = { kind: 'contact', result: { emailSent: false, inAppExpected: true, inAppWritten: true } }
const inboxMissing = (emailSent = false) => ({ kind: 'admin', result: { inAppExpected: true, inAppRowId: null, emailSent } })
const renderedIdx = () => h.render.mock.calls.map((c) => (c[2] as { kind: string; group?: { detachmentId: string } }).kind === 'contact' ? (c[2] as { group: { detachmentId: string } }).group.detachmentId : 'layout')

beforeEach(() => {
  t = T0; fake.inject = null; fake.tables = {}; stage(mk())
  h.render.mockReset(); h.render.mockResolvedValue(sent); h.useReal = false; h.notifyAdmins.mockReset(); h.notifySupervisors.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('deliverImportNotices', () => {
  // Failure caught: the app and the cron both delivered the same import, so every notice went out twice.
  it('(a) two deliverers on one row: one claim, each item once', async () => {
    const [x, y] = await Promise.all([deliverImportNotices(admin, 'imp1', { now }), deliverImportNotices(admin, 'imp1', { now })])
    expect([x.outcome, y.outcome].sort()).toEqual(['done', 'not_owed'])
    expect(renderedIdx()).toEqual(['layout', 'dA', 'dB'])
    expect(rows[0]).toMatchObject({ notices_sent_at: expect.any(String), notices_claim: null, notices_done: [0, 1, 2] })
  })

  // Failure caught: a dead worker blocked the import for good, or its takeover repeated the items it had already delivered.
  it('(b) a claim older than 15 minutes is taken over and skips the delivered items; a fresher claim is left alone', async () => {
    stage(mk({ notices_claim: 'dead', notices_claimed_at: iso(T0 - 16 * 60_000), notices_done: [0] }))
    expect((await deliverImportNotices(admin, 'imp1', { now })).outcome).toBe('done')
    expect(renderedIdx()).toEqual(['dA', 'dB'])
    stage(mk({ notices_claim: 'alive', notices_claimed_at: iso(T0 - 5 * 60_000) }))
    h.render.mockClear()
    expect((await deliverImportNotices(admin, 'imp1', { now })).outcome).toBe('not_owed')
    expect(h.render).not.toHaveBeenCalled()
  })

  // Failure caught: an inbox insert that failed (resolved, not thrown) was counted as sent and never retried.
  it('(c) an inbox copy that was not written: progress kept, claim released, a failure reported; the next pass delivers it once', async () => {
    h.render.mockResolvedValueOnce(sent).mockResolvedValueOnce(inboxMissing()).mockResolvedValue(sent)
    const r1 = await deliverImportNotices(admin, 'imp1', { now })
    expect(r1).toMatchObject({ outcome: 'incomplete', failed: 1 })
    expect(rows[0]).toMatchObject({ notices_done: [0, 2], notices_claim: null, notices_sent_at: null })
    h.render.mockClear()
    expect((await deliverImportNotices(admin, 'imp1', { now })).outcome).toBe('done')
    expect(renderedIdx()).toEqual(['dA'])
  })

  // Failure caught: an accepted admin email was repeated on every retry while the inbox write kept failing (the admin audience is the registry, not a post: the marker stays valid).
  it('(d) admin item, email accepted + inbox failed: the index is recorded and the retry asks for the inbox copy only', async () => {
    h.render.mockResolvedValueOnce(inboxMissing(true)).mockResolvedValue(sent)
    await deliverImportNotices(admin, 'imp1', { now })
    expect(rows[0].notices_emailed).toEqual([0])
    h.render.mockClear()
    await deliverImportNotices(admin, 'imp1', { now })
    expect(h.render.mock.calls[0]![3]).toMatchObject({ restrictChannels: ['in_app'], idempotencyBase: 'mcdo_import.notice:imp1:0' })
    expect(rows[0]).toMatchObject({ notices_emailed: [], notices_sent_at: expect.any(String) })
  })

  // Failure caught (#3223): post A's contact email was accepted and its inbox copy failed; the store was then relinked to post B, and the retry sent B in-app only, so B's supervisors never got the email.
  it('(d2) contact item, email accepted + inbox failed, store relinked to post B: the retry notifies B without restricting channels and the item is delivered', async () => {
    h.useReal = true
    stage(mk({ notices: { ...NOTICES, layoutSuspect: [], contact: [NOTICES.contact[0]] } }))
    fake.tables = { mcdo_stores: [{ id: 'sA1', detachment_id: 'A' }], detachments: [{ id: 'A' }, { id: 'B' }] }
    h.notifySupervisors.mockResolvedValueOnce({ emailSent: true, inAppExpected: true, inAppWritten: false })
    expect(await deliverImportNotices(admin, 'imp1', { now })).toMatchObject({ outcome: 'incomplete', failed: 1 })
    expect(rows[0].notices_emailed).toEqual([0])
    expect(h.notifySupervisors.mock.calls[0]![0]).toMatchObject({ detachmentId: 'A' })
    fake.tables.mcdo_stores[0]!.detachment_id = 'B'
    h.notifySupervisors.mockClear()
    h.notifySupervisors.mockResolvedValue({ emailSent: true, inAppExpected: true, inAppWritten: true })
    expect((await deliverImportNotices(admin, 'imp1', { now })).outcome).toBe('done')
    expect(h.notifySupervisors).toHaveBeenCalledTimes(1)
    const arg = h.notifySupervisors.mock.calls[0]![0]
    expect(arg).toMatchObject({ detachmentId: 'B', idempotencyBase: expect.stringMatching(/^mcdo_import\.notice:imp1:0:B:[0-9a-f]{8}$/) })
    expect(arg).not.toHaveProperty('restrictChannels')
    expect(rows[0]).toMatchObject({ notices_emailed: [], notices_sent_at: expect.any(String) })
  })

  // Failure caught: the notices of an undone import were sent after the Undo took the changes back.
  it('(e) an Undo between item 0 and item 1: item 1 is never sent; an Undo before the first guard sends nothing', async () => {
    h.render.mockImplementationOnce(async () => { undo(rows[0]); return sent })
    expect((await deliverImportNotices(admin, 'imp1', { now })).outcome).toBe('lost')
    expect(h.render).toHaveBeenCalledTimes(1)
    stage(mk({ status: 'reverted', notices_sent_at: iso(T0) }))
    h.render.mockClear()
    expect((await deliverImportNotices(admin, 'imp1', { now })).outcome).toBe('not_owed')
    expect(h.render).not.toHaveBeenCalled()
  })

  // Failure caught: two deliverers kept sending after one lost the claim.
  it('(f) a progress write that matches 0 rows stops the pass: no further item', async () => {
    h.render.mockImplementationOnce(async () => { rows[0].notices_claim = 'someone-else'; return sent })
    expect((await deliverImportNotices(admin, 'imp1', { now })).outcome).toBe('lost')
    expect(h.render).toHaveBeenCalledTimes(1)
  })

  // Failure caught: an unreadable record was silently marked sent and its notices discarded.
  it('(h) an unreadable payload stays owed: nothing sent, claim released, constant log', async () => {
    stage(mk({ notices: { v: 2 } }))
    expect(await deliverImportNotices(admin, 'imp1', { now })).toMatchObject({ outcome: 'unreadable', failed: 1 })
    expect(h.render).not.toHaveBeenCalled()
    expect(rows[0]).toMatchObject({ notices_sent_at: null, notices_claim: null })
    expect(console.error).toHaveBeenCalledWith(expect.any(String), { op: 'notices_unreadable' })
  })

  // Failure caught: a slow run started an item it could not finish before the platform limit, or kept its claim for 15 minutes.
  it('(i) no item starts after the budget; the claim is released with the progress kept', async () => {
    h.render.mockImplementationOnce(async () => { t += 30_000; return sent })
    const r = await deliverImportNotices(admin, 'imp1', { now, startItemsUntil: T0 + 20_000 })
    expect(r).toMatchObject({ outcome: 'incomplete', timedOut: true })
    expect(h.render).toHaveBeenCalledTimes(1)
    expect(rows[0]).toMatchObject({ notices_done: [0], notices_claim: null, notices_sent_at: null })
  })

  // Failure caught: a worker that died after a send but before recording it lost the notice, or repeated it under a NEW provider key.
  it('(j) a progress write that errors keeps the index in memory and the next write carries it; every item carries a stable per-item idempotency base', async () => {
    fake.inject = (_t, op, p) => (op === 'update' && p && 'notices_done' in p && !('notices_sent_at' in p) && (p.notices_done as number[]).length === 1 ? 'error' : undefined)
    const r = await deliverImportNotices(admin, 'imp1', { now })
    expect(r.outcome).toBe('done')
    expect(rows[0]).toMatchObject({ notices_done: [0, 1, 2], notices_sent_at: expect.any(String) })
    expect(h.render).toHaveBeenCalledTimes(3)
    expect(h.render.mock.calls.map((c) => (c[3] as { idempotencyBase: string }).idempotencyBase)).toEqual(['mcdo_import.notice:imp1:0', 'mcdo_import.notice:imp1:1', 'mcdo_import.notice:imp1:2'])
  })

  // Failure caught: one persistently failing detachment starved the healthy ones behind it (a single cursor).
  it('(k) contact A fails every time, B is healthy: B is delivered on the first pass, A is retried next pass, B is not repeated', async () => {
    h.render.mockImplementation(async (_a: unknown, _n: unknown, item: { group?: { detachmentId: string } }) => { if (item.group?.detachmentId === 'dA') throw new Error('x'); return sent })
    expect(await deliverImportNotices(admin, 'imp1', { now })).toMatchObject({ outcome: 'incomplete', failed: 1 })
    expect(rows[0].notices_done).toEqual([0, 2])
    h.render.mockClear()
    await deliverImportNotices(admin, 'imp1', { now })
    expect(renderedIdx()).toEqual(['dA'])
  })
})

describe('closed-store item reads the stores\' CURRENT post at delivery (#2967)', () => {
  const adminRes = { inAppExpected: true, inAppRowId: 'r1', emailSent: false }
  const guards = (det: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: `g-${det}-${i}`, detachment_id: det }))
  const closedOnly = (o: Row = {}) => mk({ notices: { ...NOTICES, contact: [], layoutSuspect: [], closed: ['s1'] }, ...o })

  // Failure caught: a store relinked to another post between the plan read and the delivery made the notice count the OLD post's guards (#2967).
  it('(g) S closed at post A, relinked to post B before delivery, guards only at B: one notice counting B\'s guards; reopened since: none', async () => {
    h.useReal = true; h.notifyAdmins.mockResolvedValue(adminRes)
    stage(closedOnly())
    fake.tables = { mcdo_stores: [{ id: 's1', detachment_id: 'B', closed_at: '2026-12-01T00:00:00Z' }], employees: [...guards('A', 0), ...guards('B', 3)] }
    expect((await deliverImportNotices(admin, 'imp1', { now })).outcome).toBe('done')
    expect(h.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(h.notifyAdmins.mock.calls[0]![0]).toMatchObject({ payload: { storeCount: 1, guardCount: 3 }, idempotencyBase: 'mcdo_import.notice:imp1:0' })
    h.notifyAdmins.mockClear()
    stage(closedOnly())
    fake.tables = { mcdo_stores: [{ id: 's1', detachment_id: 'B', closed_at: null }], employees: guards('B', 3) }
    expect((await deliverImportNotices(admin, 'imp1', { now })).outcome).toBe('done')
    expect(h.notifyAdmins).not.toHaveBeenCalled()
  })
})

describe('sweepImportNotices', () => {
  // Failure caught: an unreadable OLDER import aborted the whole sweep, so a healthy newer import's notices waited behind it.
  it('(l) an unreadable older import does not stop a healthy newer one; the sweep still throws ONE error', async () => {
    stage(mk({ id: 'old', committed_at: iso(T0 - 3_600_000), notices: { v: 2 } }), mk({ id: 'new' }))
    await expect(sweepImportNotices(admin, { now })).rejects.toThrow('mcdo import notices incomplete')
    expect(rows.find((r) => r.id === 'new')).toMatchObject({ notices_sent_at: expect.any(String) })
    expect(rows.find((r) => r.id === 'old')!.notices_sent_at).toBeNull()
  })

  // Failure caught: a row owed for an hour that the run never reached looked like a healthy cron.
  it('a row owed for more than 30 minutes that the run could not start is a step error; a young one is not', async () => {
    stage(mk({ committed_at: iso(T0 - 60 * 60_000) }))
    await expect(sweepImportNotices(admin, { now, startItemsUntil: T0 - 1 })).rejects.toThrow('mcdo import notices incomplete')
    stage(mk({ committed_at: iso(T0 - 60_000) }))
    await expect(sweepImportNotices(admin, { now, startItemsUntil: T0 - 1 })).resolves.toEqual({ rows: 1 })
  })
})

// Failure caught: the commit RPC's notices gate (c_fields) drifting from IMPORT_FIELDS, the only keys readImportNotices accepts. A key the gate allows but the reader rejects makes the whole
// committed record unreadable (its valid notices owed forever); a key the reader accepts but the gate refuses makes a legitimate Confirm fail.
describe('commit RPC notice field gate', () => {
  it('lists exactly the IMPORT_FIELDS keys the reader accepts', () => {
    const sql = readFileSync(join(process.cwd(), 'supabase/migrations/20270122110200_mcdo_import_commit_audit_outbox.sql'), 'utf8')
    const m = /c_fields constant text\[\] := ARRAY\[([^\]]*)\]/.exec(sql)
    expect(m).not.toBeNull()
    const keys = [...m![1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1])
    expect([...keys].sort()).toEqual([...IMPORT_FIELDS].sort())
  })
})
