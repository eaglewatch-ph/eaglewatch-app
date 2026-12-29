// The 7th-Day Approvals list (issue #393): the merge of the two clients' reads, and the loader that pages through them.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ rpc: vi.fn(), evidence: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ in: (_c: string, guards: string[]) => ({ in: async (_d: string, dates: string[]) => m.evidence(guards, dates) }) }) }) }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ rpc: m.rpc, from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }) }),
}))

import { mergeApprovals, type ApprovalClientRead } from '../approvals'
import { APPROVALS_MAX_PAGES, loadSevenDayApprovals, loadSevenDayOpen } from '../load'
import type { SevenDayAdvance, SevenDayClientKind, SevenDayGroup, SevenDayStatus } from '../types'

const group = (guard: string, clientKind: SevenDayClientKind, days: { date: string; status?: SevenDayStatus; filedAt?: string }[]): SevenDayGroup => ({
  guard_id: guard, guard_full_name: null, guard_last_name: null, guard_first_name: null, guard_code: null, streak_start: '2026-10-01', streak_bounded: true,
  client_kind: clientKind, first_work_date: days[0].date, last_work_date: days[days.length - 1].date, day_count: days.length, repeat_this_month: 1,
  days: days.map((d, i) => ({
    id: `${guard}-${clientKind}-${i}`, work_date: d.date, detachment_id: 'det1', detachment_name: null, client_kind: clientKind, shift: null, day_number: 7 + i,
    status: d.status ?? 'for_approval', version: 1, pending_since: null, overdue: false, rejected: false, missing_since: null, current_decision: null, links: [],
    current_submission: d.filedAt
      ? { id: `s-${guard}-${i}`, reason_preset: 'no_reliever', reason_text: 'No reliever came.', submitted_by_login: 'sa', submitted_by_employee: null, on_behalf: false, created_at: d.filedAt, submitted_by_name: null }
      : null,
  })),
})
const advance = (id: string, expected: string, status: SevenDayAdvance['status'] = 'for_approval'): SevenDayAdvance => ({
  id, guard_id: `g-${id}`, guard_full_name: null, guard_code: null, expected_date: expected, expected_streak_start: '2026-10-01', detachment_id: 'det1', client_kind: 'mcdonalds',
  status, version: 1, created_at: '2026-10-08T01:00:00Z', current_submission: null, current_decision: null,
})
const read = (over: Partial<ApprovalClientRead>): ApprovalClientRead => ({ groups: [], totalGroups: 0, truncated: false, advance: [], advanceForApproval: 0, ...over })

describe('mergeApprovals', () => {
  // A per-client list glued end to end (or ordered by work date) would leave the longest-waiting case below newer ones.
  it('orders both clients by when the reason was filed, counting only the days still waiting', () => {
    const list = mergeApprovals([
      read({ groups: [group('g-new', 'mcdonalds', [{ date: '2026-10-02', filedAt: '2026-10-09T01:00:00Z' }])] }),
      read({ groups: [
        group('g-mid', 'planet-sports', [{ date: '2026-10-08', filedAt: '2026-10-08T01:00:00Z' }]),
        // its old approved day must not make it look like the longest wait
        group('g-old', 'planet-sports', [{ date: '2026-10-07', status: 'approved', filedAt: '2026-10-01T01:00:00Z' }, { date: '2026-10-08', filedAt: '2026-10-07T01:00:00Z' }]),
      ] }),
    ])
    expect(list.rows.map((r) => r.group.guard_id)).toEqual(['g-old', 'g-mid', 'g-new'])
    expect(list.rows[0].waitingSince).toBe('2026-10-07T01:00:00Z')
  })

  // Keying by guard + streak alone would drop one client's days of a streak that spans both, and nobody would decide them.
  it('keeps both rows of a streak that spans both clients', () => {
    const day = { date: '2026-10-07', filedAt: '2026-10-08T01:00:00Z' }
    const list = mergeApprovals([read({ groups: [group('g1', 'mcdonalds', [day])] }), read({ groups: [group('g1', 'planet-sports', [day])] })])
    expect(list.rows.map((r) => r.key)).toEqual(['mcdonalds:g1:2026-10-01', 'planet-sports:g1:2026-10-01'])
  })

  // seven_day_page returns every OPEN advance request: a returned or approved one would be listed as waiting for a decision.
  it('keeps only advance requests for approval, nearest expected date first', () => {
    const list = mergeApprovals([
      read({ advance: [advance('late', '2026-10-20'), advance('returned', '2026-10-09', 'returned')] }),
      read({ advance: [advance('soon', '2026-10-10'), advance('approved', '2026-10-09', 'approved')] }),
    ])
    expect(list.advance.map((a) => a.id)).toEqual(['soon', 'late'])
  })
})

const page = (groups: SevenDayGroup[], total: number) => ({
  data: { groups, total_groups: total, advance_total: 0, advance: [], counts: { by_status: {}, overdue: 0, advance_for_approval: 0 } }, error: null,
})

describe('loadSevenDayApprovals', () => {
  beforeEach(() => {
    m.rpc.mockReset()
    m.evidence.mockReset()
    m.evidence.mockResolvedValue({ data: [], error: null })
  })

  // The chip would otherwise doubt every start that was not a filed rest day, or (on a failed read) lose the doubt altogether.
  it('says "start uncertain" from the live evidence for the rows returned, and from the stored flag when that cannot be read', async () => {
    const rows = () => [
      { ...group('g-gap', 'mcdonalds', [{ date: '2026-10-07' }]), streak_bounded: false },
      { ...group('g-unknown', 'mcdonalds', [{ date: '2026-10-07' }]), streak_bounded: false },
      { ...group('g-missing', 'mcdonalds', [{ date: '2026-10-07' }]), streak_bounded: false },
    ]
    m.rpc.mockImplementation(async (_fn: string, args: { p_client_kind: string }) => (args.p_client_kind === 'mcdonalds' ? page(rows(), 3) : page([], 0)))
    m.evidence.mockResolvedValue({ data: [
      { guard_id: 'g-gap', work_date: '2026-10-01', streak_start_evidence: 'filing_gap' },
      { guard_id: 'g-unknown', work_date: '2026-10-01', streak_start_evidence: 'unknown' },
    ], error: null })
    const flags = async () => {
      const r = await loadSevenDayApprovals()
      if ('error' in r) throw new Error(r.error)
      return Object.fromEntries(r.data.rows.map((row) => [row.group.guard_id, row.group.start_uncertain]))
    }
    expect(await flags()).toEqual({ 'g-gap': false, 'g-unknown': true, 'g-missing': true })
    expect(m.evidence).toHaveBeenCalledWith(['g-gap', 'g-unknown', 'g-missing'], ['2026-10-01'])

    m.evidence.mockResolvedValue({ data: null, error: { message: 'boom' } })
    expect(await flags()).toEqual({ 'g-gap': true, 'g-unknown': true, 'g-missing': true })
  })

  // A half list (one client only) would look complete, and the other client's cases would wait unseen.
  it('answers an error when either client cannot be read', async () => {
    m.rpc.mockImplementation(async (_fn: string, args: { p_client_kind: string }) => (args.p_client_kind === 'planet-sports'
      ? { data: null, error: { code: 'XX000' } }
      : page([group('g1', 'mcdonalds', [{ date: '2026-10-07' }])], 1)))
    expect(await loadSevenDayApprovals()).toEqual({ error: expect.any(String) })
  })

  /** The database side of one client: `waiting` in its order, and what happens to it right after the first page was read. */
  const serve = (waiting: SevenDayGroup[], afterFirstRead: () => void = () => {}) => {
    let changed = false
    m.rpc.mockImplementation(async (_fn: string, args: { p_client_kind: string; p_offset: number; p_limit: number }) => {
      if (args.p_client_kind !== 'mcdonalds') return page([], 0)
      const answer = page(waiting.slice(args.p_offset, args.p_offset + args.p_limit), waiting.length)
      if (!changed) { changed = true; afterFirstRead() }
      return answer
    })
  }
  const groups = (n: number) => Array.from({ length: n }, (_, i) => group(`g-${i}`, 'mcdonalds', [{ date: '2026-10-07' }]))
  const load = async () => {
    const r = await loadSevenDayApprovals()
    if ('error' in r) throw new Error('unexpected load error')
    return { ...r.data, guards: r.data.rows.map((x) => x.group.guard_id) }
  }

  // Reading only the first page would silently hide every case past the 100th.
  it('reads every page of a client', async () => {
    serve(groups(250))
    const list = await load()
    expect(new Set(list.guards).size).toBe(250)
    expect(list.truncated).toBe(false)
  })

  // Another approver decides between two page reads: later cases move up, and the one that crosses the page edge is in neither page.
  it.each<[string, (w: SevenDayGroup[]) => void]>([
    ['a case left the list', (w) => { w.shift() }],
    ['only the latest day of a case was decided, so it moved to the end (same total)', (w) => { w.push(w.shift()!) }],
    ['one case left while another arrived (same total)', (w) => { w.shift(); w.push(group('g-new', 'mcdonalds', [{ date: '2026-10-07' }])) }],
    ['a case left while one from a later page moved up (same page edge)', (w) => { w.shift(); w.unshift(w.pop()!) }],
    ['two cases swapped pages (same total, same page edge)', (w) => { const last = w.pop()!; w.push(w.shift()!); w.unshift(last) }],
    ['one case left, one moved up and an older one arrived (same total, same page edge, same case count)', (w) => {
      w.shift()
      const up = w.splice(99, 1)[0]
      w.unshift(up)
      w.push(group('g-new', 'mcdonalds', [{ date: '2026-10-07' }]))
    }],
  ])('reads the client again when %s', async (_name, change) => {
    const waiting = groups(130)
    serve(waiting, () => change(waiting))
    const list = await load()
    expect([...list.guards].sort()).toEqual(waiting.map((g) => g.guard_id).sort())
    expect(list.truncated).toBe(false)
  })

  // A list that keeps changing must end as "may be cut", not loop or pass for complete.
  it('says the list may be cut when it changes on every try', async () => {
    const waiting = groups(130)
    m.rpc.mockImplementation(async (_fn: string, args: { p_client_kind: string; p_offset: number; p_limit: number }) => {
      if (args.p_client_kind !== 'mcdonalds') return page([], 0)
      waiting.push(waiting.shift()!)
      return page(waiting.slice(args.p_offset, args.p_offset + args.p_limit), waiting.length)
    })
    expect((await load()).truncated).toBe(true)
  })

  // The same case can hop over the page edge in both passes: they agree with each other, but a case is listed twice and one is missing.
  it('does not accept two equal passes that list a case twice', async () => {
    const waiting = groups(101)
    m.rpc.mockImplementation(async (_fn: string, args: { p_client_kind: string; p_offset: number }) => {
      if (args.p_client_kind !== 'mcdonalds') return page([], 0)
      return page(args.p_offset === 0 ? waiting.slice(0, 100) : [waiting[99]], 101)
    })
    expect((await load()).truncated).toBe(true)
  })

  // One page is one database read: reading it twice would only slow the usual case down.
  it('reads a client with a single page once', async () => {
    serve(groups(100))
    expect((await load()).truncated).toBe(false)
    expect(m.rpc).toHaveBeenCalledTimes(2)
  })

  // An unbounded loop would time the page out; a silent stop would show a cut list as the whole one.
  it('stops at the page cap and says the list is cut', async () => {
    serve(groups(1_200))
    expect(await load()).toMatchObject({ truncated: true, totalGroups: 1_200 })
    expect(m.rpc.mock.calls.length).toBeLessThanOrEqual(2 * APPROVALS_MAX_PAGES + 1)
  })
})

describe('loadSevenDayOpen', () => {
  beforeEach(() => { m.rpc.mockReset() })

  // A case listed twice is ticked and sent twice; a returned advance request left out is never resubmitted.
  it('holds each case once over two pages and keeps every open advance request', async () => {
    const waiting = Array.from({ length: 101 }, (_, i) => group(`g-${i}`, 'mcdonalds', [{ date: '2026-10-07', status: 'pending_sa' }]))
    m.rpc.mockImplementation(async (_fn: string, args: { p_offset: number }) => ({
      data: {
        ...page(args.p_offset === 0 ? waiting.slice(0, 100) : [waiting[99]], 101).data,
        advance_total: 1, advance: [advance('returned', '2026-10-09', 'returned')],
      },
      error: null,
    }))
    const r = await loadSevenDayOpen({ clientKind: 'mcdonalds' })
    if ('error' in r) throw new Error('unexpected load error')
    expect(r.data.groups.map((g) => g.guard_id)).toEqual(waiting.slice(0, 100).map((g) => g.guard_id))
    expect(r.data).toMatchObject({ truncated: true, advanceTotal: 1, advance: [{ id: 'returned' }] })
    expect(m.rpc).toHaveBeenCalledWith('seven_day_page', expect.objectContaining({ p_status: ['pending_sa', 'returned'] }))
  })
})
