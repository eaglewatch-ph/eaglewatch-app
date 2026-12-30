// The 7th-Day Approvals list (issue #393): the merge of the two clients' reads, and the loaders that take a whole list in one call.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ rpc: vi.fn(), evidence: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: () => ({ select: () => ({ in: (_c: string, guards: string[]) => ({ in: async (_d: string, dates: string[]) => m.evidence(guards, dates) }) }) }) }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ rpc: m.rpc, from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }) }),
}))

import { mergeApprovals, type ApprovalClientRead } from '../approvals'
import { loadSevenDayApprovals, loadSevenDayOpen } from '../load'
import type { SevenDayAdvance, SevenDayClientKind, SevenDayGroup, SevenDayLink, SevenDayStatus } from '../types'

const group = (guard: string, clientKind: SevenDayClientKind, days: { date: string; status?: SevenDayStatus; filedAt?: string; links?: SevenDayLink[] }[]): SevenDayGroup => ({
  guard_id: guard, guard_full_name: null, guard_last_name: null, guard_first_name: null, guard_code: null, streak_start: '2026-10-01', streak_bounded: true,
  client_kind: clientKind, first_work_date: days[0].date, last_work_date: days[days.length - 1].date, day_count: days.length, repeat_this_month: 1,
  days: days.map((d, i) => ({
    id: `${guard}-${clientKind}-${i}`, work_date: d.date, detachment_id: 'det1', detachment_name: null, client_kind: clientKind, shift: null, day_number: 7 + i,
    status: d.status ?? 'for_approval', version: 1, pending_since: null, overdue: false, rejected: false, missing_since: null, current_decision: null, links: d.links ?? [],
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

  // A change of a waiting reason makes a new filing: read alone, it would send the case to the bottom of the list with a fresh "Waiting 0 days".
  it('keeps a reason changed twice at its first filing', () => {
    // ids as strings, out of order: sorted as text, "10" would come before "9"
    const link = (id: string, filedAt: string, live = false) => ({
      id, decision_id: null, superseded_at: live ? null : '2026-10-09T00:00:00Z', superseded_reason: live ? null : 'resubmitted', submission: { created_at: filedAt },
    }) as unknown as SevenDayLink
    const changed = [link('11', '2026-10-09T01:00:00Z', true), link('9', '2026-10-02T01:00:00Z'), link('10', '2026-10-05T01:00:00Z')]
    const list = mergeApprovals([read({ groups: [
      group('g-other', 'mcdonalds', [{ date: '2026-10-02', filedAt: '2026-10-04T01:00:00Z' }]),
      group('g-changed', 'mcdonalds', [{ date: '2026-10-02', filedAt: '2026-10-09T01:00:00Z', links: changed }]),
    ] })])
    expect(list.rows.map((r) => [r.group.guard_id, r.waitingSince])).toEqual([['g-changed', '2026-10-02T01:00:00Z'], ['g-other', '2026-10-04T01:00:00Z']])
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

const page = (groups: SevenDayGroup[], total: number, open: SevenDayAdvance[] = []) => ({
  data: { groups, total_groups: total, advance_total: open.length, advance: open, counts: { by_status: {}, overdue: 0, advance_for_approval: 0 } }, error: null,
})
/** The database side of McDonalds (the other client has nothing): as many of `waiting` as the call asks for, with the count of all. */
const serve = (waiting: SevenDayGroup[], open: SevenDayAdvance[] = []) => m.rpc.mockImplementation(async (_fn: string, args: { p_client_kind: string; p_offset: number; p_limit: number }) => (
  args.p_client_kind === 'mcdonalds' ? page(waiting.slice(args.p_offset, args.p_offset + args.p_limit), waiting.length, open) : page([], 0)))
const groups = (n: number, status?: SevenDayStatus) => Array.from({ length: n }, (_, i) => group(`g-${i}`, 'mcdonalds', [{ date: '2026-10-07', status }]))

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

  const load = async () => {
    const r = await loadSevenDayApprovals()
    if ('error' in r) throw new Error('unexpected load error')
    return r.data
  }

  // Asking for 100 would hide every case past the 100th, and reading page by page brings back the slow loop.
  it('takes a list of more than 100 cases whole, in one call per client', async () => {
    serve(groups(250))
    const list = await load()
    expect(list.rows).toHaveLength(250)
    expect(list.truncated).toBe(false)
    expect(m.rpc.mock.calls.map(([, args]) => [args.p_client_kind, args.p_limit])).toEqual([['mcdonalds', 1000], ['planet-sports', 1000]])
  })

  // A cut list shown as the whole one: the cases left out would wait unseen.
  it('says the list is cut when there are more cases than one call returns', async () => {
    serve(groups(1_200))
    expect(await load()).toMatchObject({ truncated: true, totalGroups: 1_200 })
  })
})

describe('loadSevenDayOpen', () => {
  beforeEach(() => { m.rpc.mockReset() })

  // Asking for 100 would hide every case past the 100th; a returned advance request left out is never resubmitted.
  it('takes a list of more than 100 cases whole, in one call, with every open advance request', async () => {
    serve(groups(250, 'pending_sa'), [advance('returned', '2026-10-09', 'returned')])
    const r = await loadSevenDayOpen({ clientKind: 'mcdonalds' })
    if ('error' in r) throw new Error('unexpected load error')
    expect(r.data.groups).toHaveLength(250)
    expect(r.data).toMatchObject({ truncated: false, advanceTotal: 1, advance: [{ id: 'returned' }] })
    expect(m.rpc).toHaveBeenCalledTimes(1)
    expect(m.rpc).toHaveBeenCalledWith('seven_day_page', expect.objectContaining({ p_status: ['pending_sa', 'returned'], p_limit: 1000 }))
  })

  // A cut list shown as the whole one reads as "nothing else to file".
  it('says the list is cut when there are more cases than one call returns', async () => {
    serve(groups(1_200, 'pending_sa'))
    const r = await loadSevenDayOpen({ clientKind: 'mcdonalds' })
    expect(r).toMatchObject({ ok: true, data: { truncated: true } })
  })
})
