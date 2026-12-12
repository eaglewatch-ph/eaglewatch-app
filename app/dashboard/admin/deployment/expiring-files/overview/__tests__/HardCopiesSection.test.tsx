import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const h = vi.hoisted(() => ({
  load: vi.fn(async (..._a: unknown[]) => ({ ok: true as const, rows: [] as unknown[], showDelivery: false })),
  out: vi.fn(async (..._a: unknown[]) => ({ ok: true as const, rows: [] as unknown[] })),
  csv: null as null | { filename: string; columns: { label: string }[]; rows: unknown[] },
  menu: null as null | { pdfLinks?: { label: string; href: string }[]; excelLinks?: { label: string; href: string }[] },
}))
// useSearchParams follows the card's own shallow URL writes (as in Next), so a test can also change the URL "from outside" (the headline tile's navigation).
const nav = vi.hoisted(() => ({ search: () => window.location.search }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(nav.search()) }))
// The per-row download menu is its own component (tested with the By detachment table); its trigger glyph would land in the name cell these tests read.
vi.mock('../../DetachmentDownloadMenu', () => ({ default: () => null }))
vi.mock('../hard-copy-actions', () => ({ loadHardCopyListAction: h.load, loadOutstandingHardCopiesAction: h.out }))
const packs = vi.hoisted(() => ({ list: [] as Array<{ href: string; label: string; kind?: string; disabled?: boolean }> }))
vi.mock('../../ChasePackButton', () => ({
  default: (p: { href: string; label: string; kind?: string; disabled?: boolean }) => {
    packs.list.push(p)
    return <button type="button" disabled={p.disabled} data-href={p.href} data-kind={p.kind ?? 'pdf'}>{p.label}</button>
  },
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: (p: { csv: NonNullable<typeof h.csv> } & NonNullable<typeof h.menu>) => { h.csv = p.csv; h.menu = p; return null } }))

import HardCopiesSection from '../HardCopiesSection'
import { toOutstandingRow, toPromiseRow } from '../hard-copy-card'

const dets = [
  { detachmentId: 'd1', detachmentName: 'Alpha', hardMissing: 5, promised: 1, overdue: 2, withSupervisor: 0 },
  { detachmentId: 'd2', detachmentName: 'Bravo', hardMissing: 9, promised: 0, overdue: 0, withSupervisor: 3 },
]
const crow = (over: Record<string, unknown> = {}) => toPromiseRow({
  employee_id: 'e1', guard_name: 'Ana Cruz', guard_code: 'G-1', detachment_id: 'd1', detachment_name: 'Alpha', doc_key: 'nbi_clearance', doc_label: 'NBI',
  lane: 'current', possession: 'with_guard', due_date: '2026-11-01', overdue_days: 8, promise_id: 'p1', promiser_role: 'supervisor', promiser_name: 'Lim',
  collected_by_name: null, collected_on: null, ...over,
} as never, over.__d as never)

beforeEach(() => {
  localStorage.clear()
  h.out.mockReset(); h.out.mockResolvedValue({ ok: true, rows: [] });
  h.load.mockReset(); h.load.mockResolvedValue({ ok: true, rows: [], showDelivery: false }); h.csv = null; h.menu = null
  window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files')
})
// The phone cards (ul/li) repeat each site's name, tick box and Download menu; the single-match reads below are scoped to the desktop table.
const table = () => within(screen.getByRole('table'))
const base = { detachments: dets, view: 'detachments' as const, lists: { overdue: null, supervisors: null }, showDelivery: false }

describe('HardCopiesSection Hard copies pack downloads', () => {
  const EF = '/dashboard/admin/deployment/expiring-files'
  it('the menu offers the PDF pack and the Excel for all sites; the checklist link stays', () => {
    render(<HardCopiesSection {...base} />)
    expect(h.menu?.pdfLinks).toEqual([{ label: 'PDF pack (all sites)', href: `${EF}/hard-copies/pdf` }])
    expect(h.menu?.excelLinks).toEqual([{ label: 'Excel (all sites)', href: `${EF}/hard-copies/xlsx` }])
    expect(screen.getByText('Hard copies to bring (all sites)').getAttribute('href')).toBe(`${EF}/bring-originals/pdf`)
  })
  it('each By-detachment row has ONE Download menu with that site\'s Hard copies PDF / Excel (?det=<id>) and its chase list; the totals row links every site', async () => {
    const user = userEvent.setup()
    render(<HardCopiesSection {...base} />)
    const rows = screen.getAllByRole('row')
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeTruthy()
    await user.click(within(rows[2]).getByRole('button', { name: 'Hard copies download, Alpha' }))
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Hard copies PDF', 'Hard copies Excel', 'Chase list PDF', 'Chase list Excel'])
    expect(screen.getByRole('menuitem', { name: 'Hard copies PDF' }).getAttribute('href')).toBe(`${EF}/hard-copies/pdf?det=d1`)
    expect(screen.getByRole('menuitem', { name: 'Hard copies Excel' }).getAttribute('href')).toBe(`${EF}/hard-copies/xlsx?det=d1`)
    expect(screen.getByRole('menuitem', { name: 'Hard copies PDF' }).getAttribute('target')).toBe('_blank')
    expect(screen.getByRole('menuitem', { name: 'Chase list PDF' }).getAttribute('href')).toBe(`${EF}/detachment/d1/pdf`)
    expect(screen.getByRole('menuitem', { name: 'Chase list Excel' }).getAttribute('href')).toBe(`${EF}/detachment/d1/xlsx`)
    await user.keyboard('{Escape}')
    await user.click(within(rows.at(-1)!).getByRole('button', { name: 'Hard copies download, all detachments' }))
    expect(screen.getByRole('menuitem', { name: 'Hard copies PDF' }).getAttribute('href')).toBe(`${EF}/hard-copies/pdf`)
    expect(screen.getByRole('menuitem', { name: 'Hard copies Excel' }).getAttribute('href')).toBe(`${EF}/hard-copies/xlsx`)
  })
})

describe('HardCopiesSection', () => {
  it('lists detachments most-missing first with drill links carrying copy= and window=current, plus a totals row', () => {
    render(<HardCopiesSection {...base} />)
    const rows = screen.getAllByRole('row').slice(1, 3)
    expect(rows.map((r) => within(r).getAllByRole('cell')[1].textContent)).toEqual(['Bravo', 'Alpha'])
    const link = within(rows[1]).getByRole('link', { name: '5' })
    expect(link.getAttribute('href')).toBe('/dashboard/admin/deployment/expiring-files?tab=overview&copyview=outstanding&copyfilter=hard_missing&copydet=d1#hard-copies')
    expect(screen.getByText('Hard copies to bring (all sites)').getAttribute('href')).toBe('/dashboard/admin/deployment/expiring-files/bring-originals/pdf')
    expect(within(screen.getAllByRole('row').at(-1)!).getAllByRole('cell')[1].textContent).toBe('14')
  })

  it('clicking a card number opens the Outstanding hard copies view in place: loads that column + detachment, writes the URL, lists the rows with an honest All records link', async () => {
    const orow = (over: Record<string, unknown> = {}) => toOutstandingRow({
      employee_id: 'e1', guard_name: 'Ana Cruz', guard_code: 'G-1', detachment_id: 'd1', detachment_name: 'Alpha', doc_key: 'training_sbr', doc_label: 'Training / SBR Cert',
      lane: 'current', lane_state: 'active', possession: 'with_guard', due_date: null, overdue_days: null, soft_state: 'none', is_expired: false, expiry_date: null, ...over,
    } as never)
    h.out.mockResolvedValue({ ok: true, rows: [orow(), { ...orow({ employee_id: 'e2', guard_name: 'Ben Lim' }), employeeType: 'supervisor' }] })
    render(<HardCopiesSection {...base} />)
    fireEvent.click(within(screen.getAllByRole('row')[2]).getByRole('link', { name: '5' }))
    await waitFor(() => expect(screen.getByTestId('outstanding-view')).toBeTruthy())
    expect(h.out).toHaveBeenCalledWith('hard_missing', 'd1')
    const params = new URLSearchParams(window.location.search)
    expect([params.get('copyview'), params.get('copyfilter'), params.get('copydet')]).toEqual(['outstanding', 'hard_missing', 'd1'])
    await waitFor(() => expect(screen.getByTestId('outstanding-count').textContent).toContain('2 documents'))
    expect(screen.getAllByText('Training / SBR Cert', { selector: 'td' })).toHaveLength(2)
    // The role tag marks the non-guard only (guards carry none).
    expect(table().getAllByTestId('staff-tag').map((t) => t.textContent)).toEqual(['Supervisor'])
    expect(screen.getByTestId('outstanding-scope').textContent).toBe('Detachment: Alpha')
    const link = screen.getByTestId('outstanding-records-link')
    expect(link.textContent).toBe('Open in All records (dated documents only)')
    expect(link.getAttribute('href')).toBe('/dashboard/admin/deployment/expiring-files?tab=records&detachment=d1&copy=hard_missing&window=current')
    expect(h.csv!.columns.map((c) => c.label)).toEqual(['Guard', 'Role', 'Guard Code', 'Detachment', 'Document', 'Soft copy', 'Due date'])
    expect(h.csv!.rows).toHaveLength(2)
    // switching the column keeps the detachment; "Show all detachments" clears it
    fireEvent.click(within(screen.getByRole('group', { name: 'Outstanding hard copies by' })).getByRole('button', { name: 'Past due date' }))
    await waitFor(() => expect(h.out).toHaveBeenLastCalledWith('promise_overdue', 'd1'))
    fireEvent.click(screen.getByRole('button', { name: 'Show all detachments' }))
    await waitFor(() => expect(h.out).toHaveBeenLastCalledWith('promise_overdue', null))
    expect(new URLSearchParams(window.location.search).get('copydet')).toBeNull()
  })

  it('a phone card\'s Past due date count (opened from Details) drills into THAT site with promise_overdue, through one link', async () => {
    render(<HardCopiesSection {...base} />)
    const card = within(screen.getAllByRole('listitem').find((li) => li.textContent?.includes('Alpha'))!)
    fireEvent.click(card.getByRole('button', { name: /Details/ }))
    const links = card.getAllByRole('link', { hidden: true }).filter((l) => l.getAttribute('href')?.includes('copyfilter=promise_overdue'))
    expect(links).toHaveLength(1) // no second, hidden twin of the count
    fireEvent.click(card.getByRole('link', { name: '2 past due date' }))
    await waitFor(() => expect(h.out).toHaveBeenCalledWith('promise_overdue', 'd1'))
    expect(new URLSearchParams(window.location.search).get('copydet')).toBe('d1')
  })

  it('a failed outstanding read says so with a retry, never "nothing outstanding"', async () => {
    h.out.mockResolvedValueOnce({ error: 'Could not load this list. Please try again.' } as never)
    render(<HardCopiesSection {...base} />)
    fireEvent.click(within(screen.getAllByRole('row')[2]).getByRole('link', { name: '5' }))
    await waitFor(() => expect(screen.getByText('Could not load this list. Please try again.')).toBeTruthy())
    expect(screen.queryByText('Nothing is outstanding for this selection.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getByText('Nothing is outstanding for this selection.')).toBeTruthy())
  })

  it('sorting a column writes ?copysort shallow and reorders; the default sort leaves the URL clean', () => {
    render(<HardCopiesSection {...base} />)
    fireEvent.click(screen.getByRole('button', { name: 'Detachment' }))
    expect(new URLSearchParams(window.location.search).get('copysort')).toBe('detachment:asc')
    expect(screen.getAllByRole('row')[1].textContent).toContain('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Hard copy missing' }))
    expect(new URLSearchParams(window.location.search).get('copysort')).toBeNull()
  })

  it('the CSV matches the screen order and columns', () => {
    render(<HardCopiesSection {...base} />)
    expect(h.csv!.columns.map((c) => c.label)).toEqual(['Detachment', 'Hard copy missing', 'Due date set', 'Past due date', 'With supervisor'])
    expect((h.csv!.rows as Array<{ detachmentName: string }>).map((r) => r.detachmentName)).toEqual(['Bravo', 'Alpha'])
  })

  it('a failed counts read says so instead of showing zero', () => {
    render(<HardCopiesSection {...base} detachments={null} />)
    expect(screen.getByTestId('hard-copies-unavailable')).toBeTruthy()
    expect(screen.queryByText('No hard copies are outstanding.')).toBeNull()
  })

  it('switching to Past due date loads the list on demand into ONE flat table and writes ?copyview; sorting by Set by writes ?copypsort and drops the old ?copygroup', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [crow(), crow({ employee_id: 'e2', guard_name: 'Ben Lim', detachment_id: 'd2', detachment_name: 'Bravo' })], showDelivery: false })
    render(<HardCopiesSection {...base} />)
    fireEvent.click(within(screen.getByRole('group', { name: 'Hard copies view' })).getByRole('button', { name: 'Past due date' }))
    await waitFor(() => expect(within(screen.getByTestId('overdue-table')).getAllByRole('row')).toHaveLength(3))
    expect(h.load).toHaveBeenCalledWith('overdue')
    expect(new URLSearchParams(window.location.search).get('copyview')).toBe('overdue')
    expect(screen.queryByTestId('delivery-cell')).toBeNull() // no delivery column unless the server said the viewer may see it
    window.history.replaceState(null, '', `${window.location.pathname}?copyview=overdue&copygroup=guard`)
    fireEvent.click(within(screen.getByTestId('overdue-table')).getByRole('button', { name: 'Set by' }))
    expect(new URLSearchParams(window.location.search).get('copypsort')).toBe('promiser:asc')
    expect(new URLSearchParams(window.location.search).get('copygroup')).toBeNull()
    expect(table().getAllByText('Lim (supervisor)')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'By detachment' }))
    expect(new URLSearchParams(window.location.search).get('copyview')).toBeNull()
  })

  it('shows the reminder delivery column only when the server allowed it', () => {
    const rows = [crow({ __d: { state: 'failed', sentAt: null } })]
    const { unmount } = render(<HardCopiesSection {...base} view="overdue" lists={{ overdue: rows, supervisors: null }} showDelivery />)
    expect(screen.getByTestId('delivery-cell').textContent).toBe('Email failed')
    unmount()
    render(<HardCopiesSection {...base} view="overdue" lists={{ overdue: rows, supervisors: null }} showDelivery={false} />)
    expect(screen.queryByTestId('delivery-cell')).toBeNull()
  })

  it('the Delivery column sorts like the others; without delivery access a shared ?copypsort=delivery link falls back to the default order', () => {
    const rows = [
      crow({ employee_id: 'e1', guard_name: 'Zed', detachment_name: 'Alpha', __d: { state: 'sent', sentAt: '2026-11-06T01:00:00Z' } }),
      crow({ employee_id: 'e2', guard_name: 'Amy', detachment_name: 'Bravo', __d: { state: 'failed', sentAt: null } }),
    ]
    const guards = () => within(screen.getByTestId('overdue-table')).getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[0].textContent!.replace('G-1', ''))
    const { unmount } = render(<HardCopiesSection {...base} view="overdue" lists={{ overdue: rows, supervisors: null }} showDelivery />)
    fireEvent.click(within(screen.getByTestId('overdue-table')).getByRole('button', { name: 'Delivery' }))
    expect(new URLSearchParams(window.location.search).get('copypsort')).toBe('delivery:asc')
    expect(guards()).toEqual(['Amy', 'Zed']) // "Email failed" before "Reminder sent …"
    fireEvent.click(within(screen.getByTestId('overdue-table')).getByRole('button', { name: 'Delivery' }))
    expect(guards()).toEqual(['Zed', 'Amy'])
    unmount()
    // Delivery hidden: the server sends rows WITHOUT delivery to this viewer, so ordering by that column would tie on every row and fall back to guard A-Z (Amy first); the default detachment A-Z puts Zed (Alpha) first.
    const hiddenRows = [
      crow({ employee_id: 'e1', guard_name: 'Zed', detachment_name: 'Alpha' }),
      crow({ employee_id: 'e2', guard_name: 'Amy', detachment_name: 'Bravo' }),
    ]
    render(<HardCopiesSection {...base} view="overdue" lists={{ overdue: hiddenRows, supervisors: null }} pastDueSort={{ key: 'delivery', dir: 'desc' }} />)
    expect(guards()).toEqual(['Zed', 'Amy'])
  })

  it('the Past due CSV keeps the screen order of the clicked sort and fills the group column per row', () => {
    const rows = [
      crow({ employee_id: 'e1', guard_name: 'Amy', detachment_name: 'Alpha', overdue_days: 3 }),
      crow({ employee_id: 'e2', guard_name: 'Ben', detachment_name: 'Bravo', overdue_days: 20 }),
      crow({ employee_id: 'e3', guard_name: 'Cat', detachment_name: 'Alpha', overdue_days: 9 }),
    ]
    render(<HardCopiesSection {...base} view="overdue" lists={{ overdue: rows, supervisors: null }} pastDueSort={{ key: 'overdue', dir: 'desc' }} />)
    expect((h.csv!.rows as Array<{ guard: string; group: string }>).map((r) => [r.guard, r.group])).toEqual([['Ben', 'Bravo'], ['Cat', 'Alpha'], ['Amy', 'Alpha']])
  })

  it('With supervisors lists who holds the original since when; an action error offers a retry, not an empty list', async () => {
    h.load.mockResolvedValueOnce({ error: 'Could not load this list. Please try again.' } as never)
    render(<HardCopiesSection {...base} />)
    fireEvent.click(screen.getByRole('button', { name: 'With supervisors' }))
    expect(await screen.findByText('Could not load this list. Please try again.')).toBeTruthy()
    expect(screen.queryByText(/No supervisor is holding/)).toBeNull()
    h.load.mockResolvedValueOnce({ ok: true, rows: [crow({ possession: 'with_supervisor', collected_by_name: 'Lim', collected_on: '2026-11-05', overdue_days: null })], showDelivery: false })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(table().getByText('Lim')).toBeTruthy())
    expect(table().getByText('Nov 5, 2026')).toBeTruthy()
  })
})

describe('HardCopiesSection failed reads offer Retry on the failed list itself', () => {
  // Fails today: a failed counts read is an amber note that only says "Reload", so the user has no button to press.
  it('a failed counts read (detachments null) shows a Retry button, never an empty list', () => {
    render(<HardCopiesSection {...base} detachments={null} />)
    expect(within(screen.getByTestId('hard-copies-unavailable')).getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText('No hard copies are outstanding.')).toBeNull()
  })

  // Fails today: a list whose first-paint read failed (null, not loading) says "Reload to try again" with no button, so only a page reload recovers it.
  it('a Past due list whose first-paint read failed re-reads just that list on Retry and then shows its rows', async () => {
    h.load.mockResolvedValueOnce({ ok: true, rows: [crow({ guard_name: 'Ana Cruz' })], showDelivery: false })
    render(<HardCopiesSection {...base} view="overdue" lists={{ overdue: null, supervisors: null }} />)
    expect(h.load).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(h.load).toHaveBeenCalledWith('overdue'))
    expect((await screen.findAllByText('Ana Cruz')).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  // Fails today: an Outstanding list narrowed to one site that has nothing is a plain sentence with no way back to all sites.
  it('Outstanding narrowed to one detachment with no rows offers Clear filters, which switches to all detachments', async () => {
    render(<HardCopiesSection {...base} />)
    fireEvent.click(within(screen.getAllByRole('row')[2]).getByRole('link', { name: '5' }))
    await waitFor(() => expect(screen.getByText('Nothing is outstanding for this selection.')).toBeTruthy())
    expect(screen.getByTestId('outstanding-scope').textContent).toBe('Detachment: Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(h.out).toHaveBeenLastCalledWith('hard_missing', null))
    expect(screen.getByTestId('outstanding-scope').textContent).toBe('All detachments')
  })
})

describe('HardCopiesSection follows ?copyview changed from outside (the headline tile\'s same-page navigation; R1-B1)', () => {
  const EF = '/dashboard/admin/deployment/expiring-files'
  const pressed = (name: string) => within(screen.getByRole('group', { name: 'Hard copies view' })).getByRole('button', { name }).getAttribute('aria-pressed')

  it('switches the mounted card to Past due date and loads its list when it is not loaded', async () => {
    h.load.mockResolvedValue({ ok: true, rows: [crow()], showDelivery: false })
    const view = render(<HardCopiesSection {...base} />)
    expect(pressed('By detachment')).toBe('true')
    expect(h.load).not.toHaveBeenCalled() // the first paint is the server's: mounting alone loads nothing
    window.history.replaceState(null, '', `${EF}?tab=overview&detachment=abc&copyview=overdue#hard-copies`)
    view.rerender(<HardCopiesSection {...base} />)
    await waitFor(() => expect(within(screen.getByTestId('overdue-table')).getAllByRole('row')).toHaveLength(2))
    expect(pressed('Past due date')).toBe('true')
    expect(h.load).toHaveBeenCalledWith('overdue')
    expect(new URLSearchParams(window.location.search).get('detachment')).toBe('abc') // the card's own URL write keeps the other params
  })

  it('also when the page loaded on Past due date and the card was switched to another view in place first (the prop never changes)', async () => {
    const rows = [crow()]
    window.history.replaceState(null, '', `${EF}?tab=overview&copyview=overdue`)
    const view = render(<HardCopiesSection {...base} view="overdue" lists={{ overdue: rows, supervisors: null }} />)
    fireEvent.click(screen.getByRole('button', { name: 'By detachment' }))
    view.rerender(<HardCopiesSection {...base} view="overdue" lists={{ overdue: rows, supervisors: null }} />)
    expect(pressed('By detachment')).toBe('true')
    // the tile click: a navigation that sets copyview=overdue again
    window.history.replaceState(null, '', `${EF}?tab=overview&sel=s1&copyview=overdue#hard-copies`)
    view.rerender(<HardCopiesSection {...base} view="overdue" lists={{ overdue: rows, supervisors: null }} />)
    await waitFor(() => expect(pressed('Past due date')).toBe('true'))
    expect(within(screen.getByTestId('overdue-table')).getAllByRole('row')).toHaveLength(2)
    expect(h.load).not.toHaveBeenCalled() // already loaded: no second read
  })

  it('does nothing when the card itself caused the URL change', () => {
    const view = render(<HardCopiesSection {...base} />)
    fireEvent.click(screen.getByRole('button', { name: 'With supervisors' }))
    h.load.mockClear()
    view.rerender(<HardCopiesSection {...base} />)
    expect(pressed('With supervisors')).toBe('true')
    expect(h.load).not.toHaveBeenCalled()
  })
})

describe('HardCopiesSection paging', () => {
  const many = Array.from({ length: 23 }, (_, i) => ({ detachmentId: `d${i}`, detachmentName: `Site ${String(i).padStart(2, '0')}`, hardMissing: 100 - i, promised: 1, overdue: 1, withSupervisor: 0 }))
  const names = () => screen.getAllByRole('row').slice(1, -1).map((r) => within(r).getAllByRole('cell')[1].textContent)
  const q = () => new URLSearchParams(window.location.search)

  it('By detachment shows 15 per page, totals stay over ALL rows, and the exports keep every row', () => {
    render(<HardCopiesSection {...base} detachments={many} />)
    expect(names()).toHaveLength(15)
    expect(names()[0]).toBe('Site 00')
    expect(screen.getByText('Per page').closest('div')!.parentElement!.textContent).toContain('of 23')
    // totals row = all 23 rows, not the 15 on the page
    const total = within(screen.getAllByRole('row').at(-1)!).getAllByRole('cell')[1].textContent
    expect(total).toBe(String(many.reduce((n, d) => n + d.hardMissing, 0)))
    expect(h.csv!.rows).toHaveLength(23)
  })

  it('Next writes ?copypage shallow, Prev back to page 1 removes it, a per-page change resets to page 1 and writes ?copyper', () => {
    render(<HardCopiesSection {...base} detachments={many} />)
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(q().get('copypage')).toBe('2')
    expect(names()[0]).toBe('Site 15')
    expect(names()).toHaveLength(8)
    fireEvent.click(screen.getByRole('button', { name: /Prev/ }))
    expect(q().get('copypage')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    fireEvent.change(screen.getByRole('combobox', { name: /per page/i }), { target: { value: '25' } })
    expect(q().get('copyper')).toBe('25')
    expect(q().get('copypage')).toBeNull()
    expect(names()).toHaveLength(23)
  })

  it('sorting resets to page 1; the first paint restores page and size from the server-parsed URL; a page past the end clamps', () => {
    const { unmount } = render(<HardCopiesSection {...base} detachments={many} page={2} perPage={10} />)
    expect(names()[0]).toBe('Site 10')
    fireEvent.click(screen.getByRole('button', { name: 'Detachment' }))
    expect(q().get('copypage')).toBeNull()
    expect(names()[0]).toBe('Site 00')
    unmount()
    render(<HardCopiesSection {...base} detachments={many} page={99} perPage={10} />)
    expect(names()).toEqual(['Site 20', 'Site 21', 'Site 22'])
  })

  it('the Outstanding drill list is paged, resets on a filter change, and its CSV keeps all rows', async () => {
    const orow = (i: number) => toOutstandingRow({
      employee_id: `e${i}`, guard_name: `Guard ${String(i).padStart(2, '0')}`, guard_code: `G-${i}`, detachment_id: 'd1', detachment_name: 'Alpha', doc_key: 'nbi_clearance', doc_label: 'NBI',
      lane: 'current', lane_state: 'active', possession: 'with_guard', due_date: null, overdue_days: null, soft_state: 'none', is_expired: false, expiry_date: null,
    } as never)
    h.out.mockResolvedValue({ ok: true, rows: Array.from({ length: 12 }, (_, i) => orow(i)) })
    render(<HardCopiesSection {...base} perPage={10} />)
    fireEvent.click(within(screen.getAllByRole('row')[2]).getByRole('link', { name: '5' }))
    await waitFor(() => expect(screen.getByTestId('outstanding-count').textContent).toContain('12 documents'))
    expect(screen.getAllByText('NBI', { selector: 'td' })).toHaveLength(10)
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(screen.getAllByText('NBI', { selector: 'td' })).toHaveLength(2)
    expect(q().get('copypage')).toBe('2')
    expect(h.csv!.rows).toHaveLength(12)
    fireEvent.click(within(screen.getByRole('group', { name: 'Outstanding hard copies by' })).getByRole('button', { name: 'Due date set' }))
    expect(q().get('copypage')).toBeNull()
  })

  it('restoring the remembered page size keeps the page the link opened on', () => {
    localStorage.setItem('ef.hardcopies.perPage', '10')
    render(<HardCopiesSection {...base} detachments={many} page={2} />)
    expect(names()[0]).toBe('Site 10')
    expect(q().get('copypage')).toBe('2')
    expect(q().get('copyper')).toBe('10')
  })

  it('Past due date is one flat table paged by ROW, sorted by the clicked column over the whole list, and the CSV keeps every row', () => {
    const rows = Array.from({ length: 18 }, (_, i) => crow({ employee_id: `g${i}`, guard_name: `Guard ${String(i).padStart(2, '0')}`, detachment_id: 'dA', detachment_name: 'Alpha' }))
    render(<HardCopiesSection {...base} view="overdue" lists={{ overdue: rows, supervisors: null }} />)
    const guards = () => within(screen.getByTestId('overdue-table')).getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[0].textContent)
    expect(guards()).toHaveLength(15)
    expect(h.csv!.rows).toHaveLength(18)
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(guards()).toHaveLength(3)
    fireEvent.click(within(screen.getByTestId('overdue-table')).getByRole('button', { name: 'Guard' }))   // sorting restarts at page 1
    expect(q().get('copypage')).toBeNull()
    expect(guards()[0]).toContain('Guard 00')
    fireEvent.click(within(screen.getByTestId('overdue-table')).getByRole('button', { name: 'Guard' }))   // Z-A
    expect(guards()[0]).toContain('Guard 17')
  })

  it('the phone Sort select on Past due date orders the rows and writes ?copypsort exactly like the matching header', () => {
    const rows = [
      crow({ employee_id: 'e1', guard_name: 'Zed', detachment_name: 'Alpha' }),
      crow({ employee_id: 'e2', guard_name: 'Amy', detachment_name: 'Bravo' }),
    ]
    render(<HardCopiesSection {...base} view="overdue" lists={{ overdue: rows, supervisors: null }} />)
    const guards = () => within(screen.getByTestId('overdue-table')).getAllByRole('row').slice(1).map((r) => within(r).getAllByRole('cell')[0].textContent!.replace('G-1', ''))
    // The phone cards follow the same order as the table rows.
    // A ListCard has no role: its name line is the one `text-base font-semibold` block in a card (the sort buttons are not).
    const cards = () => [...screen.getByTestId('overdue-table').querySelectorAll('.text-base.font-semibold')].map((n) => n.textContent)
    expect(guards()).toEqual(['Zed', 'Amy']) // default: by detachment A-Z
    expect(cards()).toEqual(['Zed', 'Amy'])
    fireEvent.change(within(screen.getByTestId('overdue-table')).getByRole('combobox', { name: 'Sort rows' }), { target: { value: 'guard:asc' } })
    expect(guards()).toEqual(['Amy', 'Zed'])
    expect(cards()).toEqual(['Amy', 'Zed'])
    expect(q().get('copypsort')).toBe('guard:asc')
    expect(within(screen.getByTestId('overdue-table')).getByRole('columnheader', { name: /Guard/ }).getAttribute('aria-sort')).toBe('ascending')
    fireEvent.change(within(screen.getByTestId('overdue-table')).getByRole('combobox', { name: 'Sort rows' }), { target: { value: '' } })
    expect(guards()).toEqual(['Zed', 'Amy'])
    expect(cards()).toEqual(['Zed', 'Amy'])
    expect(q().get('copypsort')).toBeNull()
  })

  it('a renewal still pending carries a "Pending renewal" chip on its Past due row', () => {
    render(<HardCopiesSection {...base} view="overdue" lists={{ overdue: [crow({ lane: 'pending' })], supervisors: null }} />)
    expect(table().getByText('Pending renewal')).toBeTruthy()
  })

  it('a stale ?copypage= past the last Past due page (the list shrank) shows the last page, not an empty table', () => {
    const rows = Array.from({ length: 18 }, (_, i) => crow({ employee_id: `g${i}`, guard_name: `Guard ${String(i).padStart(2, '0')}` }))
    render(<HardCopiesSection {...base} view="overdue" lists={{ overdue: rows, supervisors: null }} page={9} />)
    expect(within(screen.getByTestId('overdue-table')).getAllByRole('row')).toHaveLength(4)
  })

  it('With supervisors is paged too', () => {
    const rows = Array.from({ length: 11 }, (_, i) => crow({ employee_id: `s${i}`, guard_name: `S${String(i).padStart(2, '0')}`, possession: 'with_supervisor', collected_by_name: 'Lim', collected_on: '2026-11-05', due_date: null }))
    render(<HardCopiesSection {...base} view="supervisors" lists={{ overdue: null, supervisors: rows }} perPage={10} />)
    expect(screen.getAllByRole('row')).toHaveLength(1 + 10)
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(screen.getAllByRole('row')).toHaveLength(1 + 1)
  })
})

describe('HardCopiesSection multi-site ticks', () => {
  const EF = '/dashboard/admin/deployment/expiring-files'
  const many = Array.from({ length: 23 }, (_, i) => ({ detachmentId: `d${i}`, detachmentName: `Site ${String(i).padStart(2, '0')}`, hardMissing: 100 - i, promised: 1, overdue: 1, withSupervisor: 0 }))
  const bar = () => screen.queryByRole('region', { name: 'Selected detachments' })
  const lastPack = (label: string) => packs.list.filter((p) => p.label === label).at(-1)!
  beforeEach(() => { packs.list.length = 0 })

  it('shows no bar until a row is ticked; two ticks give "2 selected" and the Hard copies PDF / Excel for just those sites, in table order', () => {
    render(<HardCopiesSection {...base} />)
    expect(bar()).toBeNull()
    // Table order is most-missing first: Bravo (d2), then Alpha (d1). Tick order must not matter.
    fireEvent.click(table().getByRole('checkbox', { name: 'Select Alpha' }))
    fireEvent.click(table().getByRole('checkbox', { name: 'Select Bravo' }))
    const region = within(bar()!)
    expect(region.getByText('2 selected')).toBeTruthy()
    expect(lastPack('PDF — page per store').href).toBe(`${EF}/hard-copies/pdf?det=d2,d1`)
    expect(lastPack('Excel').href).toBe(`${EF}/hard-copies/xlsx?det=d2,d1`)
    expect(region.getByRole('button', { name: 'PDF — page per store' }).getAttribute('data-kind')).toBe('pdf')
  })

  it('the header box ticks and unticks the page, with an indeterminate state for a partial page', () => {
    render(<HardCopiesSection {...base} detachments={many} perPage={10} />)
    const all = table().getByRole('checkbox', { name: 'Select all 10 detachments on this page' }) as HTMLInputElement
    fireEvent.click(table().getByRole('checkbox', { name: 'Select Site 00' }))
    expect(all.indeterminate).toBe(true)
    expect(all.checked).toBe(false)
    fireEvent.click(all)
    expect(all.checked).toBe(true)
    expect(all.indeterminate).toBe(false)
    expect(within(bar()!).getByText('10 selected')).toBeTruthy()
    fireEvent.click(all)
    expect(bar()).toBeNull()
  })

  it('ticks survive paging and sorting, and the bar counts the ones on other pages', () => {
    render(<HardCopiesSection {...base} detachments={many} perPage={10} />)
    fireEvent.click(table().getByRole('checkbox', { name: 'Select all 10 detachments on this page' }))
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(within(bar()!).getByText('10 selected (10 on other pages)')).toBeTruthy()
    fireEvent.click(table().getByRole('checkbox', { name: 'Select Site 10' }))
    expect(within(bar()!).getByText('11 selected (10 on other pages)')).toBeTruthy()
    // Sorting by name descending reshuffles the pages but keeps every tick.
    fireEvent.click(screen.getByRole('button', { name: 'Detachment' }))
    fireEvent.click(screen.getByRole('button', { name: 'Detachment' }))
    expect(within(bar()!).getByText(/^11 selected/)).toBeTruthy()
    // The links carry all 11 ticks, in table order (not just the page's).
    const det = new URL(lastPack('PDF — page per store').href, 'http://x').searchParams.get('det')!.split(',')
    expect(det).toHaveLength(11)
  })

  it('Clear unticks everything', () => {
    render(<HardCopiesSection {...base} />)
    fireEvent.click(table().getByRole('checkbox', { name: 'Select Alpha' }))
    fireEvent.click(within(bar()!).getByRole('button', { name: 'Clear' }))
    expect(bar()).toBeNull()
    expect((table().getByRole('checkbox', { name: 'Select Alpha' }) as HTMLInputElement).checked).toBe(false)
  })

  it('keeps ticks while another view is open and the bar is only in By detachment', async () => {
    render(<HardCopiesSection {...base} />)
    fireEvent.click(table().getByRole('checkbox', { name: 'Select Alpha' }))
    const views = within(screen.getByRole('group', { name: 'Hard copies view' }))
    fireEvent.click(views.getByRole('button', { name: 'Past due date' }))
    expect(bar()).toBeNull()
    fireEvent.click(views.getByRole('button', { name: 'By detachment' }))
    expect(within(bar()!).getByText('1 selected')).toBeTruthy()
  })

  it('the per-row and all-sites downloads are unchanged', async () => {
    const user = userEvent.setup()
    render(<HardCopiesSection {...base} />)
    await user.click(table().getByRole('button', { name: 'Hard copies download, Alpha' }))
    expect(screen.getByRole('menuitem', { name: 'Hard copies PDF' }).getAttribute('href')).toBe(`${EF}/hard-copies/pdf?det=d1`)
    await user.keyboard('{Escape}')
    await user.click(table().getByRole('button', { name: 'Hard copies download, all detachments' }))
    expect(screen.getByRole('menuitem', { name: 'Hard copies PDF' }).getAttribute('href')).toBe(`${EF}/hard-copies/pdf`)
  })
})
