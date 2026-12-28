import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

// The failure caught: a direction or page link built from the last rendered URL dropped a search that was still loading.
const { push, replace, url, loader, history } = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  url: new URLSearchParams('view=promotions&page=2'),
  loader: vi.fn(),
  // `dropped` names a table whose read gets no reply: status 0 with neither data nor error.
  history: { rows: [] as Array<Record<string, unknown>>, firstPageFails: false, dropped: '' },
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace }),
  usePathname: () => '/dashboard/admin/human-resources/supervisors',
  useSearchParams: () => url,
  unstable_rethrow: () => {},
}))
// Stands in for the real Link: onNavigate runs on click, and unless it calls preventDefault the link's own href is followed.
vi.mock('next/link', () => ({
  default: ({ href, onNavigate, children, ...rest }: React.ComponentProps<'a'> & { href: string; onNavigate?: (e: { preventDefault: () => void }) => void }) => (
    <a
      {...rest}
      href={href}
      onClick={(e) => {
        e.preventDefault()
        const preventDefault = vi.fn()
        onNavigate?.({ preventDefault })
        if (!preventDefault.mock.calls.length) push(href)
      }}
    >
      {children}
    </a>
  ),
}))
// Stands in for the search box: the same URL writer, and the navigation it starts never lands.
vi.mock('../PromotionsFilterBar', async () => {
  const { useUrlParams } = await import('@/lib/use-url-params')
  return {
    default: function PendingSearch() {
      const { writeParams } = useUrlParams()
      return <button type="button" onClick={() => writeParams((sp) => { sp.set('q', 'sample'); sp.delete('page') }, { push: true })}>Pending search</button>
    },
  }
})
vi.mock('@/lib/employees/reclassification-history', () => ({ loadReclassificationHistory: loader }))
vi.mock('server-only', () => ({}))
// Stands in for PostgREST with an exact count: a range starting past the total is an error (PGRST103) with no rows and no count.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      const reply = () => history.dropped === table
        ? { data: null, count: null, error: null, status: 0 }
        : { data: [], error: null, status: 200 }
      for (const f of ['select', 'order', 'ilike', 'or', 'eq']) b[f] = () => b
      for (const f of ['limit', 'in']) b[f] = async () => reply()
      b.range = async (from: number, to: number) =>
        history.dropped === table
          ? reply()
          : from === 0 && history.firstPageFails
          ? { data: null, count: null, error: { code: '57014' } }
          : from > history.rows.length
          ? { data: null, count: null, error: { code: 'PGRST103' } }
          : { data: history.rows.slice(from, to + 1), count: history.rows.length, error: null }
      return b
    },
  }),
}))
vi.mock('@/lib/export-auth', () => ({ requireAdminExportAccess: async () => null }))
vi.mock('@/components/datetime/PhtDateTime', () => ({ PhtDateTime: () => null }))
vi.mock('@/components/admin/queue-page/ExportCsvButton', () => ({ default: () => null }))

import { NextRequest } from 'next/server'
import { GET as exportPromotions } from '../export-promotions/route'
import PromotionsTab from '../PromotionsTab'

const pushed = () => Object.fromEntries(new URL(push.mock.lastCall![0] as string, 'http://localhost').searchParams)

beforeEach(() => {
  __resetUrlParamsOptimistic()
  for (const k of ['dir', 'q', 'from', 'to']) url.delete(k)
  push.mockClear()
  replace.mockClear()
  history.rows = []
  history.firstPageFails = false
  history.dropped = ''
  loader.mockReset().mockResolvedValue({ rows: [], total: 120, pageSize: 50, page: 2 })
})

describe('Promotions tab links', () => {
  it('a direction link and the pager keep a search that is still loading', async () => {
    render(await PromotionsTab({ page: 2 }))
    fireEvent.click(screen.getByText('Pending search'))

    fireEvent.click(screen.getByText('Demotions'))
    expect(pushed()).toEqual({ view: 'promotions', q: 'sample', dir: 'demote' })

    fireEvent.click(screen.getByText('3'))
    expect(pushed()).toEqual({ view: 'promotions', q: 'sample', dir: 'demote', page: '3' })
    expect(push.mock.lastCall![1]).toEqual({ scroll: true })
  })
})

describe('Promotions tab with a filter that matches nothing', () => {
  // Caught: Clear filters dropped the tab from the URL (the page fell back to the roster) or left a filter on.
  it('offers Clear filters, which keeps the tab', async () => {
    loader.mockResolvedValue({ rows: [], total: 0, pageSize: 50, page: 1 })
    for (const [k, v] of Object.entries({ dir: 'demote', q: 'nobody', from: '2026-01-05', to: '2026-01-09' })) url.set(k, v)
    render(await PromotionsTab({ page: 1, direction: 'demote', q: 'nobody', from: '2026-01-05', to: '2026-01-09' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0])
    expect(replace.mock.lastCall![0]).toBe('/dashboard/admin/human-resources/supervisors?view=promotions')
  })
})

describe('Promotions tab page past the end of the list', () => {
  // Caught: a page number taken from a longer list showed "No reclassifications yet." with no pager although rows match.
  // 100 rows is the edge where the database answers with an empty page instead of an error.
  it.each([
    { matching: 5, shown: 5, lastPage: null },
    { matching: 100, shown: 50, lastPage: '2' },
  ])('page 3 of $matching rows shows the last page that exists', async ({ matching, shown, lastPage }) => {
    const actual = await vi.importActual<typeof import('@/lib/employees/reclassification-history')>('@/lib/employees/reclassification-history')
    loader.mockImplementation(actual.loadReclassificationHistory)
    history.rows = Array.from({ length: matching }, (_, i) => ({
      id: `r${i}`, employee_id: `e${i}`, guard_code: null, from_type: 'guard', to_type: 'supervisor', direction: 'promote',
      reason: null, changed_at: '2026-01-05T00:00:00Z', changed_by: null, employees: { full_name: `Sample Person ${i}` }, detachments: null,
    }))

    render(await PromotionsTab({ page: 3 }))

    // the table alone: the phone cards repeat every row
    expect(within(screen.getByRole('table')).getAllByText(/^Sample Person/)).toHaveLength(shown)
    // Five rows are one page, so there is no pager; with 100 rows the pager marks page 2.
    if (lastPage) expect(screen.getByText(lastPage, { selector: 'a' }).getAttribute('aria-current')).toBe('page')
    else expect(screen.queryByText('1', { selector: 'a' })).toBeNull()
  })
})

describe('Promotions tab when a read fails', () => {
  // Caught: page 3 of a shorter list, then a database error on the page-1 read, showed "No reclassifications yet." although rows match.
  it('shows the load-failed alert, not an empty list', async () => {
    const actual = await vi.importActual<typeof import('@/lib/employees/reclassification-history')>('@/lib/employees/reclassification-history')
    loader.mockImplementation(actual.loadReclassificationHistory)
    history.firstPageFails = true
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    render(await PromotionsTab({ page: 3 }))

    expect(screen.getByRole('alert').textContent).toContain('the promotions history')
    expect(screen.queryByText('No promotions, demotions or role changes yet.')).toBeNull()
    log.mockRestore()
  })
})

describe('Promotions history when a read gets no reply', () => {
  // Caught: a dropped request read as an empty result: "0 changes", a false "no match", or a dash for every Changed by.
  it.each([
    { table: 'employee_classification_changes', q: undefined },
    { table: 'employees', q: 'sample' },
    { table: 'detachments', q: 'sample' },
    { table: 'profiles', q: undefined },
  ])('a dropped $table read fails the load', async ({ table, q }) => {
    const actual = await vi.importActual<typeof import('@/lib/employees/reclassification-history')>('@/lib/employees/reclassification-history')
    history.rows = [{ id: 'r1', employee_id: 'e1', changed_by: 'u1', changed_at: '2026-01-05T00:00:00Z' }]
    history.dropped = table

    await expect(actual.loadReclassificationHistory({ q })).rejects.toThrow('Could not read the promotions history')
  })

  // Caught: the CSV of a search whose lookup was dropped downloaded as "no match".
  it.each(['employees', 'detachments'])('a dropped %s search lookup fails the export', async (table) => {
    history.dropped = table

    const res = await exportPromotions(new NextRequest('http://localhost/export-promotions?q=sample'))

    expect(res.status).toBe(500)
  })
})
