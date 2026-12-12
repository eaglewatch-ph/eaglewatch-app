import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeAdmin, uid, type Req } from './fake-admin'

// Name lookups for the SESSION-client reader come from the service role when it is configured.
let adminAvailable = true
let namesClient: unknown = null
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: vi.fn(() => adminAvailable),
  createAdminClient: vi.fn(() => namesClient),
}))

const previewCorrection = vi.hoisted(() => vi.fn())
vi.mock('@/lib/sa-payroll/corrections/preview', () => ({ previewCorrection: (...a: unknown[]) => previewCorrection(...a) }))

import { loadCorrectionsList, loadCorrectionHistoryFor, loadRequestPreviews, type CorrectionListItem } from '@/lib/sa-payroll/corrections/history'

type Row = Record<string, unknown>
const SA = uid(900)
const OTHER_SA = uid(901)
const ADMIN_A = uid(910)
const ADMIN_B = uid(911)
const SA_LOGIN = uid(920)

const TS = (n: number) => new Date(Date.parse('2026-05-01T00:00:00Z') + n * 60_000).toISOString()
const soundoff = (n: number, o: Row = {}): Row => ({ id: uid(n), type: 'start', submitted_at: '2026-05-05T00:00:00.000Z', deleted_at: null, ...o })
let seq = 0
// a real applied correction names the row it changed in its before / after images (an add_* names only the row it created)
const correction = (n: number, o: Row = {}): Row => ({
  id: uid(1000 + n), sa_id: SA, soundoff_id: uid(n), kind: 'trash', proposed_at: null, reviewer_proposed_at: null, reason: `reason ${n}`, status: 'applied',
  requested_by: ADMIN_A, requested_at: TS(++seq), decided_by: ADMIN_A, decided_at: TS(seq), reverted_by: null, reverted_at: null, revert_reason: null,
  before: [{ id: o.soundoff_id ?? uid(n), submitted_at: '2026-05-05T00:00:00.000Z' }], after: [{ id: o.soundoff_id ?? uid(n), submitted_at: '2026-05-05T00:00:00.000Z' }], target_snapshot: { id: uid(n), submitted_at: '2026-05-05T00:00:00.000Z' }, created_soundoff_id: null, ...o,
})
const tables = (o: Record<string, Row[]> = {}) => ({
  sa_soundoff_corrections: [] as Row[],
  sa_soundoffs: [] as Row[],
  profiles: [{ id: ADMIN_A, full_name: 'Ana Admin' }, { id: ADMIN_B, full_name: 'Ben Boss' }] as Row[],
  employees: [{ id: SA, full_name: 'Sam SA', user_id: SA_LOGIN, linked_user_ids: [] }, { id: OTHER_SA, full_name: 'Olga SA', user_id: null, linked_user_ids: [] }] as Row[],
  ...o,
})
const run = (t: ReturnType<typeof tables>, f: { saId?: string; soundoffId?: string } = {}, failWhen?: (q: Req) => boolean) => {
  const fake = fakeAdmin({ tables: t, failWhen })
  return { fake, result: loadCorrectionsList(fake.client, f) }
}
const okItems = async (p: ReturnType<typeof loadCorrectionsList>) => {
  const r = await p
  if (!r.ok) throw new Error('expected ok')
  return r.items
}
// the paged LIST read (status IN requested/applied/reverted), as opposed to the chunked later-correction lookups
const isListRead = (q: Req) => q.table === 'sa_soundoff_corrections' && q.range !== null && q.filters.some(([, a]) => a[0] === 'status' && Array.isArray(a[1]) && a[1].includes('applied'))
const ids = (xs: { id: string }[]) => xs.map((x) => x.id)

beforeEach(() => {
  seq = 0
  adminAvailable = true
  namesClient = null
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('loadCorrectionsList', () => {
  it('reads by sa_id: only that SA, and ALL five statuses (requested, applied, rejected, cancelled, reverted)', async () => {
    const t = tables({
      sa_soundoff_corrections: [
        correction(1), correction(2, { status: 'requested', decided_by: null, decided_at: null }),
        correction(3, { status: 'reverted', reverted_by: ADMIN_B, reverted_at: TS(50), revert_reason: 'oops' }),
        correction(4, { status: 'cancelled' }), correction(5, { status: 'rejected' }), correction(6, { sa_id: OTHER_SA }),
      ],
      sa_soundoffs: [soundoff(1), soundoff(2), soundoff(3), soundoff(4), soundoff(5)],
    })
    const { fake, result } = run(t, { saId: SA })
    const items = await okItems(result)
    expect(items.map((i) => i.status).sort()).toEqual(['applied', 'cancelled', 'rejected', 'requested', 'reverted'])
    expect(ids(items)).not.toContain(uid(1006))
    const list = fake.requests.find(isListRead)
    expect(list?.filters.find(([, a]) => a[0] === 'status')?.[1]).toEqual(['status', ['requested', 'applied', 'rejected', 'cancelled', 'reverted']])
  })

  it('maps decisionNote, proposedAt, targetAt and targetSnapshot from the row', async () => {
    const snap = { id: uid(1), submitted_at: '2026-05-05T00:00:00.000Z', type: 'start', status: 'on_duty', shift: 'DS', deleted: false }
    const t = tables({
      sa_soundoff_corrections: [
        correction(1, { status: 'rejected', kind: 'add_end', proposed_at: '2026-05-05T11:00:00Z', decision_note: 'Not needed', target_snapshot: snap, before: null, after: null }),
        correction(2, { status: 'cancelled', decision_note: '   ', before: null, after: null }),
      ],
      sa_soundoffs: [soundoff(1), soundoff(2)],
    })
    const items = await okItems(run(t).result)
    const r = items.find((i) => i.id === uid(1001))!
    expect(r).toMatchObject({ status: 'rejected', decisionNote: 'Not needed', proposedAt: '2026-05-05T11:00:00.000Z', targetAt: '2026-05-05T00:00:00.000Z', targetSnapshot: snap })
    expect(items.find((i) => i.id === uid(1002))).toMatchObject({ decisionNote: null, proposedAt: null })
  })

  it('maps reviewer_proposed_at to reviewerProposedAt (ISO), null when unset, and selects the column', async () => {
    const t = tables({
      sa_soundoff_corrections: [
        correction(1, { kind: 'add_end', proposed_at: '2026-05-05T11:00:00Z', reviewer_proposed_at: '2026-05-05T11:30:00+00:00' }),
        correction(2),
      ],
      sa_soundoffs: [soundoff(1), soundoff(2)],
    })
    const { fake, result } = run(t)
    const items = await okItems(result)
    expect(items.find((i) => i.id === uid(1001))).toMatchObject({ proposedAt: '2026-05-05T11:00:00.000Z', reviewerProposedAt: '2026-05-05T11:30:00.000Z' })
    expect(items.find((i) => i.id === uid(1002))?.reviewerProposedAt).toBeNull()
    expect(String(fake.requests.find(isListRead)?.cols ?? '')).toContain('reviewer_proposed_at')
  })

  it('widening is null-safe: rejected / cancelled rows (before / after NULL) never crash isLatestForRows, and never block an applied one', async () => {
    const t = tables({
      sa_soundoff_corrections: [
        correction(1, { status: 'rejected', before: null, after: null }),
        correction(1, { id: uid(2001), status: 'cancelled', before: null, after: null }),
        correction(1, { id: uid(2002) }),
      ],
      sa_soundoffs: [soundoff(1)],
    })
    const items = await okItems(run(t).result)
    expect(items).toHaveLength(3)
    expect(items.find((i) => i.id === uid(2002))?.isLatestForRows).toBe(true)
    expect(items.find((i) => i.id === uid(1001))?.isLatestForRows).toBe(true)
  })

  it('a soundoff filter finds the target AND the row an added End created, merged and de-duplicated', async () => {
    const t = tables({
      sa_soundoff_corrections: [
        correction(1, { kind: 'add_end', created_soundoff_id: uid(77), before: [], after: [{ id: uid(77), submitted_at: '2026-05-05T10:00:00.000Z' }] }),
        correction(77, { kind: 'trash' }),                       // a later fix of the created row: matches by soundoff_id
        correction(2),                                           // unrelated
      ],
      sa_soundoffs: [soundoff(1), soundoff(77, { type: 'end' }), soundoff(2)],
    })
    const forCreated = await okItems(run(t, { soundoffId: uid(77) }).result)
    expect(new Set(ids(forCreated))).toEqual(new Set([uid(1001), uid(1077)]))
    expect(new Set(ids(forCreated)).size).toBe(forCreated.length)
  })

  it('is newest first with an id tie-break, and every page is read with the unique id order', async () => {
    const same = TS(5)
    const t = tables({
      sa_soundoff_corrections: [
        correction(1, { requested_at: same }), correction(2, { requested_at: same }), correction(3, { requested_at: TS(9) }), correction(4, { requested_at: TS(1) }),
      ],
      sa_soundoffs: [soundoff(1), soundoff(2), soundoff(3), soundoff(4)],
    })
    const { fake, result } = run(t)
    const items = await okItems(result)
    expect(ids(items)).toEqual([uid(1003), uid(1001), uid(1002), uid(1004)])
    const listReads = fake.requests.filter(isListRead)
    expect(listReads.length).toBeGreaterThan(0)
    expect(listReads.every((r) => r.orders.includes('requested_at') && r.orders.at(-1) === 'id')).toBe(true)
  })

  it('a correction whose target is in Trash is returned with targetInTrash: true (the Trash-then-Revert precondition)', async () => {
    const t = tables({
      sa_soundoff_corrections: [correction(1), correction(2)],
      sa_soundoffs: [soundoff(1, { deleted_at: '2026-05-06T00:00:00Z' }), soundoff(2)],
    })
    const items = await okItems(run(t).result)
    expect(items.find((i) => i.soundoffId === uid(1))?.targetInTrash).toBe(true)
    expect(items.find((i) => i.soundoffId === uid(2))?.targetInTrash).toBe(false)
  })

  it('a reverted add_end: the created row is createdInTrash, the live target is NOT targetInTrash', async () => {
    const t = tables({
      sa_soundoff_corrections: [correction(1, { kind: 'add_end', created_soundoff_id: uid(77), before: [], after: [{ id: uid(77), submitted_at: '2026-05-05T10:00:00.000Z' }] })],
      sa_soundoffs: [soundoff(1), soundoff(77, { type: 'end', deleted_at: '2026-05-06T00:00:00Z' })],
    })
    const [i] = await okItems(run(t).result)
    expect(i.createdInTrash).toBe(true)
    expect(i.targetInTrash).toBe(false)
  })

  describe('isLatestForRows', () => {
    it('is false for the earlier of two applied corrections on the same sound-off, true for the later one', async () => {
      const t = tables({
        sa_soundoff_corrections: [
          correction(1, { kind: 'correct_time', before: [{ id: uid(1), submitted_at: '2026-05-05T00:00:00.000Z' }], after: [{ id: uid(1), submitted_at: '2026-05-05T01:00:00.000Z' }] }),
          correction(1, { id: uid(2001), kind: 'correct_time', before: [{ id: uid(1), submitted_at: '2026-05-05T01:00:00.000Z' }], after: [{ id: uid(1), submitted_at: '2026-05-05T02:00:00.000Z' }] }),
        ],
        sa_soundoffs: [soundoff(1)],
      })
      const items = await okItems(run(t).result)
      expect(items.find((i) => i.id === uid(1001))?.isLatestForRows).toBe(false)
      expect(items.find((i) => i.id === uid(2001))?.isLatestForRows).toBe(true)
    })
    describe('isLatestForRows mirrors the revert RPC: a later applied correction whose TARGET is a row in this one\'s images', () => {
    it('PIN: a later fix of an add_end\'s TARGET does not count (the RPC defers that to rows_changed), a later fix of the CREATED row does', async () => {
      const t = tables({
        sa_soundoff_corrections: [
          correction(1, { kind: 'add_end', created_soundoff_id: uid(77), before: [], after: [{ id: uid(77), submitted_at: '2026-05-05T10:00:00.000Z' }] }),
          correction(1, { id: uid(2001), kind: 'trash' }),
        ],
        sa_soundoffs: [soundoff(1), soundoff(77, { type: 'end' })],
      })
      const items = await okItems(run(t).result)
      expect(items.find((i) => i.id === uid(1001))?.isLatestForRows).toBe(true)
    })
  })
  it('a LATER applied correction on the row an earlier add_end CREATED blocks the earlier one', async () => {
      const t = tables({
        sa_soundoff_corrections: [
          correction(1, { kind: 'add_end', created_soundoff_id: uid(77), before: [], after: [{ id: uid(77), submitted_at: '2026-05-05T10:00:00.000Z' }] }),
          correction(77, { kind: 'correct_time', before: [{ id: uid(77), submitted_at: '2026-05-05T10:00:00.000Z' }], after: [{ id: uid(77), submitted_at: '2026-05-05T11:00:00.000Z' }] }),
        ],
        sa_soundoffs: [soundoff(1), soundoff(77, { type: 'end' })],
      })
      const items = await okItems(run(t).result)
      expect(items.find((i) => i.id === uid(1001))?.isLatestForRows).toBe(false)
      expect(items.find((i) => i.id === uid(1077))?.isLatestForRows).toBe(true)
    })
    it('a correction on an unrelated sound-off, a reverted one and a waiting one never block', async () => {
      const t = tables({
        sa_soundoff_corrections: [
          correction(1), correction(2),
          correction(1, { id: uid(2001), status: 'reverted', reverted_by: ADMIN_B, reverted_at: TS(99), revert_reason: 'r', decided_at: TS(60) }),
          correction(1, { id: uid(2002), status: 'requested', decided_by: null, decided_at: null }),
        ],
        sa_soundoffs: [soundoff(1), soundoff(2)],
      })
      const items = await okItems(run(t).result)
      expect(items.find((i) => i.id === uid(1001))?.isLatestForRows).toBe(true)
      expect(items.find((i) => i.id === uid(1002))?.isLatestForRows).toBe(true)
    })
    it('an unknown decided_at on either side counts as "later" (fails closed, like the RPC)', async () => {
      const t = tables({
        sa_soundoff_corrections: [correction(1), correction(1, { id: uid(2001), decided_at: null })],
        sa_soundoffs: [soundoff(1)],
      })
      const items = await okItems(run(t).result)
      expect(items.every((i) => i.isLatestForRows === false)).toBe(true)
    })
  })

  describe('blockedByCorrectionId (the correction a Revert is waiting on)', () => {
    const edit = (n: number, id: string, o: Row = {}) => correction(n, { id, kind: 'correct_time', ...o })
    const blockedBy = (items: CorrectionListItem[], n: number) => items.find((i) => i.id === uid(n))?.blockedByCorrectionId

    it('an earlier applied correction names the LATER one that shares its row; the later one names nothing', async () => {
      const t = tables({
        sa_soundoff_corrections: [edit(1, uid(1001)), edit(1, uid(2001))],
        sa_soundoffs: [soundoff(1)],
      })
      const items = await okItems(run(t).result)
      expect(blockedBy(items, 1001)).toBe(uid(2001))
      expect(blockedBy(items, 2001)).toBeNull()
    })
    it('with several later corrections it names the most recent one (the one that can be reverted first)', async () => {
      const t = tables({
        sa_soundoff_corrections: [edit(1, uid(1001)), edit(1, uid(2001)), edit(1, uid(2002))],
        sa_soundoffs: [soundoff(1)],
      })
      const items = await okItems(run(t).result)
      expect(blockedBy(items, 1001)).toBe(uid(2002))
      expect(blockedBy(items, 2001)).toBe(uid(2002))
      expect(blockedBy(items, 2002)).toBeNull()
    })
    it('a later correction on the row an add_end CREATED is the blocker', async () => {
      const t = tables({
        sa_soundoff_corrections: [
          correction(1, { kind: 'add_end', created_soundoff_id: uid(77), before: [], after: [{ id: uid(77), submitted_at: '2026-05-05T10:00:00.000Z' }] }),
          correction(77, { kind: 'correct_time', before: [{ id: uid(77), submitted_at: '2026-05-05T10:00:00.000Z' }], after: [{ id: uid(77), submitted_at: '2026-05-05T11:00:00.000Z' }] }),
        ],
        sa_soundoffs: [soundoff(1), soundoff(77, { type: 'end' })],
      })
      const items = await okItems(run(t).result)
      expect(blockedBy(items, 1001)).toBe(uid(1077))
    })
    it('only APPLIED rows block: a reverted, rejected, cancelled or waiting correction on the same row never does', async () => {
      const t = tables({
        sa_soundoff_corrections: [
          edit(1, uid(1001)),
          edit(1, uid(2001), { status: 'reverted', reverted_by: ADMIN_B, reverted_at: TS(99), revert_reason: 'r' }),
          edit(1, uid(2002), { status: 'rejected', before: null, after: null }),
          edit(1, uid(2003), { status: 'cancelled', before: null, after: null }),
          edit(1, uid(2004), { status: 'requested', decided_by: null, decided_at: null, before: null, after: null }),
        ],
        sa_soundoffs: [soundoff(1)],
      })
      const items = await okItems(run(t).result)
      expect(blockedBy(items, 1001)).toBeNull()
    })
    it('a correction on an unrelated sound-off never blocks', async () => {
      const t = tables({ sa_soundoff_corrections: [correction(1), correction(2)], sa_soundoffs: [soundoff(1), soundoff(2)] })
      const items = await okItems(run(t).result)
      expect(items.map((i) => i.blockedByCorrectionId)).toEqual([null, null])
    })
    it('an unknown decided_at fails closed like isLatestForRows: each side is blocked by the other', async () => {
      const t = tables({
        sa_soundoff_corrections: [edit(1, uid(1001)), edit(1, uid(2001), { decided_at: null })],
        sa_soundoffs: [soundoff(1)],
      })
      const items = await okItems(run(t).result)
      expect(blockedBy(items, 1001)).toBe(uid(2001))
      expect(blockedBy(items, 2001)).toBe(uid(1001))
    })
    it('is non-null exactly when isLatestForRows is false', async () => {
      const t = tables({
        sa_soundoff_corrections: [edit(1, uid(1001)), edit(1, uid(2001)), correction(2), correction(1, { id: uid(2002), status: 'rejected', before: null, after: null })],
        sa_soundoffs: [soundoff(1), soundoff(2)],
      })
      const items = await okItems(run(t).result)
      for (const i of items) expect(i.blockedByCorrectionId !== null).toBe(!i.isLatestForRows)
    })
  })

  it('requestedByOwnLogin is true when requested_by is one of the SA\'s user_id / linked_user_ids', async () => {
    const t = tables({
      sa_soundoff_corrections: [
        correction(1, { status: 'requested', requested_by: SA_LOGIN }),
        correction(2, { status: 'requested', requested_by: ADMIN_A }),
        correction(3, { status: 'requested', requested_by: uid(921), sa_id: OTHER_SA }),
      ],
      sa_soundoffs: [soundoff(1), soundoff(2), soundoff(3)],
      employees: [
        { id: SA, full_name: 'Sam SA', user_id: SA_LOGIN, linked_user_ids: [] },
        { id: OTHER_SA, full_name: 'Olga SA', user_id: null, linked_user_ids: [uid(921)] },
      ],
    })
    const items = await okItems(run(t).result)
    const own = (n: number) => items.find((i) => i.soundoffId === uid(n))?.requestedByOwnLogin
    expect(own(1)).toBe(true)
    expect(own(2)).toBe(false)
    expect(own(3)).toBe(true)
    expect(items.every((i) => i.ownLoginUnknown === false)).toBe(true)
  })

  it('ownLoginUnknown (NOT requestedByOwnLogin) when the SA\'s employee row is missing from the read', async () => {
    const t = tables({
      sa_soundoff_corrections: [correction(1, { status: 'requested', requested_by: ADMIN_A })],
      sa_soundoffs: [soundoff(1)],
      employees: [],
    })
    const [i] = await okItems(run(t).result)
    expect(i).toMatchObject({ ownLoginUnknown: true, requestedByOwnLogin: false, saName: null })
  })

  it('ownLoginUnknown for EVERY row when the requester lookup fails (names still resolve); requestedByOwnLogin is never true then', async () => {
    const t = tables({
      sa_soundoff_corrections: [correction(1, { status: 'requested', requested_by: SA_LOGIN }), correction(2, { status: 'requested', requested_by: ADMIN_A })],
      sa_soundoffs: [soundoff(1), soundoff(2)],
    })
    const items = await okItems(run(t, {}, (q) => q.table === 'employees' && q.filters.some(([op]) => op === 'or')).result)
    expect(items).toHaveLength(2)
    expect(items.every((i) => i.ownLoginUnknown === true && i.requestedByOwnLogin === false)).toBe(true)
    expect(items[0].saName).toBe('Sam SA')
  })

  it('with no service-role client the requester cannot be looked up: ownLoginUnknown, never requestedByOwnLogin', async () => {
    const fake = fakeAdmin({ tables: tables({ sa_soundoff_corrections: [correction(1, { requested_by: SA_LOGIN })], sa_soundoffs: [soundoff(1)] }) })
    adminAvailable = false
    const r = await loadCorrectionHistoryFor(fake.client, uid(1))
    expect(r.ok && r.items).toHaveLength(1)
    expect(r.ok && r.items[0]).toMatchObject({ ownLoginUnknown: true, requestedByOwnLogin: false })
  })

  it('correct_time carries the from / to instants from the stored before / after images', async () => {
    const t = tables({
      sa_soundoff_corrections: [correction(1, { kind: 'correct_time', before: [{ id: uid(1), submitted_at: '2026-05-05T22:10:00.000000Z' }], after: [{ id: uid(1), submitted_at: '2026-05-05T11:00:00.000000Z' }] })],
      sa_soundoffs: [soundoff(1)],
    })
    const [i] = await okItems(run(t).result)
    expect(i.fromAt).toBe('2026-05-05T22:10:00.000Z')
    expect(i.toAt).toBe('2026-05-05T11:00:00.000Z')
    expect(i).toMatchObject({ saName: 'Sam SA', decidedByName: 'Ana Admin', targetType: 'start', targetAt: '2026-05-05T00:00:00.000Z' })
  })

  describe('failed reads are unknown, never "no corrections"', () => {
    const t = () => tables({ sa_soundoff_corrections: [correction(1), correction(2)], sa_soundoffs: [soundoff(1), soundoff(2)] })
    it('a failed LIST read is { ok: false }', async () => {
      expect(await run(t(), {}, isListRead).result).toEqual({ ok: false })
    })
    it('a failed TARGET chunk is { ok: false }', async () => {
      expect(await run(t(), {}, (q) => q.table === 'sa_soundoffs').result).toEqual({ ok: false })
    })
    it('a failed later-correction lookup is { ok: false } (an unknown "is anything newer?" must not show Revert)', async () => {
      expect(await run(t(), {}, (q) => q.table === 'sa_soundoff_corrections' && q.filters.some(([, a]) => a[0] === 'status' && a[1] === 'applied')).result).toEqual({ ok: false })
    })
    it('a throw while building the items (a malformed requested_by) is { ok: false }, not a rejection that escapes the catch', async () => {
      const bad = tables({ sa_soundoff_corrections: [correction(1, { requested_by: 12345 })], sa_soundoffs: [soundoff(1)] })
      await expect(run(bad, {}).result).resolves.toEqual({ ok: false })
    })
    it('failed NAME reads still render the rows, with null names (and the unknown filer failing closed)', async () => {
      const items = await okItems(run(t(), {}, (q) => q.table === 'profiles' || q.table === 'employees').result)
      expect(items).toHaveLength(2)
      expect(items.every((i) => i.saName === null && i.decidedByName === null && i.ownLoginUnknown === true && i.requestedByOwnLogin === false)).toBe(true)
    })
  })

  describe('thresholds (R2-P3b): nothing is cut at 1,000 rows or by a wide .in()', () => {
    it('1,001 corrections (1,000 + 1 on the second page) are ALL returned, in a stable order, with no duplicate', async () => {
      const rows: Row[] = Array.from({ length: 1001 }, (_, i) => correction(i + 1, { requested_at: TS(Math.floor(i / 3)) }))   // ties on requested_at
      const t = tables({ sa_soundoff_corrections: rows, sa_soundoffs: rows.map((r) => soundoff(Number(String(r.soundoff_id).slice(-12)))) })
      const { fake, result } = run(t)
      const items = await okItems(result)
      expect(items).toHaveLength(1001)
      expect(new Set(ids(items)).size).toBe(1001)
      for (let k = 1; k < items.length; k++) {
        const a = items[k - 1], b = items[k]
        expect(a.requestedAt > b.requestedAt || (a.requestedAt === b.requestedAt && a.id < b.id)).toBe(true)
      }
      // the list was paged: a full first page and a second one
      const pages = fake.requests.filter(isListRead)
      expect(pages.some((p) => p.range![0] === 1000)).toBe(true)
    })

    it('120 distinct profile ids and 120 distinct employee ids are looked up in chunks of at most 50 and every name resolves', async () => {
      const admins = Array.from({ length: 120 }, (_, i) => ({ id: uid(3000 + i), full_name: `Admin ${i}` }))
      const sas = Array.from({ length: 120 }, (_, i) => ({ id: uid(4000 + i), full_name: `SA ${i}`, user_id: uid(5000 + i), linked_user_ids: [] }))
      const rows: Row[] = sas.map((s, i) => correction(i + 1, { sa_id: s.id, decided_by: admins[i].id, requested_by: admins[i].id }))
      const t = tables({ sa_soundoff_corrections: rows, sa_soundoffs: rows.map((_, i) => soundoff(i + 1)), profiles: admins, employees: sas })
      const { fake, result } = run(t)
      const items = await okItems(result)
      expect(items).toHaveLength(120)
      expect(items.every((i) => i.saName?.startsWith('SA ') && i.decidedByName?.startsWith('Admin '))).toBe(true)
      const wide = fake.requests.flatMap((r) => r.filters.filter(([op, a]) => op === 'in' && Array.isArray(a[1])).map(([, a]) => (a[1] as unknown[]).length))
      expect(Math.max(...wide)).toBeLessThanOrEqual(50)
      for (const table of ['profiles', 'employees'] as const) {
        expect(fake.requests.filter((r) => r.table === table).length).toBeGreaterThanOrEqual(3)
      }
      // the target / later lookups are chunked too
      expect(fake.requests.filter((r) => r.table === 'sa_soundoffs').length).toBeGreaterThanOrEqual(3)
    })

    it('one failing NAME chunk nulls only the names of that chunk', async () => {
      const admins = Array.from({ length: 120 }, (_, i) => ({ id: uid(3000 + i), full_name: `Admin ${i}` }))
      const rows: Row[] = admins.map((a, i) => correction(i + 1, { decided_by: a.id }))
      const t = tables({ sa_soundoff_corrections: rows, sa_soundoffs: rows.map((_, i) => soundoff(i + 1)), profiles: admins })
      let n = 0
      const items = await okItems(run(t, {}, (q) => q.table === 'profiles' && ++n === 2).result)
      const nulls = items.filter((i) => i.decidedByName === null).length
      expect(nulls).toBeGreaterThan(0)
      expect(nulls).toBeLessThanOrEqual(50)
      expect(items.filter((i) => i.decidedByName !== null).length).toBe(120 - nulls)
    })

    it('one failing TARGET chunk (of three) is { ok: false }', async () => {
      const rows: Row[] = Array.from({ length: 120 }, (_, i) => correction(i + 1))
      const t = tables({ sa_soundoff_corrections: rows, sa_soundoffs: rows.map((_, i) => soundoff(i + 1)) })
      let n = 0
      expect(await run(t, {}, (q) => q.table === 'sa_soundoffs' && ++n === 2).result).toEqual({ ok: false })
    })
  })
})

describe('loadCorrectionHistoryFor (the detail page)', () => {
  const t = () => tables({
    sa_soundoff_corrections: [
      correction(1, { kind: 'add_end', created_soundoff_id: uid(77), before: [], after: [{ id: uid(77), submitted_at: '2026-05-05T10:00:00.000Z' }] }),
      correction(1, { id: uid(2001), status: 'reverted', reverted_by: ADMIN_B, reverted_at: TS(80), revert_reason: 'no', decided_at: TS(20) }),
      correction(1, { id: uid(2002), status: 'requested', decided_by: null, decided_at: null }),
      correction(1, { id: uid(2003), status: 'cancelled' }),
      correction(1, { id: uid(2004), status: 'rejected', decision_note: 'no', before: null, after: null }),
    ],
    sa_soundoffs: [soundoff(1), soundoff(77, { type: 'end' })],
  })

  it('returns only applied and reverted corrections (a rejected / cancelled / waiting row of the same sound-off is NOT returned), merged for the target and the created row', async () => {
    const fake = fakeAdmin({ tables: t() })
    namesClient = fake.client
    const forTarget = await loadCorrectionHistoryFor(fake.client, uid(1))
    expect(forTarget.ok && new Set(ids(forTarget.items))).toEqual(new Set([uid(1001), uid(2001)]))
    const forCreated = await loadCorrectionHistoryFor(fake.client, uid(77))
    expect(forCreated.ok && ids(forCreated.items)).toEqual([uid(1001)])
  })

  it('takes names from the service role; with no admin client the rows still come back with null names', async () => {
    const fake = fakeAdmin({ tables: t() })
    namesClient = fakeAdmin({ tables: { profiles: [{ id: ADMIN_A, full_name: 'Ana Admin' }], employees: [{ id: SA, full_name: 'Sam SA', user_id: null, linked_user_ids: [] }] } }).client
    const withNames = await loadCorrectionHistoryFor(fake.client, uid(1))
    expect(withNames.ok && withNames.items.find((i) => i.id === uid(1001))).toMatchObject({ decidedByName: 'Ana Admin', saName: 'Sam SA' })
    adminAvailable = false
    const without = await loadCorrectionHistoryFor(fake.client, uid(1))
    expect(without.ok && without.items.every((i) => i.decidedByName === null && i.saName === null)).toBe(true)
  })

  it('a failed read is { ok: false }', async () => {
    const fake = fakeAdmin({ tables: t(), failWhen: (q) => q.table === 'sa_soundoff_corrections' && q.range !== null })
    expect(await loadCorrectionHistoryFor(fake.client, uid(1))).toEqual({ ok: false })
  })
  it('a throw while building the items (a malformed requested_by) is { ok: false }, not a rejection that escapes the catch', async () => {
    const bad = tables({ sa_soundoff_corrections: [correction(1, { requested_by: 12345 })], sa_soundoffs: [soundoff(1)] })
    const fake = fakeAdmin({ tables: bad })
    namesClient = fake.client
    await expect(loadCorrectionHistoryFor(fake.client, uid(1))).resolves.toEqual({ ok: false })
  })
})

describe('loadRequestPreviews', () => {
  const NOW = Date.parse('2026-05-10T00:00:00Z')
  const LIVE = { id: uid(1), submitted_at: '2026-05-05T00:00:00.000Z', type: 'start', status: 'on_duty', shift: 'DS', deleted: false }
  const okPreview = (o: Record<string, unknown> = {}) => ({
    ok: true, fingerprint: 'fp-1', targetSnapshot: LIVE, windows: [], timestamps: [],
    target: { id: uid(1), submitted_at: LIVE.submitted_at, type: 'start', shift: 'DS' },
    cells: [{ periodStart: '2026-05-01', periodEnd: '2026-05-15', periodCode: '0926', openBefore: 2, openAfter: 0, workedMinsBefore: 0, workedMinsAfter: 690 }], ...o,
  })
  const req = (n: number, o: Partial<CorrectionListItem> = {}): CorrectionListItem => ({
    id: uid(1000 + n), saId: SA, saName: 'Sam SA', soundoffId: uid(n), kind: 'add_end', status: 'requested', reason: '  forgot to end  ',
    requestedAt: TS(n), proposedAt: '2026-05-05T11:00:00.000Z', decidedAt: null, decisionNote: null, reviewerProposedAt: null, decidedByName: null, revertedAt: null, revertedByName: null,
    revertReason: null, fromAt: null, toAt: null, targetInTrash: false, createdInTrash: false, isLatestForRows: true, blockedByCorrectionId: null, requestedByOwnLogin: true,
    ownLoginUnknown: false, targetAt: LIVE.submitted_at, targetType: 'start', targetSnapshot: { ...LIVE, id: uid(n) }, ...o,
  })
  beforeEach(() => { previewCorrection.mockReset(); previewCorrection.mockImplementation(async (_a: unknown, p: { soundoffId: string }) => okPreview({ targetSnapshot: { ...LIVE, id: p.soundoffId } })) })

  it('previews a card with the 4a previewCorrection, built from the stored row, mapped by the ONE client mapper', async () => {
    const out = await loadRequestPreviews({ tag: 'admin' }, [req(1)], NOW)
    expect(previewCorrection).toHaveBeenCalledWith({ tag: 'admin' }, { saId: SA, soundoffId: uid(1), kind: 'add_end', proposedAt: '2026-05-05T11:00:00.000Z', reason: 'forgot to end' }, NOW)
    expect(out[uid(1001)]).toMatchObject({ ok: true, preview: { fingerprint: 'fp-1', saName: 'Sam SA', kind: 'add_end', proposedAt: '2026-05-05T11:00:00.000Z', target: { id: uid(1), shift: 'DS' } } })
    expect(out[uid(1001)]).not.toHaveProperty('preview.targetSnapshot')
  })

  it('previews at most 20 (the first 20), at most 3 at a time; the rest are pending', async () => {
    let live = 0; let peak = 0
    previewCorrection.mockImplementation(async (_a: unknown, p: { soundoffId: string }) => {
      live++; peak = Math.max(peak, live)
      await new Promise((r) => setTimeout(r, 2))
      live--
      return okPreview({ targetSnapshot: { ...LIVE, id: p.soundoffId } })
    })
    const items = Array.from({ length: 25 }, (_, i) => req(i + 1))
    const out = await loadRequestPreviews({}, items, NOW)
    expect(previewCorrection.mock.calls.length).toBe(20)
    expect(peak).toBe(3)
    expect(items.slice(0, 20).every((i) => (out[i.id] as { ok: unknown }).ok === true)).toBe(true)
    expect(items.slice(20).map((i) => out[i.id])).toEqual(Array.from({ length: 5 }, () => ({ ok: 'pending' })))
  })

  it('only waiting SA-filed requests are previewed (admin-started and decided rows get no entry)', async () => {
    const out = await loadRequestPreviews({}, [req(1), req(2, { requestedByOwnLogin: false }), req(3, { status: 'applied' }), req(4, { ownLoginUnknown: true, requestedByOwnLogin: false })], NOW)
    expect(Object.keys(out)).toEqual([uid(1001)])
  })

  it('a per-item failure (refusal or a throw) is that card ok:false result; the others still resolve', async () => {
    previewCorrection.mockImplementation(async (_a: unknown, p: { soundoffId: string }) => {
      if (p.soundoffId === uid(1)) return { ok: false, code: 'would_worsen', message: 'That would make it worse.' }
      if (p.soundoffId === uid(2)) throw new Error('boom secret detail')
      return okPreview({ targetSnapshot: { ...LIVE, id: p.soundoffId } })
    })
    const out = await loadRequestPreviews({}, [req(1), req(2), req(3)], NOW)
    expect(out[uid(1001)]).toEqual({ ok: false, code: 'would_worsen', message: 'That would make it worse.' })
    expect(out[uid(1002)]).toEqual({ ok: false, code: 'unavailable', message: "Couldn't check the sound-offs right now — try again." })
    expect(JSON.stringify(out[uid(1002)])).not.toContain('boom')
    expect(out[uid(1003)]).toMatchObject({ ok: true })
  })

  it('a stored snapshot that differs from the fresh one (drift or a forged {}) is out_of_date; the same snapshot is fine', async () => {
    const out = await loadRequestPreviews({}, [
      req(1, { targetSnapshot: { ...LIVE, id: uid(1), shift: 'NS' } }), req(2, { targetSnapshot: {} }), req(3, { targetSnapshot: null }), req(4),
    ], NOW)
    expect(out[uid(1001)]).toEqual({ ok: 'out_of_date' })
    expect(out[uid(1002)]).toEqual({ ok: 'out_of_date' })
    expect(out[uid(1003)]).toEqual({ ok: 'out_of_date' })
    expect(out[uid(1004)]).toMatchObject({ ok: true })
  })

  it('a not_open preview is { ok: false, code: not_open } (not out of date)', async () => {
    previewCorrection.mockResolvedValue({ ok: false, code: 'not_open', message: 'That duty is no longer open, so there is nothing to fix.' })
    const out = await loadRequestPreviews({}, [req(1, { targetSnapshot: {} })], NOW)
    expect(out[uid(1001)]).toEqual({ ok: false, code: 'not_open', message: 'That duty is no longer open, so there is nothing to fix.' })
  })
})
