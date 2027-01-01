import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

// The failure caught: a direction or page link built from the last rendered URL dropped a search that was still loading.
const { push, replace, url, history, addReason } = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  url: new URLSearchParams('view=promotions&page=2'),
  addReason: vi.fn(),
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
vi.mock('server-only', () => ({}))
// Stands in for PostgREST: the history is the role changes; positions and exits are empty.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      const rows = () => (table === 'employee_classification_changes' ? history.rows : [])
      const reply = (from = 0, to = Infinity) => history.dropped === table
        ? { data: null, error: null, status: 0 }
        : history.firstPageFails && table === 'employee_classification_changes'
        ? { data: null, error: { code: '57014' }, status: 500 }
        : { data: rows().slice(from, to + 1), error: null, status: 200 }
      for (const f of ['select', 'order', 'eq', 'in']) b[f] = () => b
      b.range = async (from: number, to: number) => reply(from, to)
      b.then = (resolve: (v: unknown) => unknown) => resolve(reply())
      return b
    },
  }),
}))
vi.mock('@/components/admin/queue-page/ExportCsvButton', () => ({ default: () => null }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {}, UNSAVED_EDITS_TOAST_TEXT: '' }))
vi.mock('../actions', () => ({ addPromotionReason: addReason }))

import PromotionsTab from '../PromotionsTab'

const pushed = () => Object.fromEntries(new URL(push.mock.lastCall![0] as string, 'http://localhost').searchParams)
/** Promotions without a reason, one a day, newest last. */
const changes = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: `r${String(i).padStart(3, '0')}`, employee_id: `e${i}`, from_type: 'guard', to_type: 'supervisor', direction: 'promote',
  detachment_id: null, position: null, reason: null, reason_added_by: null, reason_added_at: null,
  changed_at: '2026-01-05T00:00:00Z', changed_by: null, employees: { full_name: `Sample Person ${i}`, guard_code: null }, detachments: null,
}))

beforeEach(() => {
  __resetUrlParamsOptimistic()
  for (const k of ['dir', 'q', 'from', 'to']) url.delete(k)
  push.mockClear()
  replace.mockClear()
  addReason.mockReset()
  history.rows = []
  history.firstPageFails = false
  history.dropped = ''
})

describe('Promotions tab links', () => {
  it('a kind link and the pager keep a search that is still loading', async () => {
    history.rows = changes(120)
    render(await PromotionsTab({ page: 2 }))
    fireEvent.click(screen.getByText('Pending search'))

    fireEvent.click(screen.getByText('Demotions and role changes'))
    expect(pushed()).toEqual({ view: 'promotions', q: 'sample', dir: 'demotions_roles' })

    fireEvent.click(screen.getByText('3'))
    expect(pushed()).toEqual({ view: 'promotions', q: 'sample', dir: 'demotions_roles', page: '3' })
    expect(push.mock.lastCall![1]).toEqual({ scroll: true })
  })
})

describe('Promotions tab with a filter that matches nothing', () => {
  // Caught: Clear filters dropped the tab from the URL (the page fell back to the roster) or left a filter on.
  it('offers Clear filters, which keeps the tab', async () => {
    for (const [k, v] of Object.entries({ dir: 'demotions_roles', q: 'nobody', from: '2026-01-05', to: '2026-01-09' })) url.set(k, v)
    render(await PromotionsTab({ page: 1, kind: 'demotions_roles', q: 'nobody', from: '2026-01-05', to: '2026-01-09' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear filters' })[0])
    expect(replace.mock.lastCall![0]).toBe('/dashboard/admin/human-resources/supervisors?view=promotions')
  })
})

describe('Promotions tab page past the end of the list', () => {
  // Caught: a page number taken from a longer list showed an empty list with no pager although rows match.
  it.each([
    { matching: 5, shown: 5, lastPage: null },
    { matching: 100, shown: 50, lastPage: '2' },
  ])('page 3 of $matching rows shows the last page that exists', async ({ matching, shown, lastPage }) => {
    history.rows = changes(matching)

    render(await PromotionsTab({ page: 3 }))

    // the table alone: the phone cards repeat every row
    expect(within(screen.getByRole('table')).getAllByText(/^Sample Person/)).toHaveLength(shown)
    // Five rows are one page, so there is no pager; with 100 rows the pager marks page 2.
    if (lastPage) expect(screen.getByText(lastPage, { selector: 'a' }).getAttribute('aria-current')).toBe('page')
    else expect(screen.queryByText('1', { selector: 'a' })).toBeNull()
  })

  // Caught: changes of one instant in no fixed order, so a line shows on two pages and another on none (h17).
  it('puts every line on exactly one page, whatever order the reads answer in', async () => {
    const names = async (page: number) => {
      const view = render(await PromotionsTab({ page }))
      const found = within(screen.getByRole('table')).getAllByText(/^Sample Person/).map((e) => e.textContent)
      view.unmount()
      return found
    }
    history.rows = changes(60)
    const first = await names(1)
    history.rows = changes(60).reverse()
    expect(new Set([...first, ...await names(2)]).size).toBe(60)
  })
})

describe('Promotions tab when a read fails', () => {
  // Caught: a database error, or a request that got no reply, showed an empty history (or a dash for every name).
  it.each([
    { failure: 'error', dropped: '' },
    { failure: 'dropped', dropped: 'employee_classification_changes' },
    { failure: 'dropped', dropped: 'profiles' },
  ])('shows the load-failed alert, not an empty list ($failure $dropped)', async ({ failure, dropped }) => {
    history.rows = changes(1).map((r) => ({ ...r, changed_by: 'u1' }))
    history.firstPageFails = failure === 'error'
    history.dropped = dropped
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})

    render(await PromotionsTab({ page: 3 }))

    expect(screen.getByRole('alert').textContent).toContain('the promotions and changes')
    expect(screen.queryByText('No promotions or changes yet.')).toBeNull()
    log.mockRestore()
  })
})

describe('Add reason', () => {
  // Caught: a refused save closed the box or emptied it, and the typed reason was gone.
  it('keeps what was typed when the save is refused', async () => {
    history.rows = changes(1)
    addReason.mockResolvedValue({ error: 'Not saved. Someone else is saving. Try again in a moment.' })
    render(await PromotionsTab({ page: 1, canEdit: true }))
    const table = within(screen.getByRole('table'))

    fireEvent.click(table.getByRole('button', { name: 'Add reason' }))
    fireEvent.change(table.getByRole('textbox'), { target: { value: 'Passed the exam' } })
    fireEvent.click(table.getByRole('button', { name: 'Save' }))

    expect((await table.findByRole('alert')).textContent).toContain('Someone else is saving')
    expect((table.getByRole('textbox') as HTMLInputElement).value).toBe('Passed the exam')
    expect(addReason).toHaveBeenCalledWith('r000', 'Passed the exam')
  })
})
