import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeAdmin, uid, type Req } from './fake-admin'

vi.mock('server-only', () => ({}))

import {
  loadPendingRequests, loadWaitingIds, loadMyRequestRows, loadMyRequestsWindow, requestedByOwnLogin, requestedByOwnLoginFlags,
} from '@/lib/sa-payroll/corrections/pending'

type Row = Record<string, unknown>
const SA = uid(900)
const OTHER_SA = uid(901)
const SA_LOGIN = uid(920)
const SA_ALIAS = uid(921)
const ADMIN = uid(910)

const corr = (n: number, o: Row = {}): Row => ({
  id: uid(5000 + n), sa_id: SA, soundoff_id: uid(n), kind: 'add_end', status: 'requested', requested_at: '2026-05-05T00:00:00.000Z',
  decided_at: null, decision_note: null, target_snapshot: { id: uid(n), submitted_at: '2026-05-04T22:00:00.000Z' }, ...o,
})
const employees = (): Row[] => [
  { id: SA, full_name: 'Sam', user_id: SA_LOGIN, linked_user_ids: [SA_ALIAS] },
  { id: OTHER_SA, full_name: 'Olga', user_id: null, linked_user_ids: [] },
]
const failOn = (table: string) => (q: Req) => q.table === table
const onCorrections = (q: Req) => q.table === 'sa_soundoff_corrections'

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })

describe('loadPendingRequests', () => {
  it('selects the pending columns with status = requested, pages with the unique id order, and maps rows', async () => {
    const fake = fakeAdmin({ tables: { sa_soundoff_corrections: [corr(1), corr(2, { status: 'applied' }), corr(3, { sa_id: OTHER_SA })] } })
    const r = await loadPendingRequests(fake.client)
    expect(r).toEqual({
      ok: true,
      items: [
        { id: uid(5001), saId: SA, soundoffId: uid(1), kind: 'add_end', requestedAt: '2026-05-05T00:00:00.000Z', targetAt: '2026-05-04T22:00:00.000Z' },
        { id: uid(5003), saId: OTHER_SA, soundoffId: uid(3), kind: 'add_end', requestedAt: '2026-05-05T00:00:00.000Z', targetAt: '2026-05-04T22:00:00.000Z' },
      ],
    })
    const reads = fake.requests.filter(onCorrections)
    expect(reads[0].cols).toBe('id, sa_id, soundoff_id, kind, requested_at, target_snapshot')
    expect(reads[0].filters).toContainEqual(['eq', ['status', 'requested']])
    expect(reads.every((q) => q.range !== null && q.orders.at(-1) === 'id')).toBe(true)
  })

  it('returns ALL 1,001 rows across the 1,000-row page ceiling, each once', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => corr(i + 1, { id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}` }))
    const r = await loadPendingRequests(fakeAdmin({ tables: { sa_soundoff_corrections: rows } }).client)
    expect(r.ok && r.items.length).toBe(1001)
    expect(r.ok && new Set(r.items.map((i) => i.id)).size).toBe(1001)
  })

  it('any error is { ok: false } (never an empty list)', async () => {
    const fake = fakeAdmin({ tables: { sa_soundoff_corrections: [corr(1)] }, failWhen: onCorrections })
    expect(await loadPendingRequests(fake.client)).toEqual({ ok: false })
  })

  it('a thrown client error is { ok: false } too', async () => {
    expect(await loadPendingRequests({ from: () => { throw new Error('boom') } } as never)).toEqual({ ok: false })
  })

  it('targetAt comes from target_snapshot.submitted_at when it is a string, else null', async () => {
    const fake = fakeAdmin({ tables: { sa_soundoff_corrections: [
      corr(1, { target_snapshot: {} }), corr(2, { target_snapshot: null }), corr(3, { target_snapshot: { submitted_at: 12 } }), corr(4), corr(5, { target_snapshot: { submitted_at: 'garbage' } }),
    ] } })
    const r = await loadPendingRequests(fake.client)
    expect(r.ok && r.items.map((i) => i.targetAt)).toEqual([null, null, null, '2026-05-04T22:00:00.000Z', null]) // 'garbage' would make phtDateOf throw downstream
  })
})

describe('loadMyRequestRows', () => {
  it('reads requested + rejected rows of this SA, mapped to RequestRow', async () => {
    const fake = fakeAdmin({ tables: { sa_soundoff_corrections: [
      corr(1), corr(2, { status: 'rejected', decided_at: '2026-05-06T00:00:00.000Z', decision_note: 'no' }),
      corr(3, { status: 'applied' }), corr(4, { status: 'cancelled' }), corr(5, { sa_id: OTHER_SA }),
    ] } })
    const ids = [1, 2, 3, 4, 5].map((n) => uid(n))
    const r = await loadMyRequestRows(fake.client, SA, ids)
    expect(r).toEqual({
      ok: true,
      rows: [
        { id: uid(5001), soundoffId: uid(1), kind: 'add_end', status: 'requested', requestedAt: '2026-05-05T00:00:00.000Z', decidedAt: null, decisionNote: null },
        { id: uid(5002), soundoffId: uid(2), kind: 'add_end', status: 'rejected', requestedAt: '2026-05-05T00:00:00.000Z', decidedAt: '2026-05-06T00:00:00.000Z', decisionNote: 'no' },
      ],
    })
    const q = fake.requests.find(onCorrections)!
    expect(q.filters).toContainEqual(['in', ['status', ['requested', 'rejected']]])
    expect(q.filters).toContainEqual(['eq', ['sa_id', SA]])
  })

  it('chunks the sound-off ids: none over 50 per request, 120 ids = 3 requests', async () => {
    const ids = Array.from({ length: 120 }, (_, i) => uid(i + 1))
    const fake = fakeAdmin({ tables: { sa_soundoff_corrections: [corr(7), corr(110)] } })
    const r = await loadMyRequestRows(fake.client, SA, ids)
    expect(r.ok && r.rows.map((x) => x.soundoffId)).toEqual([uid(7), uid(110)])
    const reads = fake.requests.filter(onCorrections)
    expect(reads).toHaveLength(3)
    for (const q of reads) {
      const f = q.filters.find(([op, a]) => op === 'in' && a[0] === 'soundoff_id')!
      expect((f[1][1] as string[]).length).toBeLessThanOrEqual(50)
      expect(q.orders.at(-1)).toBe('id')
    }
  })

  it('no ids = no request, ok with no rows', async () => {
    const fake = fakeAdmin({ tables: { sa_soundoff_corrections: [corr(1)] } })
    expect(await loadMyRequestRows(fake.client, SA, [])).toEqual({ ok: true, rows: [] })
    expect(fake.requests).toHaveLength(0)
  })

  it('a failing chunk fails the whole read', async () => {
    let n = 0
    const fake = fakeAdmin({ tables: { sa_soundoff_corrections: [] }, failWhen: (q) => onCorrections(q) && ++n === 2 })
    const ids = Array.from({ length: 120 }, (_, i) => uid(i + 1))
    expect(await loadMyRequestRows(fake.client, SA, ids)).toEqual({ ok: false })
  })
})

describe('requestedByOwnLogin (the ONE SA-filed predicate)', () => {
  const run = (requestedBy: string, saId = SA, failWhen?: (q: Req) => boolean) =>
    requestedByOwnLogin(fakeAdmin({ tables: { employees: employees() }, failWhen }).client, { requestedBy, saId })

  it('true for the SA\'s primary login AND for a linked login', async () => {
    expect(await run(SA_LOGIN)).toEqual({ ok: true, filed: true })
    expect(await run(SA_ALIAS)).toEqual({ ok: true, filed: true })
  })
  it('a blank requester fails closed ({ ok: false }), never filed: false', async () => {
    for (const blank of ['', '   ']) expect(await run(blank)).toEqual({ ok: false })
  })
  it('false for an admin requester, and for a login that is a DIFFERENT SA', async () => {
    expect(await run(ADMIN)).toEqual({ ok: true, filed: false })
    expect(await run(SA_LOGIN, OTHER_SA)).toEqual({ ok: true, filed: false })
  })
  it('a lookup error is { ok: false }, never filed: false (fail closed)', async () => {
    expect(await run(SA_LOGIN, SA, failOn('employees'))).toEqual({ ok: false })
  })
})

describe('requestedByOwnLoginFlags', () => {
  const rows = [
    { id: 'r1', requestedBy: SA_LOGIN, saId: SA },
    { id: 'r2', requestedBy: ADMIN, saId: SA },
    { id: 'r3', requestedBy: SA_LOGIN, saId: SA },
    { id: 'r4', requestedBy: ADMIN, saId: OTHER_SA },
    { id: 'r5', requestedBy: SA_ALIAS, saId: SA },
  ]

  it('flags each row, with ONE employees lookup per distinct requester', async () => {
    const fake = fakeAdmin({ tables: { employees: employees() } })
    const r = await requestedByOwnLoginFlags(fake.client, rows)
    expect(r).toEqual({ ok: true, byId: { r1: true, r2: false, r3: true, r4: false, r5: true } })
    expect(fake.requests.filter((q) => q.table === 'employees')).toHaveLength(3) // SA_LOGIN, ADMIN, SA_ALIAS
  })

  it('a blank requester fails the whole batch, with no lookup', async () => {
    const fake = fakeAdmin({ tables: { employees: employees() } })
    expect(await requestedByOwnLoginFlags(fake.client, [...rows, { id: 'bad', requestedBy: '', saId: SA }])).toEqual({ ok: false })
    expect(fake.requests).toHaveLength(0)
  })

  it('no rows = no lookups', async () => {
    const fake = fakeAdmin({ tables: { employees: employees() } })
    expect(await requestedByOwnLoginFlags(fake.client, [])).toEqual({ ok: true, byId: {} })
    expect(fake.requests).toHaveLength(0)
  })

  it('a failing lookup fails the whole batch', async () => {
    const fake = fakeAdmin({ tables: { employees: employees() }, failWhen: (q) => q.table === 'employees' && q.filters.some(([op, a]) => op === 'or' && String(a[0]).includes(ADMIN)) })
    expect(await requestedByOwnLoginFlags(fake.client, rows)).toEqual({ ok: false })
  })

  it('many distinct requesters are all looked up once (chunked, none dropped)', async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ id: `r${i}`, requestedBy: uid(2000 + i), saId: SA }))
    const fake = fakeAdmin({ tables: { employees: employees() } })
    const r = await requestedByOwnLoginFlags(fake.client, [...many, ...many, { id: 'mine', requestedBy: SA_LOGIN, saId: SA }])
    expect(fake.requests.filter((q) => q.table === 'employees')).toHaveLength(26)
    expect(r.ok && r.byId.mine).toBe(true)
    expect(r.ok && r.byId.r0).toBe(false)
  })
})

describe('loadWaitingIds', () => {
  it('reads ONLY ids of status = requested (all SAs), sorted, paged with the unique id order', async () => {
    const fake = fakeAdmin({ tables: { sa_soundoff_corrections: [corr(3), corr(1), corr(2, { status: 'applied' }), corr(4, { sa_id: OTHER_SA })] } })
    const r = await loadWaitingIds(fake.client)
    expect(r).toEqual({ ok: true, ids: [uid(5001), uid(5003), uid(5004)] })
    const reads = fake.requests.filter(onCorrections)
    expect(reads[0].cols).toBe('id')
    expect(reads[0].filters).toContainEqual(['eq', ['status', 'requested']])
    expect(reads.every((q) => q.range !== null && q.orders.at(-1) === 'id')).toBe(true)
  })
  it('returns all 1,001 ids across the 1,000-row page ceiling', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => corr(i + 1, { id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}` }))
    const r = await loadWaitingIds(fakeAdmin({ tables: { sa_soundoff_corrections: rows } }).client)
    expect(r.ok && r.ids.length).toBe(1001)
  })
  it('an error or a throw is { ok: false }, never an empty list', async () => {
    expect(await loadWaitingIds(fakeAdmin({ tables: { sa_soundoff_corrections: [corr(1)] }, failWhen: onCorrections }).client)).toEqual({ ok: false })
    expect(await loadWaitingIds({ from: () => { throw new Error('boom') } } as never)).toEqual({ ok: false })
  })
})

describe('loadMyRequestsWindow', () => {
  const TODAY = '2026-10-29'   // window start = 2026-08-31 (59 days back) -> PHT midnight = 2026-08-30T16:00:00.000Z
  const at = (iso: string, n: number, o: Row = {}) => corr(n, { requested_at: iso, reviewer_proposed_at: null, proposed_at: null, ...o })
  const read = (f: ReturnType<typeof fakeAdmin>) => f.requests.find(onCorrections)!

  it('keeps rows from PHT midnight of day 60 on (a UTC-midnight slice would drop the first 8 hours) and drops older ones', async () => {
    const fake = fakeAdmin({ tables: { sa_soundoff_corrections: [
      at('2026-08-30T15:59:59.000Z', 1),   // 1s before the window
      at('2026-08-30T16:00:00.000Z', 2),   // first instant of 2026-08-31 PHT
      at('2026-08-30T20:00:00.000Z', 3),   // 2026-08-31 04:00 PHT: a UTC-midnight bound would wrongly exclude this
      at('2026-10-29T01:00:00.000Z', 4),
    ] } })
    const r = await loadMyRequestsWindow(fake.client, SA, TODAY)
    expect(r.ok && r.rows.map((x) => x.id)).toEqual([uid(5004), uid(5003), uid(5002)])   // newest first
  })

  it('returns all five statuses for THIS SA only', async () => {
    const fake = fakeAdmin({ tables: { sa_soundoff_corrections: [
      at('2026-10-01T00:00:00.000Z', 1, { status: 'requested' }), at('2026-10-02T00:00:00.000Z', 2, { status: 'applied' }),
      at('2026-10-03T00:00:00.000Z', 3, { status: 'rejected' }), at('2026-10-04T00:00:00.000Z', 4, { status: 'cancelled' }),
      at('2026-10-05T00:00:00.000Z', 5, { status: 'reverted' }), at('2026-10-06T00:00:00.000Z', 6, { sa_id: OTHER_SA }),
    ] } })
    const r = await loadMyRequestsWindow(fake.client, SA, TODAY)
    expect(r.ok && r.rows.map((x) => x.status)).toEqual(['reverted', 'cancelled', 'rejected', 'applied', 'requested'])
    const q = read(fake)
    expect(q.filters).toContainEqual(['eq', ['sa_id', SA]])
    expect(q.filters.some(([op, a]) => op === 'in' && a[0] === 'status')).toBe(false)   // no status filter at all
  })

  it('maps the row, including the reviewer time and the duty instant from the snapshot (null when unreadable)', async () => {
    const fake = fakeAdmin({ tables: { sa_soundoff_corrections: [
      at('2026-10-10T00:00:00.000Z', 1, { status: 'applied', proposed_at: '2026-10-09T12:00:00.000Z', reviewer_proposed_at: '2026-10-09T11:30:00.000Z', decided_at: '2026-10-11T00:00:00.000Z', decision_note: 'ok' }),
      at('2026-10-09T00:00:00.000Z', 2, { target_snapshot: { submitted_at: 'garbage' } }),
    ] } })
    const r = await loadMyRequestsWindow(fake.client, SA, TODAY)
    expect(r).toEqual({ ok: true, rows: [
      { id: uid(5001), soundoffId: uid(1), kind: 'add_end', status: 'applied', requestedAt: '2026-10-10T00:00:00.000Z', proposedAt: '2026-10-09T12:00:00.000Z',
        reviewerProposedAt: '2026-10-09T11:30:00.000Z', decidedAt: '2026-10-11T00:00:00.000Z', decisionNote: 'ok', targetAt: '2026-05-04T22:00:00.000Z' },
      { id: uid(5002), soundoffId: uid(2), kind: 'add_end', status: 'requested', requestedAt: '2026-10-09T00:00:00.000Z', proposedAt: null,
        reviewerProposedAt: null, decidedAt: null, decisionNote: null, targetAt: null },
    ] })
    expect(read(fake).cols).toContain('reviewer_proposed_at')
  })

  it('pages past the 1,000-row ceiling', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => at('2026-10-10T00:00:00.000Z', i + 1, { id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}` }))
    const r = await loadMyRequestsWindow(fakeAdmin({ tables: { sa_soundoff_corrections: rows } }).client, SA, TODAY)
    expect(r.ok && r.rows.length).toBe(1001)
  })

  it('any error or throw is { ok: false } with a constant log, never an empty list', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    spy.mockClear()   // beforeEach re-uses the one spy, so earlier tests' logs would sit at calls[0]
    expect(await loadMyRequestsWindow(fakeAdmin({ tables: { sa_soundoff_corrections: [corr(1)] }, failWhen: onCorrections }).client, SA, TODAY)).toEqual({ ok: false })
    expect(await loadMyRequestsWindow({ from: () => { throw new Error('boom') } } as never, SA, TODAY)).toEqual({ ok: false })
    expect(spy.mock.calls[0][0]).toBe('[sa-payroll/corrections] my requests window read failed')
  })
})
