import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))

import DemandTable, { GROUPS } from '../DemandTable'
import type { ClusterRow, SectionTotal } from '@/lib/demand/types'

// Every numeric cell reads as 0; a row overrides what it needs.
function row(key: string, label: string, extra: Partial<ClusterRow> = {}): ClusterRow {
  return {
    cluster: { key, label, detachmentIds: [`d-${key}`], clientNames: [], area: 'NCR', workRestRatio: '4:1', saEmployeeId: null },
    ...new Proxy({}, { get: () => 0 }),
    memberRows: undefined,
    ...extra,
  } as unknown as ClusterRow
}
const zeroTotal = new Proxy({}, { get: () => 0 }) as unknown as SectionTotal

function renderTable(ncrRows: ClusterRow[], initialExpanded: React.ComponentProps<typeof DemandTable>["initialExpanded"] = []) {
  return render(
    <DemandTable
      ncrRows={ncrRows} luzonRows={[]} visayasRows={[]} mindanaoRows={[]}
      ncrTotal={zeroTotal} luzonTotal={zeroTotal} visayasTotal={zeroTotal} mindanaoTotal={zeroTotal} grandTotal={zeroTotal}
      citiesByDetachmentId={{}} initialExpanded={initialExpanded} userId="u-1"
    />,
  )
}

beforeEach(() => localStorage.clear())
afterEach(cleanup)

describe('DemandTable', () => {
  it('two hidden rows: the note says 2 (a stale hidden key is not counted) and Show all brings both back', async () => {
    localStorage.setItem('ew-demand-hidden-rows:u-1', JSON.stringify(['k1', 'k2', 'k-gone']))
    renderTable([row('k1', 'Alpha'), row('k2', 'Bravo'), row('k3', 'Charlie')])
    const note = await screen.findByRole('status')
    expect(note.textContent).toMatch(/2 rows hidden on this computer\. Totals still count them\./)
    expect(screen.queryByText('Alpha')).toBeNull()
    expect(screen.getByText('Charlie')).toBeTruthy()

    await userEvent.click(within(note).getByRole('button', { name: 'Show all' }))
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByText('Alpha')).toBeTruthy()
    expect(screen.getByText('Bravo')).toBeTruthy()
    expect(JSON.parse(localStorage.getItem('ew-demand-hidden-rows:u-1') ?? 'null')).toEqual([])
  })

  it('#2678: Enter on the focused per-site split figure opens it, and Escape closes it', async () => {
    const pooled = row('k1', 'Cyber Park', {
      regular_ds_count: 16,
      pool_split: [{ id: 'a', name: 'Cyber Park', ds: 8, ns: 8 }, { id: 'b', name: 'Cyber Park ADHOC', ds: 8, ns: 8 }],
    })
    renderTable([pooled])
    // Default view (nothing expanded): the Required Manpower banner is a real button, so the keyboard alone reaches the split.
    const banner = screen.getByRole('button', { name: /Required\s+Manpower/ })
    expect(banner.getAttribute('aria-expanded')).toBe('false')
    banner.focus()
    await userEvent.keyboard('{Enter}')
    expect(banner.getAttribute('aria-expanded')).toBe('true')
    const figure = screen.getByRole('button', { name: '16, DS per-site split' })
    figure.focus()
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByText(/Cyber Park 8\/8 \+ Cyber Park ADHOC 8\/8/)).toBeTruthy()
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByText(/Cyber Park 8\/8/)).toBeNull())
  })
})

// Below md the page mounts the cards instead of the grid (DemandCards); jsdom has no layout, so say which width it is.
function phone() {
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
}

describe('DemandTable on a phone (cards)', () => {
  beforeEach(phone)
  afterEach(() => vi.unstubAllGlobals())

  it('Details lists every grid number of the row with its grid label (a number dropped on phones would fail here)', async () => {
    // Every column the grid can show gets its own distinct number, taken from GROUPS itself, so a column added there is covered too.
    const nums: Record<string, number> = {}
    let n = 100
    for (const g of GROUPS) for (const c of [g.collapsed, ...g.expanded]) if (c.sortKey && !(c.sortKey in nums)) nums[c.sortKey] = ++n
    const fixture = row('k1', 'Alpha', {
      ...nums,
      on_duty_count: 555,
      incoming_count: 6,
      theoretical_mddbdo: 77.5,
      pool_split: [{ id: 'a', name: 'Cyber Park', ds: 8, ns: 8 }, { id: 'b', name: 'Cyber Park ADHOC', ds: 8, ns: 8 }],
    } as unknown as Partial<ClusterRow>)
    renderTable([fixture])

    // Exact name: the totals lines' disclosures read "Details of …".
    const detailsButton = screen.getByRole('button', { name: 'Details' })
    await userEvent.click(detailsButton)
    const shown = new Map<string, string>()
    document.getElementById(detailsButton.getAttribute('aria-controls')!)!.querySelectorAll(':scope > div').forEach((d) => shown.set(d.querySelector('dt')!.textContent!, d.querySelector('dd')!.textContent!))

    let cells = 0
    for (const g of GROUPS) {
      for (const c of g.nonCollapsible ? [g.collapsed] : g.expanded) {
        cells++
        const label = g.nonCollapsible ? g.title : `${g.title} · ${c.label}`
        const want = c.sortKey === 'theoretical_mddbdo' ? '77.5' : c.sortKey === 'lacking_or_dayoff' ? `+${nums[c.sortKey]}` : String(nums[c.sortKey as string])
        expect(shown.get(label), label).toBe(want)
      }
    }
    // The locked columns and the pooled row's per-site split, plus nothing else: 3 locked + every group cell + the split.
    expect(shown.get('City')).toBe('—')
    expect(shown.get('Work-Rest Ratio')).toBe('4:1')
    expect(shown.get('On Duty Guards')).toBe('555 (+6 incoming)')
    expect(shown.get('Per-site split (DS/NS)')).toBe('Cyber Park 8/8 + Cyber Park ADHOC 8/8')
    expect(shown.size).toBe(3 + cells + 1)
  })

  it('the totals Details lists every group total, and the grand total adds the Expired 201 breakdown (a subtotal dropped on phones would fail here)', async () => {
    const nums: Record<string, number> = {}
    let n = 1000
    for (const g of GROUPS) for (const c of [g.collapsed, ...g.expanded]) if (c.sortKey && !(c.sortKey in nums)) nums[c.sortKey] = ++n
    const total = { ...nums, tag_expired_201_nbi: 31, tag_expired_201_police: 32, tag_expired_201_brgy: 33, tag_expired_201_combined: 34 } as unknown as SectionTotal
    render(
      <DemandTable
        ncrRows={[row('k1', 'Alpha')]} luzonRows={[]} visayasRows={[]} mindanaoRows={[]}
        ncrTotal={zeroTotal} luzonTotal={zeroTotal} visayasTotal={zeroTotal} mindanaoTotal={zeroTotal} grandTotal={total}
        citiesByDetachmentId={{}} initialExpanded={[]} userId="u-1"
      />,
    )

    const button = screen.getByRole('button', { name: 'Details of Grand total' })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    await userEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    const panel = document.getElementById(button.getAttribute('aria-controls')!)!
    const shown = new Map<string, string>()
    panel.querySelectorAll(':scope > div').forEach((d) => shown.set(d.querySelector('dt')!.textContent!, d.querySelector('dd')!.textContent!))

    // Every cell the row's Details shows has its total here under the same label (MDDBDO and Lack/DO are formatted, so only their presence is checked).
    for (const g of GROUPS) {
      for (const c of g.nonCollapsible ? [g.collapsed] : g.expanded) {
        const label = g.nonCollapsible ? g.title : `${g.title} · ${c.label}`
        expect(shown.get(label), label).toBeTruthy()
        if (c.sortKey !== 'theoretical_mddbdo' && c.sortKey !== 'lacking_or_dayoff') expect(shown.get(label), label).toBe(String(nums[c.sortKey as string]))
      }
    }
    const breakdown = [...shown.entries()].find(([k]) => k.startsWith('Expired 201 Files'))?.[1]
    expect(breakdown).toContain('NBI: 31')
    expect(breakdown).toContain('Brgy. Clearance: 33')
    // Every region has its own totals Details.
    expect(screen.getAllByRole('button', { name: /^Details of .* subtotal$/ })).toHaveLength(4)
  })

  it('Hide this row in the card menu hides the card and the page note counts it (hide-row unreachable on phones otherwise)', async () => {
    renderTable([row('k1', 'Alpha'), row('k2', 'Bravo')])
    expect(screen.queryByRole('status')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Actions for Alpha' }))
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Hide this row' }))

    expect(screen.queryByText('Alpha')).toBeNull()
    expect(screen.getByText('Bravo')).toBeTruthy()
    expect((await screen.findByRole('status')).textContent).toMatch(/1 row hidden on this computer/)
    expect(JSON.parse(localStorage.getItem('ew-demand-hidden-rows:u-1') ?? 'null')).toEqual(['k1'])
  })
})
