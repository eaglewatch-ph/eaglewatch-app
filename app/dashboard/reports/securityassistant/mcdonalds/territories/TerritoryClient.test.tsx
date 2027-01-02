import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { TerritoryMapProps } from './TerritoryMapView'
import { PLANET_SPORTS_TERRITORY_CLIENT } from '@/lib/sa-territories/clients'
import type { ClassifiedStore, StoreAssignee, StoreFacts, TerritoryPageData, TerritoryRollup, TerritorySa, TerritoryStore } from '@/lib/sa-territories/types'
import type { StoreRollup } from '@/lib/store-shifts/manpower-rollup'

// A tiny stand-in for Next's URL sync: replaceState/pushState update the query and re-render useSearchParams users.
const PATH = '/dashboard/reports/securityassistant/mcdonalds/territories'
const url = vi.hoisted(() => ({ query: '', listeners: new Set<() => void>() }))
const push = vi.fn()
const replace = vi.fn()
vi.mock('next/navigation', async () => {
  const React = await import('react')
  return {
    useRouter: () => ({ push, replace }),
    usePathname: () => PATH,
    useSearchParams: () => {
      const q = React.useSyncExternalStore(
        (cb) => { url.listeners.add(cb); return () => url.listeners.delete(cb) },
        () => url.query,
        () => url.query,
      )
      return new URLSearchParams(q)
    },
  }
})
function setUrl(query: string) {
  url.query = query
  url.listeners.forEach((l) => l())
}
// Next patches the History API so useSearchParams follows a shallow write; the stub does the same.
let currentHref = PATH
function installHistory() {
  const sync = (_s: unknown, _t: string, href?: string | URL | null) => {
    currentHref = String(href ?? PATH)
    setUrl(new URL(currentHref, 'http://localhost').search.slice(1))
  }
  vi.spyOn(window.history, 'replaceState').mockImplementation(sync)
  vi.spyOn(window.history, 'pushState').mockImplementation(sync)
}

let mobile = false
vi.mock('@/lib/use-is-mobile', () => ({ useIsMobile: () => mobile }))

// Leaflet cannot run in jsdom: a light stub renders the same model as list items with data attributes.
vi.mock('./TerritoryMap.dynamic', () => ({
  default: ({ model, fitKey, focusKey }: TerritoryMapProps) => (
    <div data-testid="territory-map" data-fit-key={fitKey} data-focus={focusKey ?? ''}>
      <ul>
        {model.pins.map((p) => (
          <li key={p.id} data-testid="pin" data-sa-key={p.key} data-km={p.km ?? ''} data-faded={String(p.faded)}>
            {p.name}
          </li>
        ))}
      </ul>
      <p data-testid="polygons">{model.polygons.length}</p>
      <p data-testid="lines">{model.lines.length}</p>
      <p data-testid="homes">{model.homes.map((h) => h.name).join(',')}</p>
    </div>
  ),
}))

import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
// The PNG/CSV file save is the boundary: recorded, never a real download.
const downloads = vi.hoisted(() => ({ download: vi.fn() }))
vi.mock('@/lib/share-or-download', () => downloads)

import TerritoryClient from './TerritoryClient'

let n = 0
const cs = (assignee: StoreAssignee, over: Partial<TerritoryStore> = {}): ClassifiedStore => {
  n += 1
  return {
    assignee,
    store: {
      detachmentId: `d${n}`, name: `Store ${n}`, storeCode: `C${n}`, status: 'operational',
      lat: 14 + n / 10, lng: 121 + n / 20, area: 'Luzon', city: null, storeRegion: null,
      saEmployeeIds: assignee.kind === 'sa' ? [assignee.employeeId] : [],
      needsReview: assignee.kind === 'needs_review',
      needsReviewReason: assignee.kind === 'needs_review' ? 'Two SAs hold this store' : null,
      ...over,
    },
  }
}
const A: StoreAssignee = { kind: 'sa', employeeId: 'a' }
const B: StoreAssignee = { kind: 'sa', employeeId: 'b' }

function data(over: Partial<TerritoryPageData> = {}, sas?: TerritorySa[]): TerritoryPageData {
  return {
    stores: [
      cs(A, { area: 'Luzon' }), cs(A, { area: 'Luzon' }), cs(A, { area: 'NCR' }),
      cs(B, { area: 'NCR' }), cs(B, { area: 'NCR' }),
      cs({ kind: 'unassigned' }, { area: 'Luzon' }),
      cs({ kind: 'needs_review' }, { area: 'NCR' }),
    ],
    sas: sas ?? [
      { employeeId: 'a', name: 'Ana Admin-Visible', employeeType: 'sa', home: { lat: 14, lng: 121, approximate: false } },
      { employeeId: 'b', name: 'Ben Hidden-Home', employeeType: 'sa', home: { lat: 14.2, lng: 121.1, approximate: false } },
    ],
    viewer: { isAdmin: true, ownEmployeeId: null, canSeeHomes: true },
    unmappedCount: 0,
    otherHomes: {},
    ...over,
  }
}

const row = (name: string) => {
  const found = screen.getAllByTestId('stats-row').find((r) => r.textContent?.includes(name))
  if (!found) throw new Error(`no SA row for ${name}`)
  return found
}
const openButton = (name: string) => row(name).querySelector('button[aria-expanded]') as HTMLButtonElement
const count = (name: string) => within(row(name)).getByTestId('store-count').textContent
const eye = (key: string) => screen.getAllByTestId('legend-entry').find((e) => e.getAttribute('data-legend-key') === key)!
const exportItem = (name: string) => {
  fireEvent.keyDown(screen.getByRole('button', { name: 'Export' }), { key: 'Enter' })
  return screen.getByRole('menuitem', { name })
}

const roll = (id: string, over: Partial<StoreRollup> = {}): StoreRollup => ({
  id, name: `Store ${id}`, city: null, region: 'NCR', area: 'NCR', saRefs: [], franchiseOwner: null, relieverRatio: null,
  brand: null, basis: 'window', dayHours: 12, nightHours: null, dayWindow: '07:00-19:00', nightWindow: null,
  windowState: { day: 'complete', night: 'blank' }, hasDayPostIdof: true, hasNightPostIdof: false, authDayToday: 1,
  authNightToday: 0, dayDrift: false, nightDrift: false, netRelieverDs: 0, netRelieverNs: 0, netRelieverTotal: 0,
  authManHoursDay: 0, authManHoursNight: 0, slotsTotal: 2, slotsFilled: 1, vacancies: 1, guards: [], ...over,
})
const loaded = (stores: StoreRollup[], over: Partial<Extract<TerritoryRollup, { ok: true }>> = {}): TerritoryRollup => ({
  ok: true, stores, dq: [], noWindowIds: [], shiftCounts: {}, phonesUnavailable: false, storeGroups: null, ...over,
})

beforeEach(() => {
  push.mockReset()
  replace.mockReset()
  mobile = false
  __resetUrlParamsOptimistic()
  installHistory()
  currentHref = PATH
  setUrl('')
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('TerritoryClient', () => {
  it('region filter changes the stats and the pins', async () => {
    render(<TerritoryClient today="2026-11-12" data={data()} />)
    expect(count('Ana')).toBe('3')
    expect(screen.getAllByTestId('pin')).toHaveLength(7)

    await act(async () => setUrl('region=NCR&group=all'))
    expect(count('Ana')).toBe('1')
    expect(count('Ben')).toBe('2')
    expect(screen.getByTestId('total-row').textContent).toContain('4')
    expect(screen.getAllByTestId('pin')).toHaveLength(4)
  })

  it('the first render reads ?region= from the URL', () => {
    setUrl('region=NCR&group=all')
    render(<TerritoryClient today="2026-11-12" data={data()} />)
    expect((screen.getByLabelText('Region') as HTMLSelectElement).value).toBe('NCR')
    expect(screen.getAllByTestId('pin')).toHaveLength(4)
  })

  it('region select writes ?region= shallow (no navigation), keeps the group, and re-filters at once', () => {
    const grouped = data()
    for (const c of grouped.stores) c.store.storeRegion = 'NORTH'
    setUrl('group=NORTH')
    render(<TerritoryClient today="2026-11-12" data={grouped} />)
    fireEvent.change(screen.getByLabelText('Region'), { target: { value: 'NCR' } })
    expect(push).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect(currentHref).toBe(`${PATH}?group=NORTH&region=NCR`)
    expect(screen.getAllByTestId('pin')).toHaveLength(4)
  })

  it('a filter shows its new value at once, before Next catches up with the URL', () => {
    // Next applies a shallow write in a transition: useSearchParams still holds the old query when the click ends.
    vi.spyOn(window.history, 'replaceState').mockImplementation(() => {})
    render(<TerritoryClient today="2026-11-12" data={data()} />)
    fireEvent.change(screen.getByLabelText('Region'), { target: { value: 'NCR' } })
    expect((screen.getByLabelText('Region') as HTMLSelectElement).value).toBe('NCR')
    expect(screen.getAllByTestId('pin')).toHaveLength(4)
  })

  it('a region change keeps the legend toggles, Shade and Lines', () => {
    render(<TerritoryClient today="2026-11-12" data={data()} />)
    const legendB = () => eye('b')
    fireEvent.click(legendB())
    fireEvent.click(screen.getByLabelText('Shade territories'))
    fireEvent.change(screen.getByLabelText('Region'), { target: { value: 'NCR' } })
    expect(legendB().getAttribute('aria-pressed')).toBe('false')
    expect((screen.getByLabelText('Shade territories') as HTMLInputElement).checked).toBe(true)
    expect(screen.getAllByTestId('pin').filter((p) => p.getAttribute('data-sa-key') === 'b')).toHaveLength(0)
  })

  it('drops an SA with no stores in the filter from the stats table and the SA count', () => {
    const d = data()
    d.sas.push({ employeeId: 'z', name: 'Zed No-Stores', employeeType: 'sa', home: null })
    render(<TerritoryClient today="2026-11-12" data={d} />)
    const statsRows = () => within(screen.getByTestId('territory-stats')).queryAllByTestId('stats-row').map((r) => r.getAttribute('data-sa-key'))
    expect(statsRows()).not.toContain('z')
    expect(screen.getByTestId('territory-summary').textContent).toContain('2 SAs')
    // Ana covers Luzon and NCR stores, Ben only NCR: a Luzon filter drops Ben's row and the count.
    fireEvent.change(screen.getByLabelText('Region'), { target: { value: 'Luzon' } })
    expect(statsRows()).toContain('a')
    expect(statsRows()).not.toContain('b')
    expect(screen.getByTestId('territory-summary').textContent).toContain('1 SAs')
  })

  // A drill into a region held only by stores outside territories would otherwise show, and print, every region.
  it('offers a region only the roll-up stores have, and filters to it', async () => {
    const d = data()
    const rolls = [...d.stores.map((c) => roll(c.store.detachmentId)), roll('outside', { area: 'Visayas' })]
    setUrl('region=Visayas')
    await act(async () => {
      render(<TerritoryClient today="2026-11-12" data={d} rollup={Promise.resolve(loaded(rolls))} />)
    })
    expect((screen.getByLabelText('Region') as HTMLSelectElement).value).toBe('Visayas')
    expect(screen.getByTestId('total-row').textContent).toContain('Total: 1 stores')
  })

  // Issue 837: such a store has no group, so "No group" must count it and must work as a filter.
  it('counts a store only the roll-up has under No group, and filters to it', async () => {
    const d = data()
    for (const c of d.stores) c.store.storeRegion = 'NORTH'
    const rolls = [...d.stores.map((c) => roll(c.store.detachmentId)), roll('outside')]
    setUrl('group=none')
    await act(async () => {
      render(<TerritoryClient today="2026-11-12" data={d} rollup={Promise.resolve(loaded(rolls))} />)
    })
    const select = screen.getByLabelText('McDo group') as HTMLSelectElement
    expect([...select.options].map((o) => o.textContent)).toEqual(['All groups (8)', 'NORTH (7)', 'No group (1)'])
    expect(select.value).toBe('none')
    expect(screen.getByTestId('total-row').textContent).toContain('Total: 1 stores')
  })

  it('offers the McDo group select only when stores carry a group', () => {
    const { rerender } = render(<TerritoryClient today="2026-11-12" data={data()} />)
    expect(screen.queryByLabelText('McDo group')).toBeNull()
    const grouped = data()
    grouped.stores[0].store.storeRegion = 'NORTH'
    rerender(<TerritoryClient today="2026-11-12" data={grouped} />)
    fireEvent.change(screen.getByLabelText('McDo group'), { target: { value: 'NORTH' } })
    expect(currentHref).toContain('group=NORTH')
    expect(push).not.toHaveBeenCalled()
  })

  it('Planet Sports config: no McDo group facet even when a store carries a group, and a stray ?group= is ignored', () => {
    const grouped = data()
    grouped.stores[0].store.storeRegion = 'NORTH'
    setUrl('group=NORTH')
    render(<TerritoryClient today="2026-11-12" data={grouped} client={PLANET_SPORTS_TERRITORY_CLIENT} />)
    expect(screen.queryByLabelText('McDo group')).toBeNull()
    expect(screen.getByTestId('territory-summary').textContent).toContain('2 SAs')
  })

  it('non-admin viewer: another SA with no visible home shows no km anywhere', () => {
    const sas: TerritorySa[] = [
      { employeeId: 'a', name: 'Ana Own', employeeType: 'sa', home: { lat: 14, lng: 121, approximate: false } },
      { employeeId: 'b', name: 'Ben Other', employeeType: 'sa', home: null },
    ]
    render(
      <TerritoryClient today="2026-11-12"
        data={data({ viewer: { isAdmin: false, ownEmployeeId: 'a', canSeeHomes: true } }, sas)}
      />,
    )
    const ben = row('Ben')
    expect(within(ben).getByTestId('avg-km').textContent).toBe('—')
    expect(within(ben).getByTestId('max-km').textContent).toBe('—')
    expect(within(row('Ana')).getByTestId('avg-km').textContent).toMatch(/km$/)
    for (const pin of screen.getAllByTestId('pin').filter((p) => p.getAttribute('data-sa-key') === 'b')) {
      expect(pin.getAttribute('data-km')).toBe('')
    }
    expect(screen.getByTestId('homes').textContent).toBe('Ana Own')
  })

  it("eye click hides that SA's pins and toggles aria-pressed; Show all restores", () => {
    render(<TerritoryClient today="2026-11-12" data={data()} />)
    const legendA = eye('a')
    expect(legendA.getAttribute('aria-pressed')).toBe('true')
    expect(count('Ana')).toBe('3')
    expect(screen.getAllByTestId('pin').filter((p) => p.getAttribute('data-sa-key') === 'a')).toHaveLength(3)

    fireEvent.click(legendA)
    expect(legendA.getAttribute('aria-pressed')).toBe('false')
    expect(screen.getAllByTestId('pin').filter((p) => p.getAttribute('data-sa-key') === 'a')).toHaveLength(0)
    expect(screen.getAllByTestId('pin').filter((p) => p.getAttribute('data-sa-key') === 'b')).toHaveLength(2)

    fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
    expect(screen.getAllByTestId('pin')).toHaveLength(7)
  })

  it('stats row click focuses that SA on the map and clicking again clears it', () => {
    render(<TerritoryClient today="2026-11-12" data={data()} />)
    const btn = openButton('Ana')
    fireEvent.click(btn)
    expect(screen.getByTestId('territory-map').getAttribute('data-focus')).toBe('a')
    expect(screen.getAllByTestId('pin').filter((p) => p.getAttribute('data-faded') === 'true')).toHaveLength(4)
    fireEvent.click(btn)
    expect(screen.getByTestId('territory-map').getAttribute('data-focus')).toBe('')
  })

  it('Shade territories and Show lines are client-only toggles (no navigation)', () => {
    const d = data()
    d.stores[0].store.lng = 121.9 // off the line the made-up stores sit on: three stores in a row enclose no area
    render(<TerritoryClient today="2026-11-12" data={d} />)
    expect(screen.getByTestId('polygons').textContent).toBe('0')
    expect(screen.getByTestId('lines').textContent).toBe('0')
    fireEvent.click(screen.getByLabelText('Shade territories'))
    fireEvent.click(screen.getByLabelText('Show lines'))
    expect(screen.getByTestId('polygons').textContent).toBe('1') // only Ana has 3 stores
    expect(Number(screen.getByTestId('lines').textContent)).toBe(5)
    expect(push).not.toHaveBeenCalled()
  })

  it('lists needs-review stores with their reason and shows the help text', () => {
    render(<TerritoryClient today="2026-11-12" data={data()} />)
    expect(within(screen.getByTestId('needs-review-list')).getByText('Two SAs hold this store')).toBeTruthy()
    expect(screen.getByText(/Luzon = the owner/)).toBeTruthy()
    expect(screen.getAllByText(/straight-line from each SA/).length).toBeGreaterThan(0)
  })

  it('phone: the eyes stay in the list and "Open in Manpower" jumps to the phone card', () => {
    mobile = true
    render(<TerritoryClient today="2026-11-12" data={data()} />)
    expect(screen.getAllByTestId('legend-entry').length).toBeGreaterThan(0)
    fireEvent.click(openButton('Ben'))
    const store = within(row('Ben')).getAllByTestId('store-row')[0]
    fireEvent.click(within(store).getByRole('button'))
    expect(within(store).getByRole('link', { name: 'Open in Manpower' }).getAttribute('href'))
      .toBe(`/dashboard/reports/securityassistant/mcdonalds/manpower#store-${store.getAttribute('data-store-id')}-m`)
  })
})

describe('?sa= from a Dashboard link', () => {
  const map = () => screen.getByTestId('territory-map')
  const openRows = () => screen.queryAllByRole('button', { expanded: true }).filter((b) => b.closest('[data-sa-key]'))
  const notice = () => screen.queryByText(/No single SA named/)

  it('opens the SA it names, whatever the case and spacing, with a store filter in the same link still applied', () => {
    setUrl('sa=ben++HIDDEN-home&region=NCR')
    render(<TerritoryClient data={data()} today="2027-01-02" />)
    expect(openRows()).toEqual([openButton('Ben Hidden-Home')])
    expect(map().getAttribute('data-focus')).toBe('b')
    expect(count('Ben Hidden-Home')).toBe('2')
    expect(notice()).toBeNull()
  })

  // Without the line, a link whose filters drop the SA shows a list with no sign of why their row is missing.
  it('says so when the filters in the link leave the named SA no store', () => {
    setUrl('sa=Ben+Hidden-Home&region=Luzon')
    render(<TerritoryClient data={data()} today="2027-01-02" />)
    expect(screen.getByText('Ben Hidden-Home has no store in this view.')).toBeTruthy()
    expect(openRows()).toEqual([])
  })

  it('none opens the Unassigned row', () => {
    setUrl('sa=none')
    render(<TerritoryClient data={data()} today="2027-01-02" />)
    expect(openRows().map((b) => b.closest('[data-sa-key]')?.getAttribute('data-sa-key'))).toEqual(['unassigned'])
    expect(map().getAttribute('data-focus')).toBe('unassigned')
  })

  it.each([
    ['nobody by that name', 'Zed Nobody', undefined],
    [
      'two SAs share the name',
      'Ana Twin',
      [
        { employeeId: 'a', name: 'Ana Twin', employeeType: 'sa', home: null },
        { employeeId: 'b', name: 'Ana Twin', employeeType: 'sa', home: null },
      ],
    ],
  ])('%s: the plain list and a notice, no row opened', (_case, name, sas) => {
    setUrl(new URLSearchParams({ sa: name }).toString())
    // The viewer's own row must not open in its place.
    render(<TerritoryClient data={data({ viewer: { isAdmin: false, ownEmployeeId: 'a', canSeeHomes: true } }, sas)} today="2027-01-02" />)
    expect(notice()?.textContent).toBe(`No single SA named "${name}".`)
    expect(openRows()).toEqual([])
    expect(map().getAttribute('data-focus')).toBe('')
    expect(screen.getAllByTestId('pin')).toHaveLength(7)
  })

  it('opening another row takes sa out of the address and keeps that row open; Back and Forward are followed', async () => {
    setUrl('sa=Ben+Hidden-Home')
    render(<TerritoryClient data={data()} today="2027-01-02" />)
    fireEvent.click(openButton('Ana Admin-Visible'))
    expect(url.query).toBe('')
    expect(openRows()).toEqual([openButton('Ana Admin-Visible')])

    await act(async () => setUrl('sa=Ben+Hidden-Home'))
    expect(openRows()).toEqual([openButton('Ben Hidden-Home')])
    await act(async () => setUrl('sa=Zed'))
    expect(openRows()).toEqual([])
    expect(notice()).not.toBeNull()
  })

  it.each<[string, () => void]>([
    ['closing the row', () => fireEvent.click(openButton('Ben Hidden-Home'))],
    ['a filter choice', () => fireEvent.change(screen.getByRole('combobox', { name: 'Region' }), { target: { value: 'NCR' } })],
  ])('%s takes sa out of the address', (_case, act_) => {
    setUrl('sa=Ben+Hidden-Home')
    render(<TerritoryClient data={data()} today="2027-01-02" />)
    act_()
    expect(url.query).not.toContain('sa=')
    expect(openRows()).toEqual([])
  })
})

describe('hours and guards', () => {
  const withRolls = (d: TerritoryPageData, over: Partial<StoreRollup> = {}) => d.stores.map((c) => roll(c.store.detachmentId, over))
  const openStore = (sa: string) => {
    fireEvent.click(openButton(sa))
    const store = within(row(sa)).getAllByTestId('store-row')[0]
    fireEvent.click(within(store).getByRole('button'))
    return within(row(sa)).getAllByTestId('store-row')[0]
  }

  // A failed read shown as 0 unfilled posts would tell the owner there is nothing to fill.
  it('a failed roll-up says so and shows "unavailable", never 0, with the map and SA list still working', async () => {
    await act(async () => {
      render(<TerritoryClient today="2026-11-12" data={data()} rollup={Promise.resolve({ ok: false })} />)
    })
    expect(screen.getByRole('alert').textContent).toBe('Hours and guards could not load. Refresh the page to try again.')
    fireEvent.click(openButton('Ana'))
    expect(row('Ana').textContent).toContain('Unfilled posts (roster)unavailable')
    expect(screen.getByTestId('total-row').textContent).toContain('unfilled posts unavailable')
    expect(screen.getAllByTestId('pin')).toHaveLength(7)
    expect(exportItem('Stores CSV').getAttribute('aria-disabled')).toBe('true')
  })

  // A proposal switch or a save brings a new promise: blanking the figures or closing the store would lose the reader's place.
  it('a new roll-up promise keeps the old numbers and the open store until it arrives', async () => {
    const d = data()
    const first = Promise.resolve(loaded(withRolls(d)))
    let arrive: (r: TerritoryRollup) => void = () => {}
    const second = new Promise<TerritoryRollup>((resolve) => { arrive = resolve })
    const view = await act(async () => render(<TerritoryClient today="2026-11-12" data={d} rollup={first} />))
    openStore('Ana')
    expect(row('Ana').textContent).toContain('1/2')
    await act(async () => view.rerender(<TerritoryClient today="2026-11-12" data={d} rollup={second} />))
    expect(row('Ana').textContent).toContain('1/2')
    expect(screen.queryByText('Loading numbers')).toBeNull()
    expect(within(row('Ana')).getByRole('link', { name: 'Open in Manpower' })).toBeTruthy()
    await act(async () => arrive(loaded(withRolls(d, { slotsFilled: 2, vacancies: 0 }))))
    expect(row('Ana').textContent).toContain('2/2')
    expect(within(row('Ana')).getByRole('link', { name: 'Open in Manpower' })).toBeTruthy()
  })

  // A failed phone read must not read as "this guard has no number".
  it('says phones could not be loaded on an opened store, with no tel: link', async () => {
    const d = data()
    const rolls = withRolls(d, { guards: [{ name: 'Sample Guard', phone: null }] })
    await act(async () => {
      render(<TerritoryClient today="2026-11-12" data={d} rollup={Promise.resolve(loaded(rolls, { phonesUnavailable: true }))} />)
    })
    const store = openStore('Ana')
    expect(store.textContent).toContain('Phone numbers could not be loaded')
    expect(store.querySelector('a[href^="tel:"]')).toBeNull()
  })

  // "Only stores with a problem" lists a store on these items: without them nothing on screen says why.
  it('an opened store says what is wrong with it, outside an SA row too', async () => {
    const d = data({ stores: [cs({ kind: 'unassigned' })] })
    const detId = d.stores[0].store.detachmentId
    const dq = [{ detId, store: 'Sample', region: 'NCR', shift: 'day' as const, kind: 'hours_drift' as const, detail: 'Sample hours mismatch', saRefs: [] }]
    await act(async () => {
      render(<TerritoryClient today="2026-11-12" data={d} rollup={Promise.resolve(loaded(withRolls(d), { dq }))} />)
    })
    fireEvent.click(screen.getByRole('button', { name: 'All stores' }))
    const store = screen.getByTestId('store-row')
    fireEvent.click(within(store).getByRole('button'))
    expect(store.textContent).toContain('Sample hours mismatch')
  })

  // Links into pages the viewer has no section for would land them on a refusal.
  it.each([false, true])('SA profile and Past SAs links follow the viewer\'s permissions (%s)', async (allowed) => {
    const d = data()
    await act(async () => {
      render(
        <TerritoryClient today="2026-11-12" data={d} rollup={Promise.resolve(loaded(withRolls(d)))}
          canViewEmployees={allowed} canViewDetachments={allowed} />,
      )
    })
    openStore('Ana')
    expect(within(row('Ana')).queryByRole('link', { name: 'SA profile' }) !== null).toBe(allowed)
    expect(within(row('Ana')).queryByRole('link', { name: 'Past SAs' }) !== null).toBe(allowed)
    expect(row('Ana').querySelector('a[href^="/dashboard/admin/human-resources"]') !== null).toBe(allowed)
  })
})

// jsdom's Blob has no text().
const blobText = (blob: Blob) =>
  new Promise<string>((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.readAsText(blob)
  })

describe('Stores CSV', () => {
  // The roll-up lists every supervisor of a store: printed as is, the file names people the screen does not call its SA.
  it("names the SA the screen shows, never the roll-up's other supervisors", async () => {
    const d = data({ stores: [cs(A), cs({ kind: 'unassigned' })] })
    const [held, free] = d.stores.map((c) => c.store.detachmentId)
    const supervisor = { name: 'Vic Supervisor', employeeId: 'v' }
    const rolls = [
      roll(held, { saRefs: [{ name: 'Ana Admin-Visible', employeeId: 'a' }, supervisor] }),
      roll(free, { saRefs: [supervisor] }),
      roll('outside', { saRefs: [{ name: 'Oto Outside', employeeId: 'o' }] }),
      roll('saved', { saRefs: [{ name: 'Sol Saved', employeeId: null }] }),
    ]
    downloads.download.mockReset()
    await act(async () => {
      render(<TerritoryClient today="2026-11-12" data={d} rollup={Promise.resolve(loaded(rolls))} />)
    })
    fireEvent.click(exportItem('Stores CSV'))
    const text = await blobText(downloads.download.mock.calls[0][0] as Blob)
    const cells = text.trim().split(/\r?\n/).slice(1).map((line) => line.replaceAll('"', '').split(','))
    expect(Object.fromEntries(cells.map((c) => [c[0], c[3]]))).toEqual({
      [`Store ${held}`]: 'Ana Admin-Visible',
      [`Store ${free}`]: '',
      'Store outside': '',
      'Store saved': 'Saved name: Sol Saved',
    })
  })

  // A file that silently leaves a listed store out is read as the whole list.
  it('turns the stores files off when the loaded roll-up lacks a listed store', async () => {
    const d = data()
    const rolls = d.stores.slice(1).map((c) => roll(c.store.detachmentId))
    await act(async () => {
      render(<TerritoryClient today="2026-11-12" data={d} rollup={Promise.resolve(loaded(rolls))} />)
    })
    expect(exportItem('Stores CSV').getAttribute('aria-disabled')).toBe('true')
    expect(screen.queryByRole('menuitem', { name: 'PDF' })?.getAttribute('href')).toBeFalsy()
    expect(screen.getByText('Stores CSV and PDF are off: hours and guards could not load')).toBeTruthy()
  })
})

describe('Export PNG', () => {
  const fakeCtx = () => {
    const calls: string[] = []
    const ctx = new Proxy({} as Record<string, unknown>, {
      get: (t, p: string) => (p in t ? t[p] : (...a: unknown[]) => { calls.push(`${p}:${typeof a[0] === 'string' ? a[0] : ''}`) }),
      set: (t, p: string, v) => { t[p] = v; return true },
    })
    return { ctx, calls }
  }

  it('titles the Planet Sports map as Planet Sports, never McDonald\'s', () => {
    const { ctx, calls } = fakeCtx()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => cb(new Blob(['png'], { type: 'image/png' })))
    render(<TerritoryClient today="2026-11-12" data={data()} client={PLANET_SPORTS_TERRITORY_CLIENT} />)
    fireEvent.click(exportItem('Map PNG'))
    expect(calls).toContain('fillText:Planet Sports territories')
    expect(calls.some((c) => c.includes("McDonald's"))).toBe(false)
  })

  it('Planet Sports: no Region 3 sentence, still the straight-line note; its export file names the client and has no group part', () => {
    const { ctx } = fakeCtx()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => cb(new Blob(['png'], { type: 'image/png' })))
    downloads.download.mockReset()
    render(<TerritoryClient today="2026-11-12" data={data()} client={PLANET_SPORTS_TERRITORY_CLIENT} />)
    expect(screen.queryByText(/Region 3/)).toBeNull()
    expect(screen.getAllByText(/straight-line from each SA/).length).toBeGreaterThan(0)
    fireEvent.click(exportItem('Map PNG'))
    expect(downloads.download.mock.calls[0][1]).toBe('planet-sports-territories-region-all-2026-11-12.png')
  })

  it('draws the shown map onto a plain canvas and downloads <name>-<PHT date>.png', () => {
    const { ctx, calls } = fakeCtx()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D)
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => cb(new Blob(['png'], { type: 'image/png' })))
    downloads.download.mockReset()
    render(<TerritoryClient today="2026-11-12" data={data()} />)
    const button = exportItem('Map PNG')
    expect(button.getAttribute('title')).toContain('Map tiles and SA homes are not included')
    fireEvent.click(button)
    expect(toBlob).toHaveBeenCalledWith(expect.any(Function), 'image/png')
    expect(downloads.download).toHaveBeenCalledTimes(1)
    expect(downloads.download.mock.calls[0][1]).toBe('territories-region-all-group-all-2026-11-12.png')
    // The pins of the shown map were drawn (7 pins in this fixture).
    expect(calls.filter((c) => c.startsWith('arc')).length).toBeGreaterThanOrEqual(7)
    // No SA home square (the plot frame is the only strokeRect): the file must not carry home locations.
    expect(calls.filter((c) => c.startsWith('strokeRect'))).toHaveLength(1)
  })

  it('names the file with the region filter and shows fixed text when the canvas is unavailable', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
    downloads.download.mockReset()
    setUrl('region=NCR&group=all')
    render(<TerritoryClient today="2026-11-12" data={data()} />)
    fireEvent.click(exportItem('Map PNG'))
    expect(downloads.download).not.toHaveBeenCalled()
    expect(screen.getByTestId('png-error').textContent).toBe('Could not create the picture. Try again.')
  })
})

describe('last inspection and sound-offs', () => {
  const idsOf = (d: TerritoryPageData, sa: string) =>
    d.stores.filter((c) => c.assignee.kind === 'sa' && c.assignee.employeeId === sa).map((c) => c.store.detachmentId)
  const facts = (storeIds: string[], over: Partial<StoreFacts> = {}): StoreFacts => ({
    scope: 'all',
    storeIds,
    lastInspection: { ok: true, storeIds, byStore: Object.fromEntries(storeIds.map((id) => [id, '2027-01-01T01:00:00+00:00'])) },
    soundoffsToday: { ok: true, byStore: {} },
    ...over,
  })
  const openFirstStore = (sa: string) => {
    if (openButton(sa).getAttribute('aria-expanded') !== 'true') fireEvent.click(openButton(sa))
    fireEvent.click(within(within(row(sa)).getAllByTestId('store-row')[0]).getByRole('button'))
    return within(row(sa)).getAllByTestId('store-row')[0]
  }
  const show = async (d: TerritoryPageData, f: StoreFacts) => {
    await act(async () => {
      render(<TerritoryClient today="2027-01-02" data={d} storeFacts={Promise.resolve(f)} />)
    })
  }
  const asSa = () => data({ viewer: { isAdmin: false, ownEmployeeId: 'a', canSeeHomes: true } })

  it('an admin sees the date and "None yet" for a store with no sound-off today', async () => {
    const d = data()
    await show(d, facts(d.stores.map((c) => c.store.detachmentId)))
    const store = openFirstStore('Ana')
    expect(store.textContent).toContain('Last inspection')
    expect(store.querySelector('time')?.getAttribute('dateTime')).toBe('2027-01-01')
    expect(store.textContent).toContain('Sound-offs todayNone yet')
  })

  // Another SA's store would read "never inspected" to someone who may not read those inspections.
  it("an SA sees their own store's rows and neither row on another SA's store", async () => {
    const d = asSa()
    await show(d, facts(idsOf(d, 'a'), { scope: 'own', lastInspection: { ok: true, storeIds: idsOf(d, 'a'), byStore: {} } }))
    expect(openFirstStore('Ana').textContent).toContain('Your last inspectionYou have none on record')
    const other = openFirstStore('Ben')
    expect(other.textContent).not.toContain('inspection')
    expect(other.textContent).not.toContain('Sound-offs today')
  })

  // A failed read shown as "None on record" or "None yet" would report a visit or a sound-off as missing.
  it('a failed read says "unavailable", never none', async () => {
    const d = data()
    await show(d, facts(d.stores.map((c) => c.store.detachmentId), { lastInspection: { ok: false }, soundoffsToday: { ok: false } }))
    const store = openFirstStore('Ana')
    expect(store.textContent).toContain('Last inspectionunavailable')
    expect(store.textContent).toContain('Sound-offs todayunavailable')
  })

  // The facts are read for the territories list only: on a store just the roll-up knows, "unavailable" reports a failed
  // read that never happened.
  it('an admin gets no fact rows on a store that is not in territories', async () => {
    const d = data()
    const ids = d.stores.map((c) => c.store.detachmentId)
    const rolls = [...ids.map((id) => roll(id)), roll('outside')]
    await act(async () => {
      render(
        <TerritoryClient today="2027-01-02" data={d} rollup={Promise.resolve(loaded(rolls))} storeFacts={Promise.resolve(facts(ids))} />,
      )
    })
    const group = screen.getAllByTestId('group-row').find((r) => r.textContent?.includes('Not in territories'))!
    fireEvent.click(group.querySelector('button[aria-expanded]')!)
    const store = within(group).getByTestId('store-row')
    fireEvent.click(within(store).getByRole('button'))
    expect(store.textContent).toContain('Store group')
    expect(store.textContent).not.toContain('inspection')
    expect(store.textContent).not.toContain('Sound-offs today')
  })

  // The inspection read can answer fewer stores than were asked: that gap must not hide the sound-off count.
  it('a store the inspection read skipped still shows its sound-offs', async () => {
    const d = data()
    const ids = d.stores.map((c) => c.store.detachmentId)
    await show(d, facts(ids, {
      lastInspection: { ok: true, storeIds: [], byStore: {} },
      soundoffsToday: { ok: true, byStore: Object.fromEntries(ids.map((id) => [id, 2])) },
    }))
    const store = openFirstStore('Ana')
    expect(store.textContent).toContain('Last inspectionunavailable')
    expect(store.textContent).toContain('Sound-offs today2')
  })
})
