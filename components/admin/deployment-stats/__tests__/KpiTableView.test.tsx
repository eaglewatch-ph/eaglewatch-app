// Weekly-import estimates on the Departmental KPIs tab (design 2026-10-30): a value an estimate touches reads ≈,
// a month still awaiting an import renders its app-filled cells italic with a screen-reader note, and a one-line
// footnote explains whichever marks are visible. Exact tables look exactly as before.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/deployment/statistics/kpis',
}))

import { KpiTableView } from '../KpiTableView'
import { buildKpiTable, kpiCsvColumns, kpiCsvRows, type KpiTable } from '@/lib/deployment-stats/kpi-table'
import type { KpiAppMonthly } from '@/lib/deployment-stats/kpi-app-fill'
import { KPI_SHEET_ROWS } from '@/lib/deployment-stats/kpi-sheet-data'
import { APP_DATA_META } from '@/lib/deployment-stats/kpi-rows'

// Speed (PR 4 T22): every render of the real generated sheet is 63 rows x 52 columns, and the tests below run on a
// shared machine where role queries and per-action timers stretch 3-10x. So (1) the helpers walk the DOM directly,
// (2) all but two tests build their table from the slim sheet, and (3) user-event runs without its per-action delay.
// The slim sheet keeps the three rows the fixtures below are about, the row the lens links and the coverage chip hang
// off, and one row per app-readiness label (the scoreboard lists all four). The two full-sheet tests are named "real
// generated sheet": one smoke test of rows x columns, and the "Details" test that counts the real sheet's neighbours.
const SLIM_KEYS = new Set([
  'discipline.suspended',
  'discipline.resigned.total',
  'deployment.beyond_12_hours_duty.total',
  'hr.forwarded_to_predepo', // manual_entry; also the first row of the first section
  'hr.1st_p_o', // records_only
  'hr.lack_pre_orientation.1st_day', // none
  'hr.active_guards', // auto, and carries a coverage chip
])
const SLIM_ROWS = KPI_SHEET_ROWS.filter((r) => SLIM_KEYS.has(r.key))

/** A user with no artificial delay between actions (the default `delay: 0` still yields a macrotask per action). */
const newUser = () => userEvent.setup({ delay: null })

const EXACT: KpiAppMonthly = {
  values: { 'discipline.suspended': { '2026-06': 45, '2026-07': 50 } },
  mtd: {},
  awaitingMonths: {},
  mtdMonth: '2026-08',
  lastElapsedMonth: '2026-07',
}

const WITH_MARKS: KpiAppMonthly = {
  values: { 'discipline.suspended': { '2026-06': 45.4, '2026-07': 50, '2026-08': 12.5 } },
  mtd: {},
  estimated: { 'discipline.suspended': { '2026-06': true } },
  awaitingMonths: { '2026-08': true },
  mtdMonth: '2026-09',
  lastElapsedMonth: '2026-08',
}

const VIEW = { showSources: false, lens: false, catFilter: null } as const

function renderTable(table: KpiTable) {
  render(<KpiTableView table={table} exportedAt="2026-08-18" view={VIEW} />)
}

/** The metric row whose label starts with `label`. Plain DOM walk (same elements as getAllByRole('row'), without an
 *  accessibility pass per element): section headers and group labels have no th[scope="row"], so they never match. */
function rowOf(label: string): HTMLElement {
  const row = Array.from(document.querySelectorAll<HTMLElement>('tbody tr')).find((r) =>
    r.querySelector('th[scope="row"]')?.textContent?.startsWith(label),
  )
  if (!row) throw new Error(`row ${label} not rendered`)
  return row
}

/** The cells of one metric row ("Suspended"), indexed by column key. */
function cellsOf(table: KpiTable, label: string): Record<string, HTMLElement> {
  const tds = Array.from(rowOf(label).querySelectorAll<HTMLElement>('td'))
  if (tds.length !== table.columns.length) throw new Error(`row ${label}: ${tds.length} cells for ${table.columns.length} columns`)
  return Object.fromEntries(table.columns.map((c, i) => [c.key, tds[i]]))
}

const FOOTNOTE_BOTH = '≈ estimate (the roster import gave no dates for some changes) · italic = provisional (still waiting for the next roster import)'

describe('KpiTableView — ≈ and provisional marks', () => {
  it('shows an estimated value as ≈ rounded to a whole number, dotted-underlined, and leaves exact neighbours alone', () => {
    const table = buildKpiTable(SLIM_ROWS, WITH_MARKS)
    renderTable(table)
    const cells = cellsOf(table, 'Suspended')
    expect(cells['2026-06'].textContent).toBe('≈45') // 45.4 -> ≈45
    expect(within(cells['2026-06']).getByText('≈45').className).toContain('decoration-dotted')
    expect(cells['2026-07'].textContent).toBe('50') // exact: no ≈
    expect(cells['2026-06'].getAttribute('title')).toContain('Estimated')
    expect(cells['2026-07'].getAttribute('title')).not.toContain('Estimated')
  })

  it('renders the year total ≈ when a month inside it is, with the unrounded sum rounded once', () => {
    const table = buildKpiTable(SLIM_ROWS, WITH_MARKS)
    renderTable(table)
    // sheet Jan–May 305 + 45.4 + 50 + 12.5 = 412.9 -> ≈413
    expect(cellsOf(table, 'Suspended')['2026-total'].textContent).toContain('≈413')
  })

  it('renders an awaiting month italic with a screen-reader note, and nothing else italic', () => {
    const table = buildKpiTable(SLIM_ROWS, WITH_MARKS)
    renderTable(table)
    const cells = cellsOf(table, 'Suspended')
    expect(cells['2026-08'].className).toContain('italic')
    expect(within(cells['2026-08']).getByText(/provisional — waiting for the next roster import/).className).toContain(
      'sr-only',
    )
    expect(cells['2026-07'].className).not.toContain('italic')
    expect(cells['2026-06'].className).not.toContain('italic')
  })

  it('prints the one-line footnote when both marks are visible', () => {
    renderTable(buildKpiTable(SLIM_ROWS, WITH_MARKS))
    expect(screen.getByText(FOOTNOTE_BOTH)).toBeTruthy()
  })

  it('prints only the part that applies when just one mark is visible', () => {
    renderTable(buildKpiTable(SLIM_ROWS, { ...WITH_MARKS, awaitingMonths: {} }))
    expect(screen.getByText('≈ estimate (the roster import gave no dates for some changes)')).toBeTruthy()
    expect(screen.queryByText(/italic = provisional/)).toBeNull()
  })

  it('shows no footnote and no ≈ for an exact table — it looks exactly as it did', () => {
    const table = buildKpiTable(SLIM_ROWS, EXACT)
    renderTable(table)
    expect(screen.queryByText(/≈ estimate \(the roster import/)).toBeNull()
    expect(screen.queryByText(/italic = provisional/)).toBeNull()
    expect(cellsOf(table, 'Suspended')['2026-06'].textContent).toBe('45')
    expect(document.body.textContent).not.toContain('≈')
  })
})

// ── Tap-reachable explanations (A3), the "Details" disclosure (U15), and 12 px text (U11) ─────────────────────────

// A fixture as of mid-September: Jun is ≈ (an estimate touches it), Aug is awaiting an import (italic), Sep is the
// month-to-date preview, and Beyond-12-hours is a different unit in the app era (its year total splits in two).
const MIXED: KpiAppMonthly = {
  values: {
    'discipline.suspended': { '2026-06': 45.4, '2026-07': 50, '2026-08': 41 },
    'discipline.resigned.total': { '2026-06': 29, '2026-07': 44 },
    'deployment.beyond_12_hours_duty.total': { '2026-05': 917, '2026-06': 1233, '2026-07': 1596 },
  },
  mtd: { 'discipline.suspended': 7.5 },
  estimated: { 'discipline.suspended': { '2026-06': true } },
  awaitingMonths: { '2026-08': true },
  mtdMonth: '2026-09',
  lastElapsedMonth: '2026-08',
}

const SOURCES_VIEW = { showSources: true, lens: false, catFilter: null } as const
const LENS_VIEW = { showSources: false, lens: true, catFilter: null } as const

function renderView(table: KpiTable, view: Parameters<typeof KpiTableView>[0]['view'] = VIEW) {
  render(<KpiTableView table={table} exportedAt="2026-09-15" view={view} />)
}

function suspendedRow(table: KpiTable) {
  return table.sections.flatMap((s) => s.rows).find((r) => r.key === 'discipline.suspended')!
}

describe('KpiTableView — explanations open on a tap, not only on hover', () => {
  const table = buildKpiTable(SLIM_ROWS, MIXED)

  it('an ≈ cell opens its explanation (the fill note and the estimate sentence); the title stays as a redundant extra', async () => {
    const user = newUser()
    renderView(table)
    const cell = cellsOf(table, 'Suspended')['2026-06']
    const trigger = within(cell).getByRole('button')
    expect(trigger.textContent).toBe('≈45')
    expect(cell.textContent).toBe('≈45') // the trigger adds no text of its own
    expect(screen.queryByText(/≈ Estimated: the roster import gave no dates/)).toBeNull()
    await user.click(trigger)
    expect(await screen.findByText(suspendedRow(table).fillNote!)).toBeInTheDocument()
    expect(screen.getByText(/^≈ Estimated: the roster import gave no dates for some changes/)).toBeInTheDocument()
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(cell.getAttribute('title')).toContain('Estimated')
  })

  it('an awaiting (italic) cell explains the italics on a tap', async () => {
    const user = newUser()
    renderView(table)
    await user.click(within(cellsOf(table, 'Suspended')['2026-08']).getByRole('button'))
    expect(await screen.findByText('Italic: provisional — waiting for the next roster import.')).toBeInTheDocument()
  })

  it('the month-to-date preview explains itself on a tap', async () => {
    const user = newUser()
    renderView(table)
    await user.click(within(cellsOf(table, 'Suspended')['2026-09']).getByRole('button'))
    expect(await screen.findByText('Month so far: a preview that is filled in for good when the month ends')).toBeInTheDocument()
  })

  it('an app-filled cell shows the fill note on a tap', async () => {
    const user = newUser()
    renderView(table)
    await user.click(within(cellsOf(table, 'Suspended')['2026-07']).getByRole('button'))
    expect(await screen.findByText(suspendedRow(table).fillNote!)).toBeInTheDocument()
  })

  it('a year total that an estimate touches opens "Sum of the months filled in" + the estimate sentence', async () => {
    const user = newUser()
    renderView(table)
    const total = cellsOf(table, 'Suspended')['2026-total']
    await user.click(within(total).getByRole('button'))
    expect(await screen.findByText('Sum of the months filled in')).toBeInTheDocument()
    expect(screen.getByText(/^≈ Estimated: the roster import gave no dates/)).toBeInTheDocument()
  })

  it('a plain hand-encoded cell stays a plain number (the legend above the table explains it): no button, title kept', () => {
    renderView(table)
    const jan = cellsOf(table, 'Suspended')['2026-01']
    expect(within(jan).queryByRole('button')).toBeNull()
    expect(jan.getAttribute('title')).toBe('Typed into the KPI sheet by hand')
  })

  it('the app-era aggregate of a different-unit row has its own trigger', async () => {
    const user = newUser()
    renderView(table)
    const trigger = screen.getAllByRole('button', { name: /app-era aggregate/i })[0]
    expect(trigger.textContent).toMatch(/^app /)
    await user.click(trigger)
    expect(await screen.findByText("The app's own figure for the completed months it filled in this year. The old sheet counted this row in a different unit, so the two are shown separately and never blended.")).toBeInTheDocument()
  })

  it('the month-to-date column header explains itself on a tap', async () => {
    const user = newUser()
    renderView(table)
    await user.click(screen.getByRole('button', { name: /month to date/i }))
    expect(await screen.findByText('The month in progress. Values the app fills in here are previews of the month so far.')).toBeInTheDocument()
  })

  it('the auto-fill chips and the "still hand-encoded" nudge open their notes on a tap', async () => {
    const user = newUser()
    const t = buildKpiTable(SLIM_ROWS, {
      ...MIXED,
      values: { ...MIXED.values, 'discipline.resigned.total': { '2026-06': 29, '2026-07': 44 } },
    })
    renderView(t)
    const susp = suspendedRow(t)
    const filling = within(rowOf('Suspended')).getByRole('button', { name: /auto-filling/i })
    expect(filling.textContent).toBe('Auto-filling')
    await user.click(filling)
    expect(await screen.findByText(`${susp.fillNote} Filled through ${'August 2026'}.`)).toBeInTheDocument()
    await user.keyboard('{Escape}')

    // the resigned total row: sheet won every month the app filled -> "armed" + the hand-encoding nudge
    const armed = screen.getAllByRole('button', { name: /auto-fill armed/i })[0]
    await user.click(armed)
    expect(await screen.findByText(/No month has filled yet — the first eligible month lands when it ends\./)).toBeInTheDocument()
    await user.keyboard('{Escape}')

    const nudge = screen.getAllByRole('button', { name: /still hand-encoded/i })[0]
    await user.click(nudge)
    expect(
      await screen.findByText(/This row no longer needs typing in: the app takes over from the first blank month\./),
    ).toBeInTheDocument()
  })

  it('the app-readiness chip on a row opens what it means', async () => {
    const user = newUser()
    renderView(table)
    await user.click(within(rowOf('Suspended')).getByRole('button', { name: /app-computed/i }))
    expect(await screen.findByText(/The app already computes this daily/)).toBeInTheDocument()
  })

  it('the readiness scoreboard has an ⓘ that lists every label with its meaning', async () => {
    const user = newUser()
    renderView(table)
    await user.click(screen.getByRole('button', { name: /what the app-readiness labels mean/i }))
    expect(await screen.findByText(/Nothing in the app records this today/)).toBeInTheDocument()
    expect(screen.getByText(/A hand-typed series exists on the Manual Entry tab/)).toBeInTheDocument()
    expect(screen.getByText(/the underlying records exist in the app/i)).toBeInTheDocument()
    expect(screen.getByText(/The app already computes this daily/)).toBeInTheDocument()
  })
})

describe('KpiTableView — lens links keep one tap; the explanation gets its own ⓘ beside the value', () => {
  const table = buildKpiTable(SLIM_ROWS, MIXED)

  it('never nests a button or a second link inside a link', () => {
    renderView(table, LENS_VIEW)
    const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('td a[href*="range=custom"]'))
    expect(links.length).toBeGreaterThan(0)
    for (const a of links) {
      expect(a.querySelector('button, a, [role="button"]')).toBeNull()
      expect(a.closest('button')).toBeNull()
    }
  })

  it('each lens link cell has an ⓘ button beside the link (sibling, 44px on touch) that opens the text incl. the link hint', async () => {
    const user = newUser()
    renderView(table, LENS_VIEW)
    const link = document.querySelector<HTMLAnchorElement>('td a[href*="range=custom"]')!
    const td = link.closest('td')!
    const info = within(td).getByRole('button', { name: /about this figure/i })
    expect(link.contains(info)).toBe(false)
    expect(info.className).toContain('min-h-[44px]')
    expect(info.className).toContain('min-w-[44px]')
    // the link itself is still a plain link to that month
    expect(link.getAttribute('href')).toMatch(/\/dashboard\/admin\/deployment\/statistics\/.+\?range=custom&from=2026-\d\d-01&to=2026-\d\d-\d\d$/)
    await user.click(info)
    expect(await screen.findByText(/^Click the value to open this month on /)).toBeInTheDocument()
    expect(screen.getByText(/^Typed into the KPI sheet by hand; the app worked out /)).toBeInTheDocument()
  })
})

describe('KpiTableView — a row shows the first line of its description, the rest sits behind "Details"', () => {
  const table = buildKpiTable(SLIM_ROWS, MIXED)

  it('shows the first sentence only, with a collapsed Details button', () => {
    renderView(table, SOURCES_VIEW)
    const th = rowOf('Suspended').querySelector('th[scope="row"]') as HTMLElement
    expect(th.textContent).toContain('Suspensions issued, per Discipline.')
    expect(th.textContent).not.toContain('App equivalent')
    const details = within(th).getByRole('button', { name: /^details/i })
    expect(details).toHaveAttribute('aria-expanded', 'false')
    expect(details.className).toContain('min-h-[44px]')
  })

  it("the link to the row's page sits next to the first line while Details is collapsed (one tap), and appears once", () => {
    renderView(table, SOURCES_VIEW)
    const th = rowOf('Suspended').querySelector('th[scope="row"]') as HTMLElement
    const link = within(th).getByRole('link', { name: /Daily Report — Suspensions/ })
    const details = within(th).getByRole('button', { name: /^details/i })
    expect(details).toHaveAttribute('aria-expanded', 'false')
    expect(th.textContent).not.toContain('App equivalent')
    expect(link.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(link.className).toContain('min-h-[44px]')
  })

  it('a row with a link and nothing else to hide shows the link and no Details button', () => {
    const short = structuredClone(table)
    const target = short.sections[0].rows[0]
    target.source = 'A short one-line description.'
    target.fillNote = undefined
    target.appHref = '/dashboard/admin/deployment/statistics/summary'
    target.appLabel = 'Daily Report — Test row'
    renderView(short, SOURCES_VIEW)
    const th = rowOf(target.label).querySelector('th[scope="row"]') as HTMLElement
    expect(within(th).getByRole('link', { name: /Daily Report — Test row/ })).toBeInTheDocument()
    expect(within(th).queryByRole('button', { name: /^details/i })).toBeNull()
  })

  it('Details reveals the full description and the fill note; a second press hides them again (the app link stays either way)', async () => {
    const user = newUser()
    renderView(table, SOURCES_VIEW)
    const th = rowOf('Suspended').querySelector('th[scope="row"]') as HTMLElement
    const details = within(th).getByRole('button', { name: /^details/i })
    await user.click(details)
    expect(details).toHaveAttribute('aria-expanded', 'true')
    expect(details.getAttribute('aria-controls')).toBeTruthy()
    expect(th.textContent).toContain("App equivalent: 'Suspensions' on the Daily Report")
    expect(th.textContent).toContain(suspendedRow(table).fillNote!)
    expect(within(th).getByRole('link', { name: /Daily Report — Suspensions/ })).toHaveAttribute('href', expect.stringContaining('/summary'))
    // the same button stays focused through the toggle (keyboard users keep their place)
    expect(details).toHaveFocus()
    await user.click(details)
    expect(details).toHaveAttribute('aria-expanded', 'false')
    expect(th.textContent).not.toContain('App equivalent')
    expect(within(th).getAllByRole('link', { name: /Daily Report — Suspensions/ })).toHaveLength(1)
  })

  // The real generated sheet (not the slim one): the "neighbours still have one" count below needs its row count.
  it('a row whose whole description is one short line, with no fill note and no link, has nothing to hide: no Details button', () => {
    const short = structuredClone(buildKpiTable(KPI_SHEET_ROWS, MIXED))
    const target = short.sections[0].rows[0]
    target.source = 'A short one-line description.'
    target.fillNote = undefined
    target.appHref = undefined
    target.appLabel = undefined
    renderView(short, SOURCES_VIEW)
    const th = rowOf(target.label).querySelector('th[scope="row"]') as HTMLElement
    expect(th.textContent).toContain('A short one-line description.')
    expect(within(th).queryByRole('button', { name: /^details/i })).toBeNull()
    // its neighbours still have one
    expect(screen.getAllByRole('button', { name: /^details/i, hidden: true }).length).toBeGreaterThan(10)
  })

  it('with Data sources hidden there is no description and no Details button', () => {
    renderView(table, VIEW)
    expect(screen.queryByRole('button', { name: /^details/i })).toBeNull()
  })
})

describe('KpiTableView — no text under 12 px (U11) in the files this task owns', () => {
  it.each(['KpiTableView.tsx', 'InfoPopover.tsx', 'EstimateValue.tsx'])('%s has no 9/10/11 px text class', (file) => {
    const src = readFileSync(join(__dirname, '..', file), 'utf8')
    expect(src).not.toMatch(/text-\[(9|10|11)px\]/)
    expect(src).not.toMatch(/fontSize:\s*(9|10|11)\b/)
  })
})

describe('KpiTableView — one CoverageChip per row (CoverageBadge retired)', () => {
  const table = buildKpiTable(SLIM_ROWS, MIXED)

  it('a row with caveats carries ONE chip, with its caveats in the chip popover', () => {
    const row = table.sections.flatMap((s) => s.rows).find((r) => r.coverageKeys.length > 0)!
    renderView(table, VIEW)
    const th = rowOf(row.label).querySelector('th[scope="row"]') as HTMLElement
    expect(within(th).getAllByRole('button', { name: / data caveats?$/ })).toHaveLength(1)
    expect(within(th).queryAllByRole('button', { name: /^Data caveat:/ })).toHaveLength(0)
  })
})

describe('KpiTableView — the table scrolls inside its own box, never the page', () => {
  it('the scroll container is the containing block of the cells’ sr-only notes', () => {
    // The provisional/estimate notes are `sr-only` (position: absolute). Without a positioned
    // ancestor inside the scroll box they are placed against the page, and the far-right
    // month columns widened the whole page (found at 1440 px and 390 px, PR 2 screenshots).
    const table = buildKpiTable(SLIM_ROWS, WITH_MARKS)
    renderTable(table)
    const scrollBox = screen.getByRole('table').parentElement as HTMLElement
    expect(scrollBox.className).toMatch(/\boverflow-auto\b/)
    expect(scrollBox.className).toMatch(/\brelative\b/)
  })
})

describe('KpiTableView — the real generated sheet (smoke; every other test uses the slim sheet)', () => {
  it('renders every sheet row across every month and year-total column, and the slim sheet is a subset that keeps all four readiness labels', () => {
    const table = buildKpiTable(KPI_SHEET_ROWS, WITH_MARKS)
    renderTable(table)
    const rows = table.sections.flatMap((s) => s.rows)
    expect(rows).toHaveLength(KPI_SHEET_ROWS.length)
    expect(document.querySelectorAll('tbody th[scope="row"]')).toHaveLength(KPI_SHEET_ROWS.length)
    // every metric row carries one cell per column (cellsOf throws otherwise), and the fixture's marks reach the real sheet
    const cells = cellsOf(table, 'Suspended')
    expect(Object.keys(cells)).toEqual(table.columns.map((c) => c.key))
    expect(cells['2026-06'].textContent).toBe('≈45')
    expect(cells['2026-total'].textContent).toContain('≈413')
    // the slim sheet the other tests render must still cover every row they name and every readiness label
    const slim = buildKpiTable(SLIM_ROWS, WITH_MARKS).sections.flatMap((s) => s.rows)
    expect(slim.map((r) => r.key).sort()).toEqual([...SLIM_KEYS].sort())
    expect(new Set(slim.map((r) => r.appData))).toEqual(new Set(Object.keys(APP_DATA_META)))
  })
})

describe('KpiTableView — a year past the sheet (1 Jan rollover)', () => {
  const FILL_2027: KpiAppMonthly = {
    values: { 'discipline.suspended': { '2026-12': 11, '2027-01': 22 } },
    mtd: {},
    awaitingMonths: {},
    mtdMonth: '2027-02',
    lastElapsedMonth: '2027-01',
  }

  it('renders the 2027 columns and the app-filled January', () => {
    const table = buildKpiTable(SLIM_ROWS, FILL_2027, { throughYear: 2027 })
    renderTable(table)
    expect(cellsOf(table, 'Suspended')['2027-01'].textContent).toBe('22')
    expect(cellsOf(table, 'Suspended')['2027-total'].textContent).toBe('22')
  })

  it('exports the extra year to CSV', () => {
    const table = buildKpiTable(SLIM_ROWS, FILL_2027, { throughYear: 2027 })
    expect(kpiCsvColumns(table).map((c) => c.key)).toContain('2027-total')
    const suspended = kpiCsvRows(table).find((r) => r.row === 'Suspended')!
    expect(suspended['2027-01']).toBe(22)
  })
})
