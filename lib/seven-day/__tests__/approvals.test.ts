// The 7th-Day Approvals list (issue #393): the merge of the two clients' reads, and the loader that pages through them.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ rpc: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ rpc: m.rpc, from: () => ({ select: () => ({ in: async () => ({ data: [], error: null }) }) }) }),
}))

import { mergeApprovals, type ApprovalClientRead } from '../approvals'
import { APPROVALS_MAX_PAGES, loadSevenDayApprovals } from '../load'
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
  beforeEach(() => { m.rpc.mockReset() })

  // A half list (one client only) would look complete, and the other client's cases would wait unseen.
  it('answers an error when either client cannot be read', async () => {
    m.rpc.mockImplementation(async (_fn: string, args: { p_client_kind: string }) => (args.p_client_kind === 'planet-sports'
      ? { data: null, error: { code: 'XX000' } }
      : page([group('g1', 'mcdonalds', [{ date: '2026-10-07' }])], 1)))
    expect(await loadSevenDayApprovals()).toEqual({ error: expect.any(String) })
  })

  // Reading only the first page would silently hide every case past the 100th.
  it('reads every page of a client', async () => {
    m.rpc.mockImplementation(async (_fn: string, args: { p_client_kind: string; p_offset: number }) => (args.p_client_kind === 'mcdonalds'
      ? page([group(`g-${args.p_offset}`, 'mcdonalds', [{ date: '2026-10-07' }])], 150)
      : page([], 0)))
    const r = await loadSevenDayApprovals()
    expect('ok' in r && r.data.rows.map((x) => x.group.guard_id)).toEqual(['g-0', 'g-100'])
    expect('ok' in r && r.data.truncated).toBe(false)
  })

  // Another approver decides a case between two page reads: every later case moves up one place, and the one that crossed the page edge is in neither page.
  it('reads a client again when its total changed between pages, so no waiting case is skipped', async () => {
    const waiting = Array.from({ length: 101 }, (_, i) => group(`g-${i}`, 'mcdonalds', [{ date: '2026-10-07' }]))
    m.rpc.mockImplementation(async (_fn: string, args: { p_client_kind: string; p_offset: number }) => {
      if (args.p_client_kind !== 'mcdonalds') return page([], 0)
      const answer = page(waiting.slice(args.p_offset, args.p_offset + 100), waiting.length)
      if (waiting.length === 101) waiting.shift()
      return answer
    })
    const r = await loadSevenDayApprovals()
    expect('ok' in r && r.data.rows.map((x) => x.group.guard_id)).toContain('g-100')
    expect('ok' in r && r.data).toMatchObject({ truncated: false, totalGroups: 100 })
  })

  // A list that keeps changing must end as "may be cut", not loop or pass for complete.
  it('says the list may be cut when the total changes on every try', async () => {
    let total = 500
    m.rpc.mockImplementation(async (_fn: string, args: { p_client_kind: string }) => (args.p_client_kind === 'mcdonalds' ? page([], --total) : page([], 0)))
    const r = await loadSevenDayApprovals()
    expect('ok' in r && r.data.truncated).toBe(true)
  })

  // An unbounded loop would time the page out; a silent stop would show a cut list as the whole one.
  it('stops at the page cap and says the list is cut', async () => {
    m.rpc.mockImplementation(async (_fn: string, args: { p_client_kind: string }) => (args.p_client_kind === 'mcdonalds' ? page([], 100_000) : page([], 0)))
    const r = await loadSevenDayApprovals()
    expect(m.rpc).toHaveBeenCalledTimes(APPROVALS_MAX_PAGES + 1)
    expect('ok' in r && r.data).toMatchObject({ truncated: true, totalGroups: 100_000 })
  })
})
