// The Non-compliance tables are paged on the server: the page renders the summary + page 1 of each table, and every pager /
// pill / page-size change calls the `loadNonCompliancePage` action. These pin the client half of that (busy state, stale
// responses, snap-to-last-page, refetch after a server re-render, the keyset export loop, the debounced search draft).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'

const replace = vi.fn()
const push = vi.fn()
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace, push, refresh: vi.fn() }),
  usePathname: () => '/nc',
  useSearchParams: () => new URLSearchParams(''),
}))

const loadNonCompliancePage = vi.fn()
const exportNonComplianceBatch = vi.fn()
vi.mock('@/app/dashboard/reports/securityassistant/_shared/noncompliance-actions', () => ({
  loadNonCompliancePage: (...a: unknown[]) => loadNonCompliancePage(...a),
  exportNonComplianceBatch: (...a: unknown[]) => exportNonComplianceBatch(...a),
}))
const exportRowsToXlsx = vi.fn()
vi.mock('@/lib/export-xlsx', () => ({ exportRowsToXlsx: (...a: unknown[]) => exportRowsToXlsx(...a) }))
vi.mock('../DeviationActionMenu', () => ({
  default: ({ payload, actions }: { payload: { deviationKey: string }; actions?: { reason: string | null }[] }) => (
    <span data-testid={`acts-${payload.deviationKey}`}>{(actions ?? []).map((a) => a.reason).join(',')}</span>
  ),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import NonComplianceDashboard, { type DeviationRow } from '../NonComplianceDashboard'

function row(i: number, over: Partial<DeviationRow> = {}): DeviationRow & { kind: 'late_start' } {
  return {
    id: `late_start:g${i}:2026-10-01`,
    guardId: `g${i}`,
    guardName: `Guard ${String(i).padStart(2, '0')}`,
    guardCode: `C${i}`,
    detachmentId: 'd1',
    detachmentName: 'Store One',
    saId: null,
    saName: null,
    date: '2026-10-01',
    time: null,
    shift: null,
    kind: 'late_start',
    ...over,
  }
}
const rows = (from: number, n: number) => Array.from({ length: n }, (_, k) => row(from + k))

const EMPTY_BOARD = { '*': { guard_count: 0, top: [] } }
function summary(total = 25) {
  return {
    totals: { attendance: total, uir: 0, inspection: 0 },
    kindCounts: { attendance: { late_start: 20, missing_end: 5 }, uir: {}, inspection: {} },
    leaders: {
      attendance: {
        '*': { guard_count: 12, top: [{ guard_id: 'g1', name: 'Alpha Star', code: 'A1', det: 'Store One', count: 7 }] },
        late_start: { guard_count: 4, top: [{ guard_id: 'g2', name: 'Bravo Late', code: 'B2', det: 'Store Two', count: 3 }] },
        missing_end: { guard_count: 0, top: [] },
      },
      uir: EMPTY_BOARD,
      inspection: EMPTY_BOARD,
    },
  }
}

type Over = Record<string, unknown>
function props(over: Over = {}) {
  const total = (over.total as number | undefined) ?? 25
  return {
    clientKind: 'mcdonalds' as const,
    summary: summary(total),
    pages: {
      attendance: { total, rows: rows(1, 10) },
      uir: { total: 0, rows: [] },
      inspection: { total: 0, rows: [] },
    },
    allStart: '2025-01-01' as string | null,
    search: '',
    saOptions: [],
    detachments: [{ id: 'd1', name: 'Store One' }],
    isAdmin: true,
    canApprove: true,
    writableDetachmentIds: null as string[] | null,
    currentSaFilter: null,
    currentDetachment: '',
    currentGuard: '',
    periodStart: '2026-09-06',
    periodEnd: '2026-10-06',
    loadError: null,
    today: '2026-10-06',
    ...over,
  }
}
const ok = (total: number, r: DeviationRow[], extra: Over = {}) => ({ ok: true, data: { total, rows: r, ...extra } })
const guardNames = () => screen.queryAllByText(/^Guard \d\d$/).map((e) => e.textContent)

let mobile = false
beforeEach(() => {
  replace.mockReset(); push.mockReset()
  loadNonCompliancePage.mockReset(); exportNonComplianceBatch.mockReset(); exportRowsToXlsx.mockReset()
  mobile = false
  window.matchMedia = ((q: string) => ({ matches: mobile && q.includes('640'), addEventListener() {}, removeEventListener() {} })) as never
})
afterEach(() => { vi.useRealTimers() })

describe('NonComplianceDashboard — server-paged tables', () => {
  it('renders the server page and its total; next page asks the action for (null, offset 10, limit 10) and shows the answer', async () => {
    loadNonCompliancePage.mockResolvedValue(ok(25, rows(11, 10)))
    render(<NonComplianceDashboard {...props()} />)
    expect(guardNames()).toHaveLength(10)
    expect(screen.getByText('1–10 of 25')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Next page'))
    await waitFor(() => expect(guardNames()[0]).toBe('Guard 11'))
    expect(loadNonCompliancePage).toHaveBeenCalledTimes(1)
    expect(loadNonCompliancePage).toHaveBeenCalledWith(expect.objectContaining({
      clientKind: 'mcdonalds', category: 'attendance', kind: null, offset: 10, limit: 10,
      periodStart: '2026-09-06', periodEnd: '2026-10-06', search: '',
    }))
    expect(screen.getByText('11–20 of 25')).toBeTruthy()
  })

  it('passes the URL filters (sa, store, guard, q) to the action as plain strings', async () => {
    loadNonCompliancePage.mockResolvedValue(ok(25, rows(11, 10)))
    render(<NonComplianceDashboard {...props({ currentSaFilter: 'sa-1', currentDetachment: 'd1', currentGuard: 'g-9', search: 'cruz' })} />)
    fireEvent.click(screen.getByLabelText('Next page'))
    await waitFor(() => expect(loadNonCompliancePage).toHaveBeenCalled())
    expect(loadNonCompliancePage).toHaveBeenCalledWith(expect.objectContaining({
      saFilter: 'sa-1', detachmentFilter: 'd1', guardFilter: 'g-9', search: 'cruz',
    }))
  })

  it('a kind pill fetches (kind, offset 0, limit 10); the leaderboard follows the pill with "of {guard_count}"', async () => {
    loadNonCompliancePage.mockResolvedValue(ok(20, rows(31, 10)))
    render(<NonComplianceDashboard {...props()} />)
    expect(screen.getByText('Alpha Star')).toBeTruthy()
    expect(screen.getByText('of 12')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Late start: 20/ }))
    await waitFor(() => expect(guardNames()[0]).toBe('Guard 31'))
    expect(loadNonCompliancePage).toHaveBeenCalledWith(expect.objectContaining({ kind: 'late_start', offset: 0, limit: 10 }))
    expect(screen.getByText('Bravo Late')).toBeTruthy()
    expect(screen.queryByText('Alpha Star')).toBeNull()
    expect(screen.getByText('of 4')).toBeTruthy()
    // header: "x of y" with y = the category total
    expect(screen.getByText('20 of 25')).toBeTruthy()
  })

  it('keeps the old rows (dimmed) while a page loads', async () => {
    let resolve!: (v: unknown) => void
    loadNonCompliancePage.mockReturnValue(new Promise((r) => { resolve = r }))
    const { container } = render(<NonComplianceDashboard {...props()} />)
    fireEvent.click(screen.getByLabelText('Next page'))
    expect(guardNames()[0]).toBe('Guard 01')
    expect(container.querySelector('[aria-busy="true"]')).toBeTruthy()
    await act(async () => { resolve(ok(25, rows(11, 10))) })
    expect(guardNames()[0]).toBe('Guard 11')
    expect(container.querySelector('[aria-busy="true"]')).toBeNull()
  })

  it('snaps to the last page when the total shrinks under the current page, and refetches it', async () => {
    loadNonCompliancePage
      .mockResolvedValueOnce(ok(25, rows(11, 10)))      // page 2
      .mockResolvedValueOnce(ok(12, []))                // page 3 — the set shrank to 12 rows
      .mockResolvedValueOnce(ok(12, rows(11, 2)))       // the snap target, page 2 of 2
    render(<NonComplianceDashboard {...props()} />)
    fireEvent.click(screen.getByLabelText('Next page'))
    await waitFor(() => expect(guardNames()[0]).toBe('Guard 11'))
    fireEvent.click(screen.getByLabelText('Next page'))
    await waitFor(() => expect(loadNonCompliancePage).toHaveBeenCalledTimes(3))
    expect(loadNonCompliancePage.mock.calls[1][0]).toMatchObject({ offset: 20 })
    expect(loadNonCompliancePage.mock.calls[2][0]).toMatchObject({ offset: 10 })
    await waitFor(() => expect(screen.getByText('Page 2 of 2')).toBeTruthy())
    expect(guardNames()).toEqual(['Guard 11', 'Guard 12'])
  })

  it('drops a stale response that resolves after a newer request', async () => {
    const pending: Array<(v: unknown) => void> = []
    loadNonCompliancePage.mockImplementation(() => new Promise((r) => { pending.push(r) }))
    render(<NonComplianceDashboard {...props()} />)
    fireEvent.click(screen.getByLabelText('Next page'))   // request A: offset 10
    fireEvent.click(screen.getByLabelText('Last page'))   // request B: offset 20
    expect(pending).toHaveLength(2)
    await act(async () => { pending[1](ok(25, rows(21, 5))) })
    expect(guardNames()[0]).toBe('Guard 21')
    await act(async () => { pending[0](ok(25, rows(11, 10))) }) // A answers late
    expect(guardNames()[0]).toBe('Guard 21')
    expect(screen.getByText('21–25 of 25')).toBeTruthy()
  })

  it('refetches the current page when new server props arrive and the table is not on its default state', async () => {
    loadNonCompliancePage
      .mockResolvedValueOnce(ok(45, rows(11, 10)))
      .mockResolvedValueOnce(ok(45, rows(21, 10)))
      .mockResolvedValueOnce(ok(45, [row(21, { actions: [{ id: 'a1', actionType: 'reason', reason: 'late bus', submittedByName: 'SA', submittedAt: '2026-10-05T00:00:00Z' }] }), ...rows(22, 9)]))
    const p = props({ total: 45 })
    const { rerender } = render(<NonComplianceDashboard {...p} />)
    fireEvent.click(screen.getByLabelText('Next page'))
    await waitFor(() => expect(guardNames()[0]).toBe('Guard 11'))
    fireEvent.click(screen.getByLabelText('Next page'))
    await waitFor(() => expect(guardNames()[0]).toBe('Guard 21'))
    expect(screen.getByTestId('acts-late_start:g21:2026-10-01').textContent).toBe('')
    // the reason action revalidates the page: a fresh server render hands down new `pages`
    rerender(<NonComplianceDashboard {...p} pages={{ ...p.pages, attendance: { total: 45, rows: rows(1, 10) } }} />)
    await waitFor(() => expect(loadNonCompliancePage).toHaveBeenCalledTimes(3))
    expect(loadNonCompliancePage.mock.calls[2][0]).toMatchObject({ offset: 20, limit: 10 })
    await waitFor(() => expect(screen.getByTestId('acts-late_start:g21:2026-10-01').textContent).toBe('late bus'))
  })

  it('does NOT refetch on new server props while the table is on its default state', () => {
    const p = props()
    const { rerender } = render(<NonComplianceDashboard {...p} />)
    rerender(<NonComplianceDashboard {...p} pages={{ ...p.pages, attendance: { total: 25, rows: rows(1, 10) } }} />)
    expect(loadNonCompliancePage).not.toHaveBeenCalled()
  })

  it('"View all (N)" is offered up to 250 rows and hidden above it', () => {
    const { unmount } = render(<NonComplianceDashboard {...props({ total: 250 })} />)
    expect(screen.getByText('View all (250)')).toBeTruthy()
    unmount()
    render(<NonComplianceDashboard {...props({ total: 251 })} />)
    expect(screen.queryByText(/View all/)).toBeNull()
  })

  it('shows the fixed retry text when a page fails and keeps the rows that were there', async () => {
    loadNonCompliancePage.mockResolvedValue({ error: "Couldn't load this table — reload and try again." })
    render(<NonComplianceDashboard {...props()} />)
    fireEvent.click(screen.getByLabelText('Next page'))
    await waitFor(() => expect(screen.getByText(/Couldn't load this table/)).toBeTruthy())
    expect(guardNames()[0]).toBe('Guard 01')
  })

  // #1758: rows must always belong to the kind the header names. A is "Late start" page 2, B is "No end-of-duty".
  describe('switching kind never shows the previous kind\'s rows (#1758)', () => {
    const missing = (i: number) => ({ ...row(i), kind: 'missing_end' as never })
    async function onLateStartPage2() {
      loadNonCompliancePage.mockResolvedValueOnce(ok(20, rows(31, 10)))        // late_start, page 1
        .mockResolvedValueOnce(ok(20, rows(41, 10)))                           // late_start, page 2
      render(<NonComplianceDashboard {...props()} />)
      fireEvent.click(screen.getByRole('button', { name: /Late start: 20/ }))
      await waitFor(() => expect(guardNames()[0]).toBe('Guard 31'))
      fireEvent.click(screen.getByLabelText('Next page'))
      await waitFor(() => expect(guardNames()[0]).toBe('Guard 41'))
    }

    it('drops A\'s rows and total while B is loading, then shows B', async () => {
      await onLateStartPage2()
      let resolve!: (v: unknown) => void
      loadNonCompliancePage.mockReturnValueOnce(new Promise((r) => { resolve = r }))
      fireEvent.click(screen.getByRole('button', { name: /No end-of-duty: 5/ }))
      expect(guardNames()).toEqual([])
      expect(screen.queryByText(/of 20/)).toBeNull()
      expect(screen.getByText(/Filtered: No end-of-duty/)).toBeTruthy()
      expect(screen.getByRole('status').textContent).toMatch(/Loading/)
      await act(async () => { resolve(ok(5, [missing(51), missing(52)])) })
      expect(guardNames()).toEqual(['Guard 51', 'Guard 52'])
      expect(screen.getByText('5 of 25')).toBeTruthy()
    })

    it('a failed B fetch shows the notice and an empty state, never A\'s rows', async () => {
      await onLateStartPage2()
      loadNonCompliancePage.mockResolvedValueOnce({ error: "Couldn't load this table — reload and try again." })
      fireEvent.click(screen.getByRole('button', { name: /No end-of-duty: 5/ }))
      await waitFor(() => expect(screen.getByText(/Couldn't load this table/)).toBeTruthy())
      expect(guardNames()).toEqual([])
      expect(screen.getByText(/Filtered: No end-of-duty/)).toBeTruthy()
      expect(screen.queryByText(/of 20/)).toBeNull()
      // the failed table must not silently retry (the page-snap effect must not fire on the empty placeholder)
      expect(loadNonCompliancePage).toHaveBeenCalledTimes(3)
    })

    it('the first pill pick does not leave the unfiltered server page under the pill\'s header', async () => {
      let resolve!: (v: unknown) => void
      loadNonCompliancePage.mockReturnValueOnce(new Promise((r) => { resolve = r }))
      render(<NonComplianceDashboard {...props()} />)
      expect(guardNames()).toHaveLength(10)
      fireEvent.click(screen.getByRole('button', { name: /Late start: 20/ }))
      expect(guardNames()).toEqual([])
      await act(async () => { resolve(ok(20, rows(31, 10))) })
      expect(guardNames()[0]).toBe('Guard 31')
    })
  })

  it('shows a small non-fatal notice when the page came back without its deviation notes', async () => {
    loadNonCompliancePage.mockResolvedValue(ok(25, rows(11, 10), { actionsUnavailable: true }))
    render(<NonComplianceDashboard {...props()} />)
    fireEvent.click(screen.getByLabelText('Next page'))
    await waitFor(() => expect(guardNames()[0]).toBe('Guard 11'))
    expect(screen.getByText(/deviation notes/i)).toBeTruthy()
  })

  it('on a phone the first page is the first 5 of the server\'s 10, and the next page is fetched at offset 5', async () => {
    mobile = true
    loadNonCompliancePage.mockResolvedValue(ok(25, rows(6, 5)))
    render(<NonComplianceDashboard {...props()} />)
    await waitFor(() => expect(guardNames()).toHaveLength(5))
    expect(guardNames()[4]).toBe('Guard 05')
    expect(loadNonCompliancePage).not.toHaveBeenCalled()
    fireEvent.click(screen.getByLabelText('Next page'))
    await waitFor(() => expect(guardNames()[0]).toBe('Guard 06'))
    expect(loadNonCompliancePage).toHaveBeenCalledWith(expect.objectContaining({ offset: 5, limit: 5 }))
  })

  it('the All chip is active when the period is [allStart, today]', () => {
    render(<NonComplianceDashboard {...props({ periodStart: '2025-01-01', periodEnd: '2026-10-06' })} />)
    const chips = screen.getByText('Period:').parentElement as HTMLElement
    expect(within(chips).getByRole('button', { name: 'All' }).className).toContain('bg-blue-600')
    expect(within(chips).getByRole('button', { name: '30d' }).className).not.toContain('bg-blue-600')
  })

  it('no All chip without allStart', () => {
    render(<NonComplianceDashboard {...props({ allStart: null })} />)
    const chips = screen.getByText('Period:').parentElement as HTMLElement
    expect(within(chips).queryByRole('button', { name: 'All' })).toBeNull()
  })
})

describe('NonComplianceDashboard — export', () => {
  const x = (i: number) => ({ date: '2026-10-01', time: null, shift: null, kind: 'late_start', guardName: `Guard ${i}`, guardCode: null, detachmentName: 'Store One', saName: null, detail: 'View' })
  const cur = (uid: string) => ({ row_date: '2026-10-01', row_at: null, row_uid: uid })

  it('follows the cursors to the end and writes every row exactly once, with an "Exporting N…" label', async () => {
    let finish!: (v: unknown) => void
    exportNonComplianceBatch
      .mockResolvedValueOnce({ ok: true, data: { rows: [x(1), x(2), x(3)], next: cur('u3') } })
      // row 4 left the set between batches: nothing repeats, nothing else is skipped
      .mockReturnValueOnce(new Promise((r) => { finish = r }))
      .mockResolvedValueOnce({ ok: true, data: { rows: [x(6)], next: null } })
    render(<NonComplianceDashboard {...props()} />)
    fireEvent.click(screen.getAllByText('Export Excel')[0])
    await waitFor(() => expect(screen.getByText('Exporting 3…')).toBeTruthy())
    await act(async () => { finish({ ok: true, data: { rows: [x(5)], next: cur('u5') } }) })
    await waitFor(() => expect(exportRowsToXlsx).toHaveBeenCalledTimes(1))
    expect(exportNonComplianceBatch.mock.calls.map((c) => c[0].after)).toEqual([null, cur('u3'), cur('u5')])
    expect(exportNonComplianceBatch.mock.calls[0][0]).toMatchObject({ clientKind: 'mcdonalds', category: 'attendance', kind: null })
    const data = exportRowsToXlsx.mock.calls[0][3] as string[][]
    expect(data.map((r) => r[4])).toEqual(['Guard 1', 'Guard 2', 'Guard 3', 'Guard 5', 'Guard 6'])
    expect(data[0][3]).toBe('Late start')
    expect(data[0][8]).toBe('')  // 'View' is not a detail
  })

  it('any failing batch ends in the fixed retry text and NO file', async () => {
    exportNonComplianceBatch
      .mockResolvedValueOnce({ ok: true, data: { rows: [x(1)], next: cur('u1') } })
      .mockResolvedValueOnce({ error: "Couldn't load this table — reload and try again." })
    render(<NonComplianceDashboard {...props()} />)
    fireEvent.click(screen.getAllByText('Export Excel')[0])
    await waitFor(() => expect(screen.getByText(/Export failed/)).toBeTruthy())
    expect(exportRowsToXlsx).not.toHaveBeenCalled()
  })

  it('a rejected action is the same fixed text (never the exception message)', async () => {
    exportNonComplianceBatch.mockRejectedValue(new Error('secret stack detail'))
    render(<NonComplianceDashboard {...props()} />)
    fireEvent.click(screen.getAllByText('Export Excel')[0])
    await waitFor(() => expect(screen.getByText(/Export failed/)).toBeTruthy())
    expect(screen.queryByText(/secret stack detail/)).toBeNull()
    expect(exportRowsToXlsx).not.toHaveBeenCalled()
  })
})

describe('NonComplianceDashboard — search draft', () => {
  const input = () => screen.getByPlaceholderText(/Search guard/) as HTMLInputElement
  beforeEach(() => { vi.useFakeTimers() })

  it('debounces 400 ms, then navigates with replace (not push)', async () => {
    render(<NonComplianceDashboard {...props()} />)
    fireEvent.change(input(), { target: { value: 'cr' } })
    fireEvent.change(input(), { target: { value: 'cruz' } })
    await act(async () => { vi.advanceTimersByTime(399) })
    expect(replace).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime(2) })
    expect(replace).toHaveBeenCalledTimes(1)
    expect(replace.mock.calls[0][0]).toContain('q=cruz')
    expect(push).not.toHaveBeenCalled()
  })

  it('typing "abc" while the "ab" navigation resolves leaves the input at "abc" (never re-synced from the prop)', async () => {
    const p = props()
    const { rerender } = render(<NonComplianceDashboard {...p} />)
    fireEvent.change(input(), { target: { value: 'ab' } })
    await act(async () => { vi.advanceTimersByTime(400) })
    expect(replace.mock.calls[0][0]).toContain('q=ab')
    fireEvent.change(input(), { target: { value: 'abc' } })
    // the "ab" server render lands
    rerender(<NonComplianceDashboard {...p} search="ab" />)
    expect(input().value).toBe('abc')
    await act(async () => { vi.advanceTimersByTime(400) })
    expect(replace).toHaveBeenCalledTimes(2)
    expect(replace.mock.calls[1][0]).toContain('q=abc')
    rerender(<NonComplianceDashboard {...p} search="abc" />)
    expect(input().value).toBe('abc')
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(replace).toHaveBeenCalledTimes(2)   // draft equals the last navigated value: no more navigation
  })

  it('does not navigate when the draft equals what the URL already holds', async () => {
    render(<NonComplianceDashboard {...props({ search: 'cruz' })} />)
    expect(input().value).toBe('cruz')
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(replace).not.toHaveBeenCalled()
  })

  it('Clear filters shows when q is set, clears the draft and removes q', async () => {
    render(<NonComplianceDashboard {...props({ search: 'cruz' })} />)
    fireEvent.click(screen.getByText('Clear filters'))
    expect(input().value).toBe('')
    expect(push).toHaveBeenCalledTimes(1)
    expect(push.mock.calls[0][0]).not.toContain('q=')
  })

  it('Back/Forward (popstate) restores the box from the URL and does not navigate again', async () => {
    render(<NonComplianceDashboard {...props({ search: 'cruz' })} />)
    expect(input().value).toBe('cruz')
    // Back to an entry without q: the server re-renders unfiltered, the box must follow the URL
    window.history.replaceState(null, '', '/nc')
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) })
    expect(input().value).toBe('')
    // Forward to the q=cruz entry
    window.history.replaceState(null, '', '/nc?q=cruz')
    await act(async () => { window.dispatchEvent(new PopStateEvent('popstate')) })
    expect(input().value).toBe('cruz')
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(replace).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    window.history.replaceState(null, '', '/')
  })

  it('a stale server prop without a popstate never overwrites what the user typed', async () => {
    const p = props()
    const { rerender } = render(<NonComplianceDashboard {...p} />)
    fireEvent.change(input(), { target: { value: 'cruz' } })
    rerender(<NonComplianceDashboard {...p} search="cr" />)
    expect(input().value).toBe('cruz')
  })

  it('Clear filters stays hidden on the default view', () => {
    render(<NonComplianceDashboard {...props({ periodStart: '2026-09-06' })} />)
    expect(screen.queryByText('Clear filters')).toBeNull()
  })
})

describe('NonComplianceDashboard — Type select', () => {
  // One Type select per table (attendance, UIR, inspection): the first is the attendance table's.
  const typeSelect = (i = 0) => screen.getAllByRole('combobox', { name: 'Type' })[i] as HTMLSelectElement

  // Failure caught: a select that is not bound to the chip state leaves two controls showing different filters (the table follows the
  // chip, the select says "All types"), or a pick in the select that never reaches the page action.
  it('a pick in the select filters like the chip (page action, header badge, leaderboard)', async () => {
    loadNonCompliancePage.mockResolvedValue(ok(5, rows(31, 5)))
    render(<NonComplianceDashboard {...props()} />)
    expect(typeSelect().value).toBe('')
    fireEvent.change(typeSelect(), { target: { value: 'missing_end' } })
    await waitFor(() => expect(loadNonCompliancePage).toHaveBeenCalledWith(expect.objectContaining({ category: 'attendance', kind: 'missing_end', offset: 0 })))
    expect(screen.getByText((_, el) => el?.tagName === 'SPAN' && /^Filtered: No end-of-duty/i.test(el.textContent ?? ''))).toBeTruthy()
    expect(screen.getByText(/with no end-of-duty/)).toBeTruthy() // the leaderboard follows the pick too
    expect(typeSelect(1).value).toBe('') // the other tables are unaffected
  })

  it('a chip click is shown in the select; "All types" and the clear-filter x both reset it', async () => {
    loadNonCompliancePage.mockResolvedValue(ok(20, rows(31, 10)))
    render(<NonComplianceDashboard {...props()} />)
    fireEvent.click(screen.getByRole('button', { name: /Late start: 20/ }))
    await waitFor(() => expect(typeSelect().value).toBe('late_start'))
    fireEvent.change(typeSelect(), { target: { value: '' } })
    await waitFor(() => expect(typeSelect().value).toBe(''))
    expect(screen.queryByText(/Filtered:/)).toBeNull()
    fireEvent.change(typeSelect(), { target: { value: 'late_start' } })
    fireEvent.click(screen.getByLabelText('Clear filter'))
    await waitFor(() => expect(typeSelect().value).toBe(''))
  })
})

describe('NonComplianceDashboard — 7th-day rows', () => {
  const sdRow = (g: string, sevenDay?: DeviationRow['sevenDay']) =>
    ({ ...row(Number(g)), id: `seven_day:g${g}:2026-10-01`, rowUid: `streak:g${g}`, kind: 'seven_day', sevenDay }) as DeviationRow & { kind: string }
  const sevenDayProps = (rs: Array<DeviationRow & { kind: string }>) => {
    const p = props({ total: rs.length })
    p.pages.attendance = { total: rs.length, rows: rs as never }
    return p
  }

  // Failure caught: any of these states rendering the old menu (the same day decided on two screens) or hiding the link to the case.
  it('case = status chip + Open case link, queued = chip with no menu, unavailable = notice with no menu, pre-floor / inactive = the legacy menu', () => {
    render(<NonComplianceDashboard {...sevenDayProps([
      sdRow('1', { state: 'case', dutyId: 'duty-1', status: 'for_approval' }),
      sdRow('2', { state: 'queued' }),
      sdRow('3', { state: 'unavailable' }),
      sdRow('4'),
    ])} />)
    const link = screen.getByRole('link', { name: /Open case/ })
    expect(link.getAttribute('href')).toBe('/dashboard/reports/securityassistant/mcdonalds/seven-day-duty?case=duty-1')
    expect(screen.getByText('For approval')).toBeTruthy()
    expect(screen.getByText('Queued')).toBeTruthy()
    expect(screen.getByText('Status unavailable')).toBeTruthy()
    expect(screen.queryByTestId('acts-seven_day:g1:2026-10-01')).toBeNull()
    expect(screen.queryByTestId('acts-seven_day:g2:2026-10-01')).toBeNull()
    expect(screen.queryByTestId('acts-seven_day:g3:2026-10-01')).toBeNull()
    expect(screen.getByTestId('acts-seven_day:g4:2026-10-01')).toBeTruthy()
  })

  it('the case link follows the page client (planet-sports)', () => {
    render(<NonComplianceDashboard {...sevenDayProps([sdRow('1', { state: 'case', dutyId: 'duty-9', status: 'approved' })])} clientKind="planet-sports" />)
    expect(screen.getByRole('link', { name: /Open case/ }).getAttribute('href')).toBe('/dashboard/reports/securityassistant/planet-sports/seven-day-duty?case=duty-9')
  })
})
