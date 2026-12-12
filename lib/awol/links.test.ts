import { describe, it, expect } from 'vitest'
import {
  awolCaseHref,
  awolCaseTab,
  formatNoticeSequence,
  getRelatedAwolCaseForMovement,
  getOpenAwolCasesForGuards,
  getAwolTabHintForGuard,
} from './links'

describe('awolCaseHref (pure router)', () => {
  const base = '/dashboard/admin/deployment/awol-notices'
  it('routes a closed case to the Resolved tab', () => {
    expect(awolCaseHref('g1', { confirmedAt: '2026-06-01', closedAt: '2026-06-05' }))
      .toBe(`${base}/resolved?employeeId=g1`)
  })
  it('routes a confirmed open case to the Active tab', () => {
    expect(awolCaseHref('g1', { confirmedAt: '2026-06-01', closedAt: null }))
      .toBe(`${base}/active?employeeId=g1`)
  })
  it('routes an unconfirmed open case to the Review tab', () => {
    expect(awolCaseHref('g1', { confirmedAt: null, closedAt: null }))
      .toBe(`${base}?employeeId=g1`)
  })
})

describe('awolCaseTab', () => {
  it('closed wins over confirmed', () => {
    expect(awolCaseTab({ confirmedAt: '2026-06-01', closedAt: '2026-06-05' })).toBe('resolved')
  })
  it('confirmed-open → active; unconfirmed-open → review', () => {
    expect(awolCaseTab({ confirmedAt: '2026-06-01', closedAt: null })).toBe('active')
    expect(awolCaseTab({ confirmedAt: null, closedAt: null })).toBe('review')
  })
})

describe('formatNoticeSequence', () => {
  it('formats 1–4 with ordinal suffixes', () => {
    expect(formatNoticeSequence(1)).toBe('1st notice')
    expect(formatNoticeSequence(2)).toBe('2nd notice')
    expect(formatNoticeSequence(3)).toBe('3rd notice')
    expect(formatNoticeSequence(4)).toBe('4th notice')
  })
  it('returns null for an unstarted sequence', () => {
    expect(formatNoticeSequence(0)).toBeNull()
  })
})

// Chainable stub that routes results based on which closed_at filter was applied.
// Each builder holds both the open and closed row sets and only serves results
// once the matching filter is recorded — so removing .is('closed_at', null) or
// .not('closed_at','is',null) from production makes the query return nothing
// and the affected test fails.
function stubClient(open: any[], closed: any[]) {
  function builder() {
    const b: any = {
      _open: open, _closed: closed,
      _guard: null, _inVals: null,
      _wantOpen: false, _wantClosed: false,
      from() { return b }, select() { return b },
      eq(_c: string, v: string) { b._guard = v; return b },
      is(col: string, val: any) {
        if (col === 'closed_at' && val === null) b._wantOpen = true
        return b
      },
      not(col: string, _op: string, _val: any) {
        if (col === 'closed_at') b._wantClosed = true
        return b
      },
      order() { return b }, limit() { return b },
      in(_c: string, vals: string[]) { b._inVals = vals; return b },
      async maybeSingle() {
        if (b._wantOpen) {
          return { data: b._open.find((r: any) => r.employee_id === b._guard) ?? null }
        }
        if (b._wantClosed) {
          return { data: b._closed.find((r: any) => r.employee_id === b._guard) ?? null }
        }
        return { data: null }
      },
      then(res: any) {
        let rows: any[]
        if (b._inVals) {
          // batch path (getOpenAwolCasesForGuards) — always uses .is('closed_at', null)
          const set = new Set(b._inVals)
          rows = b._wantOpen ? b._open.filter((r: any) => set.has(r.employee_id)) : []
        } else if (b._wantClosed) {
          rows = b._guard
            ? b._closed.filter((r: any) => r.employee_id === b._guard)
            : b._closed
        } else {
          rows = []
        }
        return Promise.resolve({ data: rows }).then(res)
      },
    }
    return b
  }
  return { from() { return builder() } }
}

const NOW = new Date('2026-06-12T00:00:00Z')

describe('getRelatedAwolCaseForMovement', () => {
  it('prefers the open case when one exists', async () => {
    const client = stubClient([{ id: 'c1', employee_id: 'g1', confirmed_at: '2026-06-01', closed_at: null, current_notice_sequence: 2 }], [])
    const r = await getRelatedAwolCaseForMovement(client, 'g1', 'm1', NOW)
    expect(r).toMatchObject({ id: 'c1', isClosed: false, sequence: 2 })
  })
  it('falls back to a recently-closed case when no open case exists', async () => {
    const client = stubClient([], [{ id: 'c0', employee_id: 'g1', confirmed_at: '2026-05-01', closed_at: '2026-05-20', outcome: 'returned', current_notice_sequence: 1, closing_movement_id: 'm1' }])
    const r = await getRelatedAwolCaseForMovement(client, 'g1', 'm1', NOW)
    expect(r).toMatchObject({ id: 'c0', isClosed: true, outcome: 'returned' })
  })
  it("keeps this movement's own off-ramp case regardless of age", async () => {
    const client = stubClient([], [{ id: 'c0', employee_id: 'g1', confirmed_at: '2025-01-01', closed_at: '2025-02-01', outcome: 'returned', current_notice_sequence: 1, closing_movement_id: 'm1' }])
    const r = await getRelatedAwolCaseForMovement(client, 'g1', 'm1', NOW)
    expect(r).toMatchObject({ id: 'c0', isClosed: true })
  })
  it('shows an unrelated closed case only when it closed within 60 days', async () => {
    const recent = { id: 'c-recent', employee_id: 'g1', confirmed_at: '2026-04-01', closed_at: '2026-05-01', outcome: 'returned', current_notice_sequence: 1, closing_movement_id: 'other-movement' }
    const r = await getRelatedAwolCaseForMovement(stubClient([], [recent]), 'g1', 'm1', NOW)
    expect(r).toMatchObject({ id: 'c-recent', isClosed: true })
  })
  it('drops an unrelated closed case older than 60 days (no more forever-banner)', async () => {
    const stale = { id: 'c-old', employee_id: 'g1', confirmed_at: '2025-01-01', closed_at: '2025-02-01', outcome: 'returned', current_notice_sequence: 1, closing_movement_id: 'other-movement' }
    const r = await getRelatedAwolCaseForMovement(stubClient([], [stale]), 'g1', 'm1', NOW)
    expect(r).toBeNull()
  })
  it('returns null when the guard has no case at all', async () => {
    expect(await getRelatedAwolCaseForMovement(stubClient([], []), 'g1', 'm1', NOW)).toBeNull()
  })
})

describe('getOpenAwolCasesForGuards', () => {
  it('maps guardId → open case with its notice sequence', async () => {
    const client = stubClient([{ id: 'c1', employee_id: 'g1', confirmed_at: '2026-06-01', closed_at: null, current_notice_sequence: 2 }], [])
    const map = await getOpenAwolCasesForGuards(client, ['g1', ''])
    expect(map.get('g1')).toMatchObject({ id: 'c1', confirmedAt: '2026-06-01', sequence: 2 })
    expect(map.size).toBe(1)
  })
})

describe('getAwolTabHintForGuard', () => {
  it('routes to Active for an open confirmed case', async () => {
    const client = stubClient([{ id: 'c1', employee_id: 'g1', confirmed_at: '2026-06-01', closed_at: null }], [])
    expect(await getAwolTabHintForGuard(client, 'g1')).toMatchObject({ tab: 'active' })
  })
  it('routes to Review for an open unconfirmed case', async () => {
    const client = stubClient([{ id: 'c1', employee_id: 'g1', confirmed_at: null, closed_at: null }], [])
    expect(await getAwolTabHintForGuard(client, 'g1')).toMatchObject({ tab: 'review' })
  })
  it('routes to Resolved when only a closed case exists', async () => {
    const client = stubClient([], [{ id: 'c0', employee_id: 'g1', confirmed_at: '2026-05-01', closed_at: '2026-05-20' }])
    expect(await getAwolTabHintForGuard(client, 'g1')).toMatchObject({ tab: 'resolved' })
  })
  it('returns null when the guard has no case at all', async () => {
    expect(await getAwolTabHintForGuard(stubClient([], []), 'g1')).toBeNull()
  })
})
