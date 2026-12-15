import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import RankedSection from './RankedSection'
import type { RankedDetachmentRow } from './queries'
import type { SaGroupMap } from '@/lib/doc201/sa-grouping'

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

vi.mock('../ChasePackButton', () => ({
  default: (p: { href: string; label: string }) => <button type="button" data-href={p.href}>{p.label}</button>,
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))

const nav = vi.hoisted(() => ({ search: '' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/expiring-files',
  useSearchParams: () => new URLSearchParams(nav.search),
}))

/** N detachments, "Site 01" first: expired docs fall by one a row (so the default order is the name order). Even sites hold LESC only. */
function sites(n: number): RankedDetachmentRow[] {
  return Array.from({ length: n }, (_, i) => ({
    detachmentId: ID(i + 1), detachmentName: `Site ${String(i + 1).padStart(2, '0')}`, expiredDocs: 1000 - i, guardsAffected: 1, worstDaysOverdue: 1,
    perType: i % 2 === 1 ? { lesc: 1000 - i } : { drug_test: 1000 - i },
  }))
}

function renderIt(n = 27, onSelect = vi.fn()) {
  render(<RankedSection rows={sites(n)} selectedId={null} onSelect={onSelect} typeIdByKey={{}} />)
  return onSelect
}
const table = () => screen.getByRole('table')
const names = () => within(table()).getAllByRole('row').flatMap((r) => {
  const t = within(r).queryAllByRole('cell')[2]?.textContent?.trim()
  return t?.startsWith('Site ') ? [t] : []
})
const ranks = () => within(table()).getAllByRole('row').flatMap((r) => {
  const cells = within(r).queryAllByRole('cell')
  return cells[2]?.textContent?.trim().startsWith('Site ') ? [cells[1].textContent!.trim()] : []
})
const rowBox = (name: string) => within(table()).getByRole('checkbox', { name: `Select ${name}` })
const headerBox = () => within(table()).getByRole('checkbox', { name: /Select all \d+ detachments on this page/ })
// The footer's "Showing X–Y of Z" box (the narrowed-view notes also start with "Showing").
const pagerBox = () => screen.getAllByText((_, el) => el?.tagName === 'DIV' && /^Showing \d/.test(el.textContent ?? '') && !!el.querySelector('span.font-medium'))[0]
const pager = () => pagerBox().textContent
const goTo = (p: number) => fireEvent.click(screen.getByRole('button', { name: `Page ${p}` }))
const barText = () => screen.queryByRole('region', { name: 'Selected detachments' })?.textContent ?? ''

beforeEach(() => { localStorage.clear(); nav.search = ''; window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files') })

describe('Expired — by detachment paging', () => {
  it('shows 15 rows a page by default with the Renewed card pager text and the page buttons', () => {
    renderIt()
    expect(names()).toHaveLength(15)
    expect(names()[0]).toBe('Site 01')
    expect(pager()).toMatch(/^Showing 1–15 of 27/)
    expect(screen.getByRole('combobox', { name: /per page/i })).toHaveValue('15')
    expect([...screen.getByRole('combobox', { name: /per page/i }).querySelectorAll('option')].map((o) => o.textContent)).toEqual(['10', '15', '25', '50', '100', 'All'])
    expect(screen.getByRole('navigation', { name: 'Pages' }).textContent).toBe('12')
    expect(screen.getByRole('button', { name: /Prev/ })).toBeDisabled()
  })

  it('shows no pager when everything fits in the smallest page', () => {
    renderIt(8)
    expect(names()).toHaveLength(8)
    expect(screen.queryByRole('combobox', { name: /per page/i })).toBeNull()
    expect(screen.queryByTestId('ranked-pager')).toBeNull()
  })

  it('Next / Prev / numbered buttons move through the pages and the # rank carries on (16, 17 …)', () => {
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(pager()).toMatch(/^Showing 16–27 of 27/)
    expect(names()[0]).toBe('Site 16')
    expect(ranks()).toEqual(['16', '17', '18', '19', '20', '21', '22', '23', '24', '25', '26', '27'])
    expect(screen.getByRole('button', { name: /Next/ })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Prev/ }))
    expect(names()[0]).toBe('Site 01')
    goTo(2)
    expect(names()[0]).toBe('Site 16')
  })

  it('many pages show ellipses around the current page', () => {
    renderIt(135)
    expect(screen.getByRole('navigation', { name: 'Pages' }).textContent).toBe('12345…9')
    goTo(5)
    expect(screen.getByRole('navigation', { name: 'Pages' }).textContent).toBe('1…456…9')
  })

  it('per page 25 / 50 / All re-slices from page 1', () => {
    renderIt(60)
    const per = () => screen.getByRole('combobox', { name: /per page/i })
    goTo(3)
    fireEvent.change(per(), { target: { value: '25' } })
    expect(names()).toHaveLength(25)
    expect(pager()).toMatch(/^Showing 1–25 of 60/)
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(ranks()[0]).toBe('26')
    fireEvent.change(per(), { target: { value: '100000' } })
    expect(names()).toHaveLength(60)
    expect(pager()).toMatch(/^Showing 1–60 of 60/)
    expect(screen.queryByRole('navigation', { name: 'Pages' })).toBeNull()
  })

  it('sort and the chips apply to the whole list first: page 1 of Name Z–A holds the last sites; a chip repages the filtered list', () => {
    renderIt()
    const nameSort = within(table()).getByRole('button', { name: 'Detachment' })
    fireEvent.click(nameSort)                                        // A–Z
    fireEvent.click(nameSort)                                        // Z–A
    expect(names()[0]).toBe('Site 27')
    expect(ranks()[0]).toBe('1')
    goTo(2)
    fireEvent.click(screen.getByRole('button', { name: 'License (LESC)' }))   // LESC sits on the even-numbered sites: 13 of 27
    expect(pager()).toMatch(/^Showing 1–13 of 13/)
    expect(names().every((n) => Number(n.slice(5)) % 2 === 0)).toBe(true)
    expect(screen.getByText('14 detachments with no expired License (LESC) hidden')).toBeInTheDocument()
  })

  it('changing the chip, the sort or the page size goes back to page 1; the sites filter keeps the page', () => {
    renderIt(60)
    const onPage2 = () => { fireEvent.click(screen.getByRole('button', { name: 'All docs' })); goTo(2); expect(pager()).toMatch(/^Showing 16–30/) }
    goTo(3)
    fireEvent.click(screen.getByRole('button', { name: 'Drug test' }))
    expect(pager()).toMatch(/^Showing 1–15 of 30/)
    onPage2()
    fireEvent.click(within(table()).getByRole('button', { name: 'Detachment' }))
    expect(pager()).toMatch(/^Showing 1–15/)
    onPage2()
    fireEvent.change(screen.getByRole('combobox', { name: /per page/i }), { target: { value: '50' } })
    expect(pager()).toMatch(/^Showing 1–50/)
  })

  it('the Sites filter only scopes the pack, so changing it keeps the current page', () => {
    renderIt(60)
    goTo(2)
    expect(pager()).toMatch(/^Showing 16–30 of 60/)
    fireEvent.click(screen.getByRole('button', { name: 'Downloads' }))   // the Sites select lives in the Downloads menu
    fireEvent.change(screen.getByRole('combobox', { name: 'Sites' }), { target: { value: '5' } })
    expect(pager()).toMatch(/^Showing 16–30 of 60/)
    expect(names()[0]).toBe('Site 16')
  })

  it('writes ?dpage= and ?dper= to the URL (shallow), omitting the defaults, and a pasted link paints that page', () => {
    const { unmount } = render(<RankedSection rows={sites(60)} selectedId={null} onSelect={() => {}} typeIdByKey={{}} />)
    const qs = () => new URLSearchParams(window.location.search)
    goTo(3)
    expect(qs().get('dpage')).toBe('3')
    expect(qs().get('dper')).toBeNull()
    fireEvent.change(screen.getByRole('combobox', { name: /per page/i }), { target: { value: '25' } })
    expect(qs().get('dpage')).toBeNull()
    expect(qs().get('dper')).toBe('25')
    fireEvent.change(screen.getByRole('combobox', { name: /per page/i }), { target: { value: '100000' } })
    expect(qs().get('dper')).toBe('all')
    fireEvent.change(screen.getByRole('combobox', { name: /per page/i }), { target: { value: '15' } })
    expect(qs().get('dper')).toBeNull()
    unmount()
    nav.search = 'dpage=2&dper=25'
    render(<RankedSection rows={sites(60)} selectedId={null} onSelect={() => {}} typeIdByKey={{}} />)
    expect(pager()).toMatch(/^Showing 26–50 of 60/)
    expect(ranks()[0]).toBe('26')
  })

  it('remembers the page size across visits: restored when the link has none, overwritten by choosing the default again, and a pasted ?dper= wins', () => {
    localStorage.setItem('ef.ranked.perPage', '25')
    const first = render(<RankedSection rows={sites(60)} selectedId={null} onSelect={() => {}} typeIdByKey={{}} />)
    expect(screen.getByRole('combobox', { name: /per page/i })).toHaveValue('25')
    fireEvent.change(screen.getByRole('combobox', { name: /per page/i }), { target: { value: '15' } })
    expect(localStorage.getItem('ef.ranked.perPage')).toBe('15')
    first.unmount()
    localStorage.setItem('ef.ranked.perPage', '25')
    nav.search = 'dper=50'
    render(<RankedSection rows={sites(60)} selectedId={null} onSelect={() => {}} typeIdByKey={{}} />)
    expect(screen.getByRole('combobox', { name: /per page/i })).toHaveValue('50')
  })

  it('restoring the remembered size keeps a pasted ?dpage= and lands a shared ?sel= on its row\'s page for the restored size', () => {
    localStorage.setItem('ef.ranked.perPage', '25')
    nav.search = 'dpage=2'
    const first = render(<RankedSection rows={sites(60)} selectedId={null} onSelect={() => {}} typeIdByKey={{}} />)
    expect(screen.getByRole('combobox', { name: /per page/i })).toHaveValue('25')
    expect(pager()).toMatch(/^Showing 26–50 of 60/)
    expect(new URLSearchParams(window.location.search).get('dpage')).toBe('2')
    first.unmount()
    nav.search = ''
    window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files')
    render(<RankedSection rows={sites(60)} selectedId={ID(40)} onSelect={() => {}} typeIdByKey={{}} />)
    expect(screen.getByRole('combobox', { name: /per page/i })).toHaveValue('25')
    expect(pager()).toMatch(/^Showing 26–50 of 60/)
  })

  // #2632: a hard load of a shared ?sel= link (no ?dpage=) when the browser remembers grouping OFF and size 25. The page is HYDRATED (server HTML first, where
  // grouping is on and the size is 15), so the remembered grouping and size arrive after mount. Grouped, the first 3 sites collapse into one row: Site 21 is
  // the 19th of 28 top-level rows, on page 2 at 15 a page. Flat and at 25 the same link shows 30 rows with Site 21 on page 1.
  // Catches: the landing page worked out from the first frame (grouped, 15 a page: page 2) and never re-resolved once the remembered grouping and size arrive.
  it('a shared ?sel= at row 21, hydrated with grouping OFF + size 25 remembered, lands on page 1 (not page 2)', async () => {
    localStorage.setItem('ef.ranked.perPage', '25')
    localStorage.setItem('ef-doc201-group-sa', '0')
    const saGroups: SaGroupMap = Object.fromEntries(Array.from({ length: 3 }, (_, i) => [ID(i + 1), { key: 'sa:c:x', label: 'Chain · Xena' }]))
    const ui = <RankedSection rows={sites(30)} saGroups={saGroups} selectedId={ID(21)} onSelect={() => {}} typeIdByKey={{}} />
    const host = document.body.appendChild(document.createElement('div'))
    host.innerHTML = renderToString(ui)
    expect(host.textContent).toMatch(/Showing 16–28 of 28/)         // the server's frame: grouped, 15 a page, Site 21 on page 2
    const root = await act(async () => hydrateRoot(host, ui))
    try {
      expect(await screen.findByRole('switch', { name: 'Group single post stores by SA' })).toHaveAttribute('aria-checked', 'false')
      expect(screen.getByRole('combobox', { name: /per page/i })).toHaveValue('25')
      expect(pager()).toMatch(/^Showing 1–25 of 30/)
      expect(names()).toContain('Site 21')
      expect(new URLSearchParams(window.location.search).get('dpage')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  // Same hydration, page size fixed at 15 (nothing remembered): here the restored grouping alone moves the landing page. Grouped, Site 16 is the 14th of 28
  // rows (page 1); flat it is the 16th of 30 (page 2).
  // Catches: the landing worked out from grouped positions (or a restore treated as a user flip, which goes to page 1) after the flat rows have painted.
  it('a shared ?sel= at row 16, hydrated with grouping OFF remembered and 15 a page, moves from page 1 to page 2 (Site 16 stays in view)', async () => {
    localStorage.setItem('ef-doc201-group-sa', '0')
    const saGroups: SaGroupMap = Object.fromEntries(Array.from({ length: 3 }, (_, i) => [ID(i + 1), { key: 'sa:c:x', label: 'Chain · Xena' }]))
    const ui = <RankedSection rows={sites(30)} saGroups={saGroups} selectedId={ID(16)} onSelect={() => {}} typeIdByKey={{}} />
    const host = document.body.appendChild(document.createElement('div'))
    host.innerHTML = renderToString(ui)
    expect(host.textContent).toMatch(/Showing 1–15 of 28/)          // the server's frame: grouped, Site 16 on page 1
    const root = await act(async () => hydrateRoot(host, ui))
    try {
      expect(await screen.findByRole('switch', { name: 'Group single post stores by SA' })).toHaveAttribute('aria-checked', 'false')
      expect(pager()).toMatch(/^Showing 16–30 of 30/)
      expect(names()).toContain('Site 16')
      expect(new URLSearchParams(window.location.search).get('dpage')).toBe('2')
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  // A ?sel= link with no ?dpage=: the page is the one the DISPLAYED order puts the row on, after every remembered preference is applied (#2631).
  // `risingSites` arrives in the RPC's order (most expired first), which is the reverse of the name order: Site 30 is first there, last by name.
  // Guards rise with the site number (Site 30 has the most), so the default order (guards with an expired document, high to low) leads with
  // Site 30, and an ascending guards sort puts Site 30 on the last page.
  const risingSites = (n: number): RankedDetachmentRow[] => sites(n).map((r, i) => ({ ...r, expiredDocs: 1000 + i, guardsAffected: 1 + i, perType: { drug_test: 1000 + i } })).reverse()
  const renderSel = (n: number, sel: number) => render(<RankedSection rows={risingSites(n)} selectedId={ID(sel)} onSelect={() => {}} typeIdByKey={{}} />)

  it('a shared ?sel= lands on the selected row\'s page in the REMEMBERED sort (first row of the RPC order, page 2 by name), and ?dpage= mirrors it', () => {
    localStorage.setItem('ef-ranked-sort', JSON.stringify({ key: 'name', dir: 'asc' }))
    renderSel(30, 30)
    expect(names()).toContain('Site 30')
    expect(pager()).toMatch(/^Showing 16–30 of 30/)
    expect(new URLSearchParams(window.location.search).get('dpage')).toBe('2')
  })

  it('a remembered document selection that hides rows moves the landing page with it, and a selected row it hides lands on page 1', () => {
    localStorage.setItem('ef-ranked-type-view', 'lesc')            // only the even-numbered sites (odd index) hold LESC
    const first = render(<RankedSection rows={sites(60)} selectedId={ID(28)} onSelect={() => {}} typeIdByKey={{}} />)
    expect(pager()).toMatch(/^Showing 1–15 of 30/)                  // Site 28 is the 14th LESC site: page 1 of the filtered list, though page 2 of all 60 rows
    expect(names()).toContain('Site 28')
    first.unmount()
    window.history.replaceState(null, '', '/dashboard/admin/deployment/expiring-files')
    render(<RankedSection rows={sites(60)} selectedId={ID(27)} onSelect={() => {}} typeIdByKey={{}} />)
    expect(pager()).toMatch(/^Showing 1–15 of 30/)                  // Site 27 holds no LESC, so the restored selection hides it (page 2 of all 60 rows)
  })

  it('an explicit ?dpage= still wins over the remembered-sort landing', () => {
    localStorage.setItem('ef-ranked-sort', JSON.stringify({ key: 'name', dir: 'asc' }))
    nav.search = 'dpage=1'
    renderSel(30, 30)
    expect(pager()).toMatch(/^Showing 1–15 of 30/)
  })

  it('after landing, a sort click goes to page 1 and stays there (the landing never pulls the user back to the selected row)', () => {
    localStorage.setItem('ef-ranked-sort', JSON.stringify({ key: 'name', dir: 'asc' }))
    renderSel(30, 30)
    expect(pager()).toMatch(/^Showing 16–30 of 30/)
    const guardsHeader = () => within(table()).getByRole('button', { name: 'Gds w/ Expired' })
    fireEvent.click(guardsHeader())   // most guards first: Site 30 leads
    fireEvent.click(guardsHeader())   // flipped: fewest guards first, Site 30 sorts last
    expect(pager()).toMatch(/^Showing 1–15 of 30/)
    expect(names()).not.toContain('Site 30')
    expect(new URLSearchParams(window.location.search).get('dpage')).toBeNull()
  })

  it('once the selection moves off the linked row (another row picked, or the drill closed), a refresh that reorders the rows does not jump back to the linked row\'s page', () => {
    const rows = risingSites(30)
    const { rerender } = render(<RankedSection rows={rows} selectedId={ID(30)} onSelect={() => {}} typeIdByKey={{}} />)
    expect(names()).toContain('Site 30')                                       // landed: Site 30 leads the default order
    const demoted = rows.map((r) => (r.detachmentId === ID(30) ? { ...r, guardsAffected: 0 } : r))   // a refresh drops Site 30 to the last page
    rerender(<RankedSection rows={demoted} selectedId={ID(29)} onSelect={() => {}} typeIdByKey={{}} />)
    expect(pager()).toMatch(/^Showing 1–15 of 30/)
    expect(names()).toContain('Site 29')
    expect(names()).not.toContain('Site 30')
  })

  it('a page past the end (stale link, fewer rows) is clamped to the last page', () => {
    nav.search = 'dpage=9'
    renderIt(27)
    expect(pager()).toMatch(/^Showing 16–27 of 27/)
    expect(new URLSearchParams(window.location.search).get('dpage')).toBe('2')
  })

  it('clicking a row still opens that detachment\'s guard grid, on any page', () => {
    const onSelect = renderIt()
    goTo(2)
    fireEvent.click(within(table()).getByText('Site 22'))
    expect(onSelect).toHaveBeenCalledWith(ID(22))
  })

  it('totals stay whole-list totals on every page', () => {
    renderIt()
    const foot = () => within(table()).getAllByRole('row').at(-1)!
    const whole = '27'   // guards with an expired document: one per site, 27 sites (not the 15 on a page)
    expect(foot()).toHaveTextContent('all 27 detachments')
    expect(within(foot()).getAllByRole('cell')[0]).toHaveTextContent(whole)
    goTo(2)
    expect(foot()).toHaveTextContent('all 27 detachments')
    expect(within(foot()).getAllByRole('cell')[0]).toHaveTextContent(whole)
  })
})

describe('Expired — by detachment ticks across pages', () => {
  it('ticks persist across pages and the bar counts all of them, with how many are on other pages', () => {
    renderIt()
    fireEvent.click(rowBox('Site 02'))
    fireEvent.click(rowBox('Site 03'))
    goTo(2)
    fireEvent.click(rowBox('Site 20'))
    expect(barText()).toContain('3 selected (2 on other pages)')
    goTo(1)
    expect(rowBox('Site 02')).toBeChecked()
    expect(rowBox('Site 03')).toBeChecked()
    expect(barText()).toContain('3 selected (1 on other pages)')
  })

  it('the multi-site downloads use every ticked row, on every page, in table order', () => {
    renderIt()
    fireEvent.click(rowBox('Site 02'))
    goTo(2)
    fireEvent.click(rowBox('Site 25'))
    const pdf = screen.getAllByRole('button', { name: 'PDF — page per store' }).at(-1)!
    expect(pdf.getAttribute('data-href')).toBe(`/dashboard/admin/deployment/expiring-files/print-pack/pdf?det=${ID(2)},${ID(25)}`)
  })

  it('the header box ticks / unticks the rows of THIS page only, indeterminate when partial, and leaves other pages\' ticks alone', () => {
    renderIt()
    expect(headerBox()).toHaveAccessibleName('Select all 15 detachments on this page')
    fireEvent.click(rowBox('Site 01'))
    expect(headerBox()).toHaveProperty('indeterminate', true)
    expect(headerBox()).not.toBeChecked()
    fireEvent.click(headerBox())
    expect(barText()).toContain('15 selected')
    expect(headerBox()).toBeChecked()
    expect(headerBox()).toHaveProperty('indeterminate', false)
    goTo(2)
    expect(headerBox()).not.toBeChecked()
    expect(headerBox()).toHaveProperty('indeterminate', false)
    fireEvent.click(headerBox())
    expect(barText()).toContain('27 selected (15 on other pages)')
    fireEvent.click(headerBox())                                       // untick page 2 only
    expect(barText()).toContain('15 selected (15 on other pages)')
    goTo(1)
    expect(rowBox('Site 01')).toBeChecked()
    expect(headerBox()).toBeChecked()
  })

  it('the last page\'s header box counts that page\'s rows', () => {
    renderIt()
    goTo(2)
    expect(headerBox()).toHaveAccessibleName('Select all 12 detachments on this page')
    fireEvent.click(headerBox())
    expect(barText()).toContain('12 selected')
  })

  it('ticks survive a chip change for rows the chip still shows, and drop for rows it hides', () => {
    renderIt()
    fireEvent.click(rowBox('Site 01'))                                 // Drug test only (odd index -> drug)
    fireEvent.click(rowBox('Site 02'))                                 // LESC
    fireEvent.click(screen.getByRole('button', { name: 'License (LESC)' }))
    expect(barText()).toContain('1 selected')
    expect(rowBox('Site 02')).toBeChecked()
  })
})
