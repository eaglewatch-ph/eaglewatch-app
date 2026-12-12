// The browser mirror of findDuplicateMovement (Q-A, PR 4 T24): the amber "Possible duplicate ... Filing again will
// auto-flag this submission" warning must not appear for a cancelled or withdrawn record, because filing again would
// NOT be flagged (duplicate detection ignores those two statuses). A live record still warns.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'

type Row = Record<string, unknown>
const state = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, queries: 0, notCalls: [] as unknown[][] }))

// Filter-aware fake of the browser client's builder. `.or` (the system-filed exclusion) is a no-op: the rows here are
// all person-filed, and that filter has its own tests (system-filed-readers.test.ts). `.not` is applied for real.
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => {
      let result = [...state.rows]
      const b: Record<string, unknown> = {}
      b.select = () => b
      b.or = () => b
      b.limit = () => b
      b.order = () => b
      b.eq = (col: string, val: unknown) => { result = result.filter((r) => r[col] === val); return b }
      b.is = (col: string, val: unknown) => { result = result.filter((r) => (r[col] ?? null) === val); return b }
      b.not = (col: string, op: string, val: string) => {
        state.notCalls.push([col, op, val])
        if (op !== 'in') throw new Error(`fake .not: unsupported operator ${op}`)
        const banned = val.replace(/^\(|\)$/g, '').split(',').map((v) => v.trim().replace(/^"|"$/g, ''))
        result = result.filter((r) => !banned.includes(String(r[col])))
        return b
      }
      b.maybeSingle = () => {
        state.queries += 1
        result.sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)))
        return Promise.resolve({ data: result[0] ?? null, error: null })
      }
      return b
    },
  }),
}))

import DuplicateMovementWarning from './DuplicateMovementWarning'

const row = (over: Row): Row => ({
  id: 'mv-1', guard_id: 'g1', movement_type: 'assignment_order', effective_date: '2026-11-05', detachment_id: 'd1',
  review_status: 'acknowledged', duplicate_of: null, created_at: '2026-11-05T01:00:00Z', ...over,
})

function renderWarning() {
  return render(
    <DuplicateMovementWarning guardId="g1" movementType="assignment_order" effectiveDate="2026-11-05" detachmentId="d1" />,
  )
}
// The component debounces 300 ms, then queries; wait for the query to have run before asserting an ABSENCE.
async function queryRan() {
  await waitFor(() => expect(state.queries).toBe(1), { timeout: 2000 })
  await new Promise((r) => setTimeout(r, 0)) // let the state update after the awaited query flush
}

beforeEach(() => { state.rows = []; state.queries = 0; state.notCalls = [] })
afterEach(cleanup)

describe('DuplicateMovementWarning follows the server predicate', () => {
  it.each(['cancelled', 'withdrawn'])('a %s record alone shows NO warning', async (status) => {
    state.rows = [row({ review_status: status })]
    const { container } = renderWarning()
    await queryRan()
    expect(container.textContent).not.toMatch(/Possible duplicate|auto-flag/)
  })

  it.each(['pending', 'acknowledged', 'flagged', 'needs_review', 'deployed'])('a live %s record still warns (control)', async (status) => {
    state.rows = [row({ review_status: status })]
    const { findByText, container } = renderWarning()
    await findByText(/Possible duplicate/, undefined, { timeout: 2000 })
    expect(container.textContent).toContain('Filing again will auto-flag this submission.')
    expect(container.textContent).toContain(status)
  })

  it('a cancelled record older than a live one: the warning links the LIVE record', async () => {
    state.rows = [
      row({ id: 'mv-void', review_status: 'cancelled', created_at: '2026-11-05T01:00:00Z' }),
      row({ id: 'mv-live', review_status: 'acknowledged', created_at: '2026-11-05T02:00:00Z' }),
    ]
    const { findByText } = renderWarning()
    const link = await findByText(/View existing record/, undefined, { timeout: 2000 })
    expect(link.closest('a')?.getAttribute('href')).toBe('/dashboard/admin/deployment/guard-movement/mv-live')
  })

  it('asks the database to exclude exactly the shared list', async () => {
    renderWarning()
    await queryRan()
    expect(state.notCalls).toEqual([['review_status', 'in', '(cancelled,withdrawn)']])
  })
})

describe('DuplicateMovementWarning timer hygiene', () => {
  it('clears its debounce timer on unmount: no lookup fires after the form is gone', () => {
    vi.useFakeTimers()
    try {
      const { unmount } = renderWarning()
      unmount()
      vi.advanceTimersByTime(1000)
      expect(state.queries).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})
