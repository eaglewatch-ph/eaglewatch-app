import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const h = vi.hoisted(() => ({ csv: null as null | { rows: Array<{ detachmentName: string }> } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams(window.location.search) }))
// The per-row download menu is its own component (tested with the By detachment table); its trigger glyph would land in the name cell these tests read.
vi.mock('../../DetachmentDownloadMenu', () => ({ default: () => null }))
vi.mock('../hard-copy-actions', () => ({ loadHardCopyListAction: vi.fn(), loadOutstandingHardCopiesAction: vi.fn() }))
const packs = vi.hoisted(() => ({ list: [] as Array<{ href: string; label: string }> }))
vi.mock('../../ChasePackButton', () => ({
  default: (p: { href: string; label: string }) => { packs.list.push(p); return <button type="button" data-href={p.href}>{p.label}</button> },
}))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: (p: { csv: NonNullable<typeof h.csv> }) => { h.csv = p.csv; return null } }))

import HardCopiesSection from '../HardCopiesSection'
import { useSaGroupingPref } from '../SaGroupSwitch'
import type { HardCopyDetachmentRow } from '../hard-copy-card'
import type { SaGroupMap } from '@/lib/doc201/sa-grouping'

const EF = '/dashboard/admin/deployment/expiring-files'
const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const det = (n: number, name: string, c: [number, number, number, number]): HardCopyDetachmentRow => ({
  detachmentId: UUID(n), detachmentName: name, hardMissing: c[0], promised: c[1], overdue: c[2], withSupervisor: c[3],
})
const dets = [
  det(1, 'Plain Site', [30, 0, 0, 0]),
  det(2, 'Mcd Aklan', [5, 1, 2, 0]),
  det(3, 'Mcd Bataan', [9, 0, 0, 3]),
  det(4, 'PS Cebu', [4, 0, 0, 0]),
]
const GROUPS: SaGroupMap = {
  [UUID(2)]: { key: 'sa:mcd:xena', label: 'McDonalds · Xena' },
  [UUID(3)]: { key: 'sa:mcd:xena', label: 'McDonalds · Xena' },
  [UUID(4)]: { key: 'sa:ps:yan', label: 'Planet Sports · Yan' },
}
const base = { detachments: dets, saGroups: GROUPS, view: 'detachments' as const, lists: { overdue: null, supervisors: null }, showDelivery: false }
// The phone cards (ul/li) repeat each site's name, tick box and Download menu; the single-match reads below are scoped to the desktop table.
const table = () => within(screen.getByRole('table'))
const bodyRows = () => screen.getAllByRole('row').slice(1, -1)
const names = () => bodyRows().map((r) => (within(r).getAllByRole('cell')[1].textContent ?? '').trim())

afterEach(() => cleanup())
beforeEach(() => { localStorage.clear(); packs.list.length = 0; h.csv = null; window.history.replaceState(null, '', EF) })

describe('HardCopiesSection by detachment, chain stores grouped by SA', () => {
  it('one row per SA with its store count and the SUM of each count column, sorted together with the flat rows', () => {
    render(<HardCopiesSection {...base} />)
    // Most missing first: Plain 30, McDonalds · Xena 14, Planet Sports · Yan 4.
    expect(names()).toEqual(['Plain Site', 'McDonalds · Xena2 stores', 'Planet Sports · Yan1 store'])
    const g = within(bodyRows()[1]).getAllByRole('cell').map((c) => c.textContent)
    expect(g.slice(2, 6)).toEqual(['14', '1', '2', '3'])
    // The group's counts are plain numbers (the drill lists ONE detachment); a flat row's stay links.
    expect(within(bodyRows()[1]).queryAllByRole('link', { name: '14' })).toHaveLength(0)
    expect(within(bodyRows()[0]).getByRole('link', { name: '30' })).toBeInTheDocument()
  })

  it('the group button expands to its stores (indented, each with its own links); collapse hides them', async () => {
    const user = userEvent.setup()
    render(<HardCopiesSection {...base} />)
    const g = screen.getByRole('button', { name: /^McDonalds · Xena/ })
    expect(g).toHaveAttribute('aria-expanded', 'false')
    await user.click(g)
    expect(g).toHaveAttribute('aria-expanded', 'true')
    expect(names()).toEqual(['Plain Site', 'McDonalds · Xena2 stores', 'Mcd Bataan', 'Mcd Aklan', 'Planet Sports · Yan1 store'])
    const store = table().getByText('Mcd Aklan').closest('tr') as HTMLElement
    await user.click(within(store).getByRole('button', { name: 'Hard copies download, Mcd Aklan' }))
    expect(screen.getByRole('menuitem', { name: 'Hard copies PDF' })).toHaveAttribute('href', `${EF}/hard-copies/pdf?det=${UUID(2)}`)
    await user.keyboard('{Escape}')
    await user.click(g)
    expect(screen.queryByText('Mcd Aklan')).toBeNull()
  })

  it('the group Download menu has three items over every store of the SA (?det=<ids>): PDF one list (first), PDF page per store, Excel', async () => {
    const user = userEvent.setup()
    render(<HardCopiesSection {...base} />)
    await user.click(within(bodyRows()[1]).getByRole('button', { name: 'Hard copies download, McDonalds · Xena' }))
    expect(await screen.findAllByRole('menuitem')).toHaveLength(3)
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['PDF — one list', 'PDF — page per store', 'Excel'])
    expect(screen.getByRole('menuitem', { name: 'PDF — one list' })).toHaveAttribute('href', `${EF}/hard-copies/pdf?det=${UUID(3)},${UUID(2)}&layout=list`)
    expect(screen.getByRole('menuitem', { name: 'PDF — page per store' })).toHaveAttribute('href', `${EF}/hard-copies/pdf?det=${UUID(3)},${UUID(2)}`)
    expect(screen.getByRole('menuitem', { name: 'Excel' })).toHaveAttribute('href', `${EF}/hard-copies/xlsx?det=${UUID(3)},${UUID(2)}`)
  })

  it('a single store row keeps its plain PDF / Excel items', async () => {
    const user = userEvent.setup()
    render(<HardCopiesSection {...base} />)
    const plain = within(table().getByText('Plain Site').closest('tr') as HTMLElement)
    await user.click(plain.getByRole('button', { name: 'Hard copies download, Plain Site' }))
    expect(screen.getByRole('menuitem', { name: 'Hard copies PDF' })).toHaveAttribute('href', `${EF}/hard-copies/pdf?det=${UUID(1)}`)
    expect(screen.getByRole('menuitem', { name: 'Hard copies Excel' })).toBeInTheDocument()
  })

  it('the group tick box selects every store (indeterminate when partial) and feeds the bar', async () => {
    const user = userEvent.setup()
    render(<HardCopiesSection {...base} />)
    const box = table().getByRole('checkbox', { name: 'Select all 2 stores of McDonalds · Xena' }) as HTMLInputElement
    await user.click(box)
    expect(box.checked).toBe(true)
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(packs.list.filter((p) => p.label === 'PDF — page per store').at(-1)!.href).toBe(`${EF}/hard-copies/pdf?det=${UUID(3)},${UUID(2)}`)
    expect(packs.list.filter((p) => p.label === 'PDF — one list').at(-1)!.href).toBe(`${EF}/hard-copies/pdf?det=${UUID(3)},${UUID(2)}&layout=list`)
    await user.click(screen.getByRole('button', { name: /^McDonalds · Xena/ }))
    await user.click(table().getByRole('checkbox', { name: 'Select Mcd Aklan' }))
    expect(box.checked).toBe(false)
    expect(box.indeterminate).toBe(true)
    await user.click(box)
    expect(box.checked).toBe(true)
  })

  it('the switch is on by default and OFF shows today\'s flat list; the choice is remembered', async () => {
    const user = userEvent.setup()
    const { unmount } = render(<HardCopiesSection {...base} />)
    const sw = screen.getByRole('switch', { name: 'Group single post stores by SA' })
    expect(sw).toHaveAttribute('aria-checked', 'true')
    await user.click(sw)
    expect(names()).toEqual(['Plain Site', 'Mcd Bataan', 'Mcd Aklan', 'PS Cebu'])
    expect(localStorage.getItem('ef-doc201-group-sa')).toBe('0')
    unmount()
    render(<HardCopiesSection {...base} />)
    expect(await screen.findByRole('switch', { name: 'Group single post stores by SA' })).toHaveAttribute('aria-checked', 'false')
  })

  it('works with storage blocked (starts grouped, the switch still flips)', async () => {
    const user = userEvent.setup()
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked') })
    render(<HardCopiesSection {...base} />)
    expect(names()).toHaveLength(3)
    await user.click(screen.getByRole('switch', { name: 'Group single post stores by SA' }))
    expect(names()).toHaveLength(4)
    vi.restoreAllMocks()
  })

  it('SA keys that could not be loaded: flat list, a small notice, no switch', () => {
    render(<HardCopiesSection {...base} saGroupsError />)
    expect(screen.getByRole('status')).toHaveTextContent('SA headings could not be loaded')
    expect(screen.queryByRole('switch')).toBeNull()
    expect(names()).toEqual(['Plain Site', 'Mcd Bataan', 'Mcd Aklan', 'PS Cebu'])
  })

  it('totals, the CSV and the plain table do not change: counts stay per detachment', () => {
    render(<HardCopiesSection {...base} />)
    const foot = screen.getAllByRole('row').at(-1)!
    expect(within(foot).getAllByRole('cell')[1]).toHaveTextContent('48') // 30 + 5 + 9 + 4
    expect(h.csv?.rows.map((r) => r.detachmentName)).toEqual(['Plain Site', 'Mcd Bataan', 'Mcd Aklan', 'PS Cebu'])
  })

  it('sorting by name orders groups and flat rows together', async () => {
    const user = userEvent.setup()
    render(<HardCopiesSection {...base} />)
    await user.click(screen.getByRole('button', { name: /^Detachment/ }))
    expect(names()).toEqual(['McDonalds · Xena2 stores', 'Plain Site', 'Planet Sports · Yan1 store'])
  })

  it('pages count top-level rows only', async () => {
    const user = userEvent.setup()
    const flat = Array.from({ length: 15 }, (_, i) => det(100 + i, `Flat ${String(i).padStart(2, '0')}`, [100 - i, 0, 0, 0]))
    const stores = [det(200, 'Chain A', [3, 0, 0, 0]), det(201, 'Chain B', [2, 0, 0, 0]), det(202, 'Chain C', [1, 0, 0, 0])]
    const groups: SaGroupMap = Object.fromEntries(stores.map((s) => [s.detachmentId, { key: 'sa:c:x', label: 'Chain · Xena' }]))
    render(<HardCopiesSection {...base} detachments={[...flat, ...stores]} saGroups={groups} />)
    expect(bodyRows()).toHaveLength(15) // 16 top-level rows, page size 15: the group (6) is on page 2
    await user.click(screen.getByRole('button', { name: /next/i }))
    expect(names()).toEqual(['Chain · Xena3 stores'])
    await user.click(screen.getByRole('button', { name: /^Chain · Xena/ }))
    expect(names()).toEqual(['Chain · Xena3 stores', 'Chain A', 'Chain B', 'Chain C'])
  })
})

// The OTHER table's switch moves this one (one shared preference). The page only restarts when that changes what this card shows.
describe('HardCopiesSection follows the other table\'s SA switch', () => {
  function Other() {
    const [on, set] = useSaGroupingPref()
    return <button type="button" onClick={() => set(!on)}>{`other ${on ? 'on' : 'off'}`}</button>
  }
  const flipOther = async () => { await act(async () => { screen.getByRole('button', { name: 'other on' }).click() }) }
  const copypage = () => new URLSearchParams(window.location.search).get('copypage')

  it('By detachment with groups: the page and ?copypage restart at 1', async () => {
    window.history.replaceState(null, '', `${EF}?copypage=3`)
    render(<><HardCopiesSection {...base} page={3} /><Other /></>)
    await flipOther()
    expect(copypage()).toBeNull()
  })

  it('another view (grouping does not change it): the page and ?copypage are kept', async () => {
    window.history.replaceState(null, '', `${EF}?copyview=overdue&copypage=3`)
    render(<><HardCopiesSection {...base} view="overdue" lists={{ overdue: [], supervisors: [] }} page={3} /><Other /></>)
    await flipOther()
    expect(copypage()).toBe('3')
  })

  it('By detachment but no store belongs to an SA group: the page and ?copypage are kept', async () => {
    window.history.replaceState(null, '', `${EF}?copypage=3`)
    render(<><HardCopiesSection {...base} saGroups={{}} page={3} /><Other /></>)
    await flipOther()
    expect(copypage()).toBe('3')
  })
})
