import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import RankedSection from './RankedSection'
import type { RankedDetachmentRow } from './queries'
import type { SaGroupMap } from '@/lib/doc201/sa-grouping'

const BASE = '/dashboard/admin/deployment/expiring-files'
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const csvSpy = vi.hoisted(() => ({ last: null as null | { csv: { rows: Record<string, unknown>[] } } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({
  ListExportMenu: (p: NonNullable<typeof csvSpy.last>) => { csvSpy.last = p; return null },
}))
const packs = vi.hoisted(() => ({ list: [] as Array<{ href: string; label: string }> }))
vi.mock('../ChasePackButton', () => ({
  default: (p: { href: string; label: string }) => { packs.list.push(p); return <button type="button" data-href={p.href}>{p.label}</button> },
}))
const nav = vi.hoisted(() => ({ search: '' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => BASE_PATH,
  useSearchParams: () => new URLSearchParams(nav.search),
}))
const BASE_PATH = '/dashboard/admin/deployment/expiring-files'

const row = (n: number, name: string, o: Partial<RankedDetachmentRow>): RankedDetachmentRow => ({
  detachmentId: ID(n), detachmentName: name, expiredDocs: 0, guardsAffected: 0, worstDaysOverdue: 0, perType: {}, ...o,
})
// McDonalds · Xena = Mcd Aklan (8 docs) + Mcd Bataan (4); Planet Sports · Yan = PS Cebu; Plain Site is not a chain store.
const ROWS: RankedDetachmentRow[] = [
  row(1, 'Plain Site', { expiredDocs: 20, guardsAffected: 8, worstDaysOverdue: 30, perType: { nbi_clearance: 20 } }),
  row(2, 'Mcd Aklan', {
    expiredDocs: 8, guardsAffected: 3, worstDaysOverdue: 50, perType: { nbi_clearance: 5, drug_test: 3 },
    perTypeWorst: { nbi_clearance: 50, drug_test: 9 }, guardSets: { nbi_clearance: 2, 'drug_test,nbi_clearance': 1 },
  }),
  row(3, 'Mcd Bataan', {
    expiredDocs: 4, guardsAffected: 2, worstDaysOverdue: 70, perType: { nbi_clearance: 1, police_clearance: 3 },
    perTypeWorst: { nbi_clearance: 12, police_clearance: 70 }, guardSets: { nbi_clearance: 1, police_clearance: 1 },
  }),
  row(4, 'PS Cebu', { expiredDocs: 2, guardsAffected: 2, worstDaysOverdue: 5, perType: { nbi_clearance: 2 } }),
  row(5, 'Quiet Site', { expiredDocs: 1, guardsAffected: 1, worstDaysOverdue: 1, perType: { drug_test: 1 } }),
]
const GROUPS: SaGroupMap = {
  [ID(2)]: { key: `sa:mcd:xena`, label: 'McDonalds · Xena' },
  [ID(3)]: { key: `sa:mcd:xena`, label: 'McDonalds · Xena' },
  [ID(4)]: { key: `sa:ps:yan`, label: 'Planet Sports · Yan' },
}

function renderIt(props: Partial<React.ComponentProps<typeof RankedSection>> = {}) {
  return render(<RankedSection rows={ROWS} saGroups={GROUPS} selectedId={null} onSelect={() => {}} typeIdByKey={{}} {...props} />)
}
const table = () => within(screen.getByRole('table'))
/** The expand / collapse button of a group row (not its Download menu trigger, which also carries aria-expanded). */
const groupButton = (name: RegExp) => {
  const hit = table().getAllByRole('button').filter((b) => b.hasAttribute('aria-expanded') && !b.hasAttribute('aria-haspopup') && name.test(b.textContent ?? ''))
  if (hit.length !== 1) throw new Error(`expected one group button for ${name}, found ${hit.length}`)
  return hit[0]
}
/** First-column text of each body row, desktop table. */
const bodyNames = () => table().getAllByRole('row').slice(2, -1).map((r) => (within(r).queryAllByRole('cell')[2]?.textContent ?? '').trim())

beforeEach(() => { localStorage.clear(); packs.list.length = 0; nav.search = ''; csvSpy.last = null; window.history.replaceState(null, '', '/') })
afterEach(() => { vi.restoreAllMocks() })

describe('RankedSection chain stores grouped by SA', () => {
  it('lists one row per SA (label + store count) among the flat rows, sorted together on the aggregate, stores hidden', () => {
    renderIt()
    // Plain 20, McDonalds · Xena 12, Planet Sports · Yan 2, Quiet 1.
    expect(bodyNames()).toEqual(['Plain Site', 'McDonalds · Xena2 stores', 'Planet Sports · Yan1 store', 'Quiet Site'])
    const g = groupButton(/McDonalds · Xena/)
    expect(g).toHaveAttribute('aria-expanded', 'false')
    expect(table().queryByText('Mcd Aklan')).toBeNull()
    // The group's cells are the stores' sum / max: 5 guards with expired (3 + 2), expiring guards a dash (this RPC has none), worst 70d.
    const cells = within(g.closest('tr') as HTMLElement).getAllByRole('cell').map((c) => c.textContent)
    expect(cells.slice(3, 6)).toEqual(['5', '—', '70d'])
  })

  it('the group button expands and collapses its stores (indented, each with View and its own Download)', async () => {
    const user = userEvent.setup()
    renderIt()
    const g = groupButton(/McDonalds · Xena/)
    await user.click(g)
    expect(g).toHaveAttribute('aria-expanded', 'true')
    expect(bodyNames().slice(1, 4)).toEqual(['McDonalds · Xena2 stores', 'Mcd Aklan', 'Mcd Bataan']) // stores sort within the group (8 before 4)
    const store = table().getByText('Mcd Aklan').closest('tr') as HTMLElement
    expect(within(store).getByRole('link', { name: 'View the full 201 page for Mcd Aklan' })).toHaveAttribute('href', `${BASE}/detachment/${ID(2)}`)
    expect(within(store).getByRole('button', { name: 'Download the chase list for Mcd Aklan' })).toBeInTheDocument()
    await user.click(g)
    expect(g).toHaveAttribute('aria-expanded', 'false')
    expect(table().queryByText('Mcd Aklan')).toBeNull()
  })

  it('a store row keeps the drill: clicking it selects that store; a group row never does', async () => {
    const onSelect = vi.fn()
    const user = userEvent.setup()
    renderIt({ onSelect })
    await user.click(groupButton(/McDonalds · Xena/))
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.click(table().getByText('Mcd Bataan'))
    expect(onSelect).toHaveBeenCalledWith(ID(3))
    fireEvent.click(table().getByText('Plain Site'))
    expect(onSelect).toHaveBeenLastCalledWith(ID(1))
  })

  // Catches: a name that does not start with the visible words ("Show stores"), so voice control and screen readers cannot match the button; the select-all box is named by its visible label.
  it('the phone card names its toggle "Show stores of <group>" (Hide once open) and the select-all box by its visible label', () => {
    renderIt()
    const show = screen.getByRole('button', { name: 'Show stores of McDonalds · Xena' })
    expect(show).toHaveAttribute('aria-expanded', 'false')
    expect(show.textContent).toBe('Show stores')
    fireEvent.click(show)
    expect(screen.getByRole('button', { name: 'Hide stores of McDonalds · Xena' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('checkbox', { name: /^Select all \d+ on this page$/ })).toBeInTheDocument()
  })

  it('the group tick box ticks every store (indeterminate when only some), and the bar counts stores', async () => {
    const user = userEvent.setup()
    renderIt()
    const box = table().getByRole('checkbox', { name: 'Select all 2 stores of McDonalds · Xena' }) as HTMLInputElement
    await user.click(box)
    expect(box.checked).toBe(true)
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    // Expand, untick one store: the group box is indeterminate, not checked.
    await user.click(groupButton(/McDonalds · Xena/))
    await user.click(table().getByRole('checkbox', { name: 'Select Mcd Bataan' }))
    expect(box.checked).toBe(false)
    expect(box.indeterminate).toBe(true)
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    // Clicking a partial group ticks the rest; clicking a full group clears it.
    await user.click(box)
    expect(box.checked).toBe(true)
    await user.click(box)
    expect(box.checked).toBe(false)
    expect(screen.queryByText(/selected/)).toBeNull()
  })

  it('a ticked group feeds the selection bar link with every store id', async () => {
    const user = userEvent.setup()
    renderIt()
    await user.click(table().getByRole('checkbox', { name: 'Select all 2 stores of McDonalds · Xena' }))
    const pdf = packs.list.filter((p) => p.label === 'PDF — page per store').at(-1)!
    expect(pdf.href).toBe(`${BASE}/print-pack/pdf?det=${ID(2)},${ID(3)}`)
    expect(packs.list.filter((p) => p.label === 'PDF — one list').at(-1)!.href).toBe(`${BASE}/print-pack/pdf?det=${ID(2)},${ID(3)}&layout=list`)
  })

  it('the group Download menu has three items: PDF one list (first, compiled, titled with the group), PDF page per store (the pack, unchanged) and Excel', async () => {
    const user = userEvent.setup()
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Downloads' }))   // the Paper select lives in the Downloads menu
    fireEvent.change(screen.getByRole('combobox', { name: /paper/i }), { target: { value: 'LEGAL' } })
    await user.click(screen.getAllByRole('button', { name: 'Download the chase list for McDonalds · Xena' })[0])
    const list = await screen.findByRole('menuitem', { name: 'PDF — one list' })
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['PDF — one list', 'PDF — page per store', 'Excel'])
    expect(list).toHaveAttribute('href', `${BASE}/print-pack/pdf?paper=legal&det=${ID(2)},${ID(3)}&layout=list`)
    expect(screen.getByRole('menuitem', { name: 'PDF — page per store' })).toHaveAttribute('href', `${BASE}/print-pack/pdf?paper=legal&det=${ID(2)},${ID(3)}`)
    expect(screen.getByRole('menuitem', { name: 'Excel' })).toHaveAttribute('href', `${BASE}/print-pack/xlsx?det=${ID(2)},${ID(3)}`)
  })

  it('a single store keeps the old two-item menu (PDF, Excel) with no layout', async () => {
    const user = userEvent.setup()
    renderIt()
    await user.click(screen.getAllByRole('button', { name: 'Download the chase list for Plain Site' })[0])
    await screen.findByRole('menuitem', { name: 'PDF' })
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['PDF', 'Excel'])
    expect(screen.getByRole('menuitem', { name: 'PDF' }).getAttribute('href')).not.toContain('layout')
  })

  it('the switch is on by default; OFF is today\'s flat list, remembered', async () => {
    const user = userEvent.setup()
    const { unmount } = renderIt()
    const sw = screen.getByRole('switch', { name: 'Group single post stores by SA' })
    expect(sw).toHaveAttribute('aria-checked', 'true')
    await user.click(sw)
    expect(sw).toHaveAttribute('aria-checked', 'false')
    expect(bodyNames()).toEqual(['Plain Site', 'Mcd Aklan', 'Mcd Bataan', 'PS Cebu', 'Quiet Site'])
    expect(table().queryByRole('button', { name: /stores?$/ })).toBeNull()
    expect(localStorage.getItem('ef-doc201-group-sa')).toBe('0')
    unmount()
    renderIt()
    expect(await screen.findByRole('switch', { name: 'Group single post stores by SA' })).toHaveAttribute('aria-checked', 'false')
    expect(bodyNames()).toHaveLength(5)
  })

  it('renders grouped and works with storage blocked', async () => {
    const user = userEvent.setup()
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    renderIt()
    expect(bodyNames()).toHaveLength(4)
    const sw = screen.getByRole('switch', { name: 'Group single post stores by SA' })
    await user.click(sw)
    expect(bodyNames()).toHaveLength(5)
  })

  it('no chain store among the rows = no switch and the plain table', () => {
    renderIt({ saGroups: {} })
    expect(screen.queryByRole('switch')).toBeNull()
    expect(bodyNames()).toEqual(['Plain Site', 'Mcd Aklan', 'Mcd Bataan', 'PS Cebu', 'Quiet Site'])
  })

  it('a store pre-selected via ?sel= starts with its group expanded', () => {
    renderIt({ selectedId: ID(3) })
    expect(groupButton(/McDonalds · Xena/)).toHaveAttribute('aria-expanded', 'true')
    expect(table().getByText('Mcd Bataan')).toBeInTheDocument()
    expect(groupButton(/Planet Sports · Yan/)).toHaveAttribute('aria-expanded', 'false')
  })

  it('SA keys that could not be loaded: the flat list and a small notice, no switch', () => {
    renderIt({ saGroupsError: true })
    expect(screen.getByRole('status')).toHaveTextContent('SA headings could not be loaded')
    expect(screen.queryByRole('switch')).toBeNull()
    expect(bodyNames()).toEqual(['Plain Site', 'Mcd Aklan', 'Mcd Bataan', 'PS Cebu', 'Quiet Site'])
  })

  it('sorting orders the groups and the flat rows together, and the stores within a group by the same key', async () => {
    const user = userEvent.setup()
    renderIt()
    await user.click(table().getByRole('button', { name: /^Detachment/ })) // name A-Z
    expect(bodyNames()).toEqual(['McDonalds · Xena2 stores', 'Plain Site', 'Planet Sports · Yan1 store', 'Quiet Site'])
    await user.click(groupButton(/McDonalds · Xena/))
    expect(bodyNames().slice(0, 3)).toEqual(['McDonalds · Xena2 stores', 'Mcd Aklan', 'Mcd Bataan'])
    await user.click(table().getByRole('button', { name: /^Detachment/ })) // Z-A
    await user.click(groupButton(/McDonalds · Xena/)) // already open: closes
    await user.click(groupButton(/McDonalds · Xena/))
    expect(bodyNames()).toEqual(['Quiet Site', 'Planet Sports · Yan1 store', 'Plain Site', 'McDonalds · Xena2 stores', 'Mcd Bataan', 'Mcd Aklan'])
  })

  it('totals and the detachment count stay per detachment, not per group', () => {
    renderIt()
    const foot = table().getAllByRole('row').at(-1)!
    expect(foot).toHaveTextContent('all 5 detachments')
    // 8 + 3 + 2 + 2 + 1 guards (per detachment: the group does not double count its stores).
    expect(within(foot).getAllByRole('cell')[0]).toHaveTextContent('16')
  })

  it('the CSV stays one row per detachment, stores of a group together', () => {
    renderIt()
    expect(csvSpy.last?.csv.rows.map((r) => r.detachment)).toEqual(['Plain Site', 'Mcd Aklan', 'Mcd Bataan', 'PS Cebu', 'Quiet Site'])
  })

  it('the CSV Rank is the table\'s own # (a group\'s stores share their group\'s rank) and an SA group column names the group', () => {
    renderIt()
    const rows = csvSpy.last!.csv.rows
    expect(rows.map((r) => [r.detachment, r.rank, r.sa_group])).toEqual([
      ['Plain Site', 1, ''], ['Mcd Aklan', 2, 'McDonalds · Xena'], ['Mcd Bataan', 2, 'McDonalds · Xena'], ['PS Cebu', 3, 'Planet Sports · Yan'], ['Quiet Site', 4, ''],
    ])
    const cols = (csvSpy.last as unknown as { csv: { columns: Array<{ label: string }> } }).csv.columns.map((c) => c.label)
    expect(cols.slice(0, 3)).toEqual(['Rank', 'Detachment', 'SA group'])
  })

  it('switch OFF: the CSV is one ranked row per detachment with no SA group column', async () => {
    const user = userEvent.setup()
    renderIt()
    await user.click(screen.getByRole('switch', { name: 'Group single post stores by SA' }))
    const rows = csvSpy.last!.csv.rows
    expect(rows.map((r) => [r.detachment, r.rank])).toEqual([['Plain Site', 1], ['Mcd Aklan', 2], ['Mcd Bataan', 3], ['PS Cebu', 4], ['Quiet Site', 5]])
    const cols = (csvSpy.last as unknown as { csv: { columns: Array<{ label: string }> } }).csv.columns.map((c) => c.label)
    expect(cols).not.toContain('SA group')
  })

  it('phone cards: a group card with the same button, expanding to indented store cards', async () => {
    const user = userEvent.setup()
    renderIt()
    const buttons = screen.getAllByRole('button', { name: /McDonalds · Xena/ }).filter((b) => b.hasAttribute('aria-expanded') && !b.hasAttribute('aria-haspopup'))
    expect(buttons).toHaveLength(2) // the desktop row and the phone card
    expect(screen.queryAllByText('Mcd Aklan')).toHaveLength(0)
    await user.click(buttons[1])
    expect(screen.getAllByText('Mcd Aklan').length).toBeGreaterThan(0)
  })
})

describe('RankedSection phone card Details: a document name and its count are links to the filtered records', () => {
  // Failure caught: only the number was a link, so tapping the document name fell through to the card's row handler and opened the drill.
  it('tapping the name opens the records link, not the detachment drill', () => {
    const onSelect = vi.fn()
    renderIt({ onSelect, typeIdByKey: { nbi_clearance: 'type-nbi' } })
    const dt = Array.from(document.querySelectorAll('dt')).find((d) => d.textContent === 'NBI') as HTMLElement
    const nameLink = dt.querySelector('a')
    expect(nameLink).not.toBeNull()
    expect(nameLink).toHaveAttribute('href', `?tab=records&window=expired&detachment=${ID(1)}&type=type-nbi`)
    fireEvent.click(nameLink as HTMLElement)
    expect(onSelect).not.toHaveBeenCalled()
  })
})

describe('RankedSection groups under a document selection', () => {
  it('a group shows if any store has expired docs in the selection; its figures use the filtered stores', () => {
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Neuro' }))
    // Nobody has Neuro expired: no rows at all.
    expect(screen.getByText(/No detachment has expired Neuro/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Drug test' }))
    // Only Mcd Aklan (3) and Quiet Site (1) have drug tests: the group shows with one store, the rest are hidden.
    expect(bodyNames()).toEqual(['McDonalds · Xena1 store', 'Quiet Site'])
    expect(screen.getByText('3 detachments with no expired Drug test hidden')).toBeInTheDocument()
    const cells = within(groupButton(/McDonalds · Xena/).closest('tr') as HTMLElement).getAllByRole('cell').map((c) => c.textContent)
    expect(cells[3]).toBe('1')   // one guard holds the drug tests (guard sets), not the 3 documents
  })

  it('NBI / Police / Barangay: exact group cells from the stores\' own exact cells (guard sets), and a dash when one store cannot say', () => {
    const rows = ROWS.map((r) => (r.detachmentId === ID(3)
      // Mcd Bataan as an old RPC row: no selection columns, so its guards under NBI+Police cannot be derived...
      ? { ...r, perType: { nbi_clearance: 1, police_clearance: 1, lesc: 2 }, perTypeWorst: undefined, guardSets: undefined }
      : r))
    renderIt({ rows })
    fireEvent.click(screen.getByRole('button', { name: 'NBI, Police, Barangay' }))
    const g = within(groupButton(/McDonalds · Xena/).closest('tr') as HTMLElement).getAllByRole('cell').map((c) => c.textContent)
    // guards / expiring / worst are all dashes because Mcd Bataan's cell is one.
    expect(g.slice(3, 6)).toEqual(['—', '—', '—'])
    // ...but the group with only exact stores IS exact: Planet Sports (single store, no selection columns, all docs selected) is 2 / 5d.
    const ps = within(groupButton(/Planet Sports · Yan/).closest('tr') as HTMLElement).getAllByRole('cell').map((c) => c.textContent)
    expect(ps.slice(3, 6)).toEqual(['2', '—', '5d'])   // expiring guards: this RPC row has no expiring sets
  })

  it('vs target: the sum of the stores\' targets only when EVERY store has one', () => {
    const t = { value: 2, month: '2026-12' }
    const { unmount } = renderIt({ targets: { [ID(2)]: t, [ID(3)]: { value: 4, month: '2026-12' } } })
    // 12 expired vs 2 + 4 = 6 -> +6.
    expect(within(groupButton(/McDonalds · Xena/).closest('tr') as HTMLElement).getAllByRole('cell')[6]).toHaveTextContent('+6')
    unmount()
    renderIt({ targets: { [ID(2)]: t } })
    expect(within(groupButton(/McDonalds · Xena/).closest('tr') as HTMLElement).getAllByRole('cell')[6]).toHaveTextContent('—')
  })
})

describe('RankedSection groups: paging counts top-level rows', () => {
  it('an expanded group does not use up page slots', async () => {
    const user = userEvent.setup()
    // 15 flat rows ahead of the group's stores in size order + one group of three stores = 16 top-level rows, page size 15.
    const flat = Array.from({ length: 15 }, (_, i) => row(100 + i, `Flat ${String(i).padStart(2, '0')}`, { expiredDocs: 50 - i, perType: { nbi_clearance: 50 - i } }))
    const stores = [row(200, 'Chain A', { expiredDocs: 3, perType: { nbi_clearance: 3 } }), row(201, 'Chain B', { expiredDocs: 2, perType: { nbi_clearance: 2 } }), row(202, 'Chain C', { expiredDocs: 1, perType: { nbi_clearance: 1 } })]
    const groups: SaGroupMap = Object.fromEntries(stores.map((s) => [s.detachmentId as string, { key: 'sa:c:x', label: 'Chain · Xena' }]))
    renderIt({ rows: [...flat, ...stores], saGroups: groups })
    expect(screen.getByTestId('ranked-pager')).toHaveTextContent('of 16')
    expect(bodyNames()).toHaveLength(15) // the group (6 expired) is the 16th top-level row: page 2
    await user.click(within(screen.getByTestId('ranked-pager')).getByRole('button', { name: /next/i }))
    expect(bodyNames()).toEqual(['Chain · Xena3 stores'])
    await user.click(groupButton(/Chain · Xena/))
    expect(bodyNames()).toEqual(['Chain · Xena3 stores', 'Chain A', 'Chain B', 'Chain C'])
    expect(screen.getByTestId('ranked-pager')).toHaveTextContent('of 16')
  })
})
