// components/uir-stats/__tests__/CompareTable.test.tsx
/** @vitest-environment jsdom */
//
// A compare column is a NARROWED request: the page's filters plus the one dimension the
// column is. Building that by string concatenation — `${search}&sa=<id>` — appends a
// SECOND `sa` when the page is already filtered by SA, and parseUirStatsParams reads
// `sp.get('sa')`, which returns the FIRST. The column then shows the page filter's
// numbers under a heading naming the pick: silently wrong, and only ever when that
// dimension is already filtered, which is why it survived.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { compareColumnSearch, CompareTable, type Pick } from '../CompareTable'
import { serializeUirStatsParams, parseUirStatsParams, defaultRange, autoGroupBy, type UirStatsParams } from '@/lib/uir-stats/params'
import { UIR_STATUSES, type UirStatsResult } from '@/lib/uir-stats/types'
import type { UirStatsOptions } from '@/lib/uir-stats/options'

const getUirStatsAction = vi.fn()
vi.mock('@/app/dashboard/reports/securityassistant/uir/stats/actions', () => ({
  getUirStatsAction: (...args: unknown[]) => getUirStatsAction(...args),
  getUirStatsRowsAction: vi.fn(),
}))

const TODAY = '2026-09-11'
const range = defaultRange(TODAY)

function params(o: Partial<UirStatsParams> = {}): UirStatsParams {
  return {
    ...range, by: autoGroupBy(range.from, range.to), basis: 'incident', cmp: false,
    status: [...UIR_STATUSES], risk: null, client: null, area: null, city: null, region: null,
    pc: null, det: null, store: null, sa: null, guard: null, reviewer: null, type: null,
    agency: null, ctrl: null, photos: null, gps: null, nosa: null, hour: null, dow: null, tbl: [], ...o,
  }
}

const search = (p: UirStatsParams) => serializeUirStatsParams(p, TODAY).toString()

describe('compareColumnSearch', () => {
  it('replaces a page filter on the same dimension instead of appending a second one', () => {
    const s = compareColumnSearch(search(params({ sa: 'sa-A' })), { kind: 'sa', id: 'sa-B', label: 'B' })
    expect(parseUirStatsParams(new URLSearchParams(s), TODAY).sa).toBe('sa-B')
    expect(new URLSearchParams(s).getAll('sa')).toEqual(['sa-B'])
  })

  it('keeps every other page filter', () => {
    const s = compareColumnSearch(search(params({ client: 'McDonalds', det: 'det-A', risk: ['red'] })), { kind: 'det', id: 'det-B', label: 'B' })
    const p = parseUirStatsParams(new URLSearchParams(s), TODAY)
    expect(p.det).toBe('det-B')
    expect(p.client).toBe('McDonalds')
    expect(p.risk).toEqual(['red'])
  })

  it('adds the dimension when the page has no filter on it', () => {
    const s = compareColumnSearch(search(params()), { kind: 'pc', id: 'PC 9', label: 'PC 9' })
    expect(parseUirStatsParams(new URLSearchParams(s), TODAY).pc).toBe('PC 9')
  })

  it('encodes a value that needs it', () => {
    const s = compareColumnSearch(search(params()), { kind: 'pc', id: 'PC 9 & 10', label: 'x' })
    expect(parseUirStatsParams(new URLSearchParams(s), TODAY).pc).toBe('PC 9 & 10')
  })
})

const result = {
  kpis: { total: 12 },
  sites: [
    { detachment_id: 'det-A', site: 'Alpha', n: 8, guard_days: 10, red_blue: 2, rejected: 1, with_photo: 6, store_side: 1, decided: 7, approved: 6, median_h: 3, weighted: 12, guards: 2, client: 'McDonalds', area: 'NCR', city: 'QC' },
    { detachment_id: 'det-B', site: 'Bravo', n: 4, guard_days: 6, red_blue: 1, rejected: 0, with_photo: 3, store_side: 0, decided: 4, approved: 4, median_h: 2, weighted: 6, guards: 1, client: 'McDonalds', area: 'NCR', city: 'QC' },
  ],
  guard_days: { days: 16, ge2: 2 },
  controllable_by_type: [],
  repeat_issues: [],
} as unknown as UirStatsResult

const options = { clients: [{ id: 'cli-mcdo', name: "McDonald's" }], sas: [{ id: 'sa-A', name: 'Ana' }, { id: 'sa-B', name: 'Ben' }], pcs: [] } as unknown as UirStatsOptions

describe('CompareTable', () => {
  beforeEach(() => {
    // cmdk scrolls its active item into view on mount; jsdom has no such method.
    if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {}
    getUirStatsAction.mockReset()
    getUirStatsAction.mockResolvedValue({ ok: true, data: { current: result, previous: null } })
  })

  it('requests the PICKED SA even when the page is already filtered to another one', async () => {
    render(<CompareTable result={result} params={params({ sa: 'sa-A' })} options={options} today={TODAY} showTable={false} onToggleTable={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: /pick 2–4 to compare/i }))
    fireEvent.click(await screen.findByText('Ben'))
    await waitFor(() => expect(getUirStatsAction).toHaveBeenCalled())
    const [sent] = getUirStatsAction.mock.calls[0] as [string, readonly string[]]
    expect(parseUirStatsParams(new URLSearchParams(sent), TODAY).sa).toBe('sa-B')
  })

  // The benchmark column is compareValues(result) — the PAGE result, carrying every
  // active filter. Labelling it "All clients" while an area or an SA is set claimed a
  // population it was not computing. The header only exists once a column is picked.
  describe('the benchmark column names the population it actually computes', () => {
    async function benchmarkHeader(p: UirStatsParams): Promise<string> {
      const { container } = render(<CompareTable result={result} params={p} options={options} today={TODAY} showTable={false} onToggleTable={() => {}} />)
      fireEvent.click(screen.getAllByRole('button', { name: /pick 2–4 to compare/i })[0])
      fireEvent.click((await screen.findAllByText('Ben'))[0])
      await waitFor(() => expect(container.querySelector('thead')).not.toBeNull())
      const ths = Array.from(container.querySelectorAll('thead th'))
      return ths[ths.length - 1]!.textContent ?? ''
    }

    it('says "All clients" when nothing narrows the view', async () => {
      expect(await benchmarkHeader(params())).toBe('All clients')
    })
    it('names the client when only the client narrows the view', async () => {
      expect(await benchmarkHeader(params({ client: 'cli-mcdo' }))).toBe("All McDonald's")
    })
    it.each([
      ['an area', { area: 'NCR' }],
      ['an SA', { sa: 'sa-A' }],
      ['a risk code', { risk: ['red' as const] }],
      ['a photos flag', { photos: true }],
    ])('says "Current view" once %s narrows it', async (_what, over) => {
      expect(await benchmarkHeader(params(over))).toBe('Current view')
    })
    it('a client PLUS another filter is the current view, not the client average', async () => {
      expect(await benchmarkHeader(params({ client: 'cli-mcdo', area: 'NCR' }))).toBe('Current view')
    })
    it('a non-default DATE RANGE is not a narrowing — the picked columns share it', async () => {
      expect(await benchmarkHeader(params({ from: '2026-01-01', to: '2026-01-31' }))).toBe('All clients')
    })
  })
})

// Type-only guard: the exported Pick shape is what the helper takes.
const _pick: Pick = { kind: 'det', id: 'x', label: 'y' }
void _pick
