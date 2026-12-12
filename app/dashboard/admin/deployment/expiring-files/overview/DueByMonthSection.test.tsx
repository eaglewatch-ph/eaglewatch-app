import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import DueByMonthSection from './DueByMonthSection'
import type { DueByMonthData } from '@/lib/doc201/due-by-month'
import type { DueByMonthView } from './due-by-month-view'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

afterEach(cleanup)

const DATA: DueByMonthData = {
  overdue: { total: 5, perType: { lesc: 1, medical_cert: 2, chest_xray: 1, drug_test: 1 } },
  months: [
    { month: '2026-11', total: 6, perType: { lesc: 2, medical_cert: 2, chest_xray: 1, nbi_clearance: 1 } },
    { month: '2026-12', total: 3, perType: { medical_cert: 2, drug_test: 1 } },
  ],
}
const TYPE_IDS = { medical_cert: 't-ape', chest_xray: 't-cxr', nbi_clearance: 't-nbi', drug_test: 't-drug' }

// The card starts folded: the calendar tests below look inside it, so they open it first (the folded state has its own tests further down).
const toggle = () => screen.getByRole('button', { name: /Renewals due by month/ })
const openCard = () => fireEvent.click(toggle())
function renderIt(view: DueByMonthView) {
  const r = render(<DueByMonthSection data={DATA} initialView={view} typeIdByKey={TYPE_IDS} today="2026-11-13" />)
  openCard()
  return r
}
const hasIcs = () => screen.queryByRole('link', { name: /calendar \(\.ics\)/i }) != null
const batchLinks = () => screen.queryAllByRole('link', { name: /print clinic batch/i })

describe('DueByMonthSection per-document filter', () => {
  it('opens on the clinic chip and shows both clinic-only actions', () => {
    renderIt('clinic')
    expect(screen.getByRole('button', { name: 'Clinic docs' }).getAttribute('aria-pressed')).toBe('true')
    expect(hasIcs()).toBe(true)
    expect(batchLinks()).toHaveLength(2)
  })

  it.each<DueByMonthView>(['lesc', 'all', 'clearances', 'neuro', 'drug'])('%s shows neither the clinic batch nor the .ics', (view) => {
    renderIt(view)
    expect(hasIcs()).toBe(false)
    expect(batchLinks()).toHaveLength(0)
  })

  it('picking a chip swaps the actions in place and writes ?cal= (clinic clears it)', () => {
    window.history.replaceState(null, '', '/x')
    renderIt('clinic')
    fireEvent.click(screen.getByRole('button', { name: 'License (LESC)' }))
    expect(hasIcs()).toBe(false)
    expect(window.location.search).toBe('?cal=lesc')
    fireEvent.click(screen.getByRole('button', { name: 'All docs' }))
    expect(window.location.search).toBe('?cal=all')
    fireEvent.click(screen.getByRole('button', { name: 'Clinic docs' }))
    expect(window.location.search).toBe('')
    expect(hasIcs()).toBe(true)
  })

  it('sums only the chip\'s documents', () => {
    renderIt('lesc')
    // 2026-11 LESC = 2, 2026-12 has none; overdue LESC = 1.
    expect(screen.getByText('Overdue').parentElement?.textContent).toContain('1')
    expect(screen.getByText('Dec 2026').parentElement?.textContent).toContain('—')
  })
})

describe('DueByMonthSection links match their counts', () => {
  const hrefOf = (el: HTMLElement) => el.closest('a')?.getAttribute('href')

  it('the current month is "rest of Nov" and links from today; a later month has no bound; both leave renewals in review out', () => {
    renderIt('all')
    expect(screen.getByText('rest of Nov')).toBeTruthy()
    const nov = hrefOf(screen.getByText('Nov 2026'))!
    expect(nov).toContain('month=2026-11&from=2026-11-13')
    expect(nov).toContain('pending=0')
    const dec = hrefOf(screen.getByText('Dec 2026'))!
    expect(dec).toContain('month=2026-12&docs=')
    expect(dec).not.toContain('from=')
  })

  it('the records total never includes the licence: it says it opens the documents only, and the licence is its own "Licence: N" link to the Licences tab', () => {
    renderIt('all')
    expect(hrefOf(screen.getByText('Nov 2026'))).not.toContain('lesc')
    // The Overdue cell (5, 1 of them licence) and November (6, 2 of them licence) both open 4 record documents.
    expect(screen.getAllByText('opens 4 (documents only)')).toHaveLength(2)
    expect(screen.queryByText(/no licence/i)).toBeNull()
    const nov = screen.getByRole('link', { name: /Licence: 2 guards .*Nov 2026/ })
    expect(nov.textContent).toBe('Licence: 2 →')
    expect(nov.getAttribute('href')).toBe('?tab=licences&month=2026-11&from=2026-11-13&pending=0')
    const overdue = screen.getByRole('link', { name: /Licence: 1 guard .*expired/ })
    expect(overdue.textContent).toBe('Licence: 1 →')
    expect(overdue.getAttribute('href')).toBe('?tab=licences&window=expired&pending=0')
  })

  it('the licence link names the month and the count for assistive tech, and a later month has no rest-of-month bound', () => {
    render(<DueByMonthSection
      data={{ overdue: { total: 0, perType: {} }, months: [{ month: '2026-12', total: 4, perType: { lesc: 4 } }] }}
      initialView="all" typeIdByKey={TYPE_IDS} today="2026-11-13" />)
    openCard()
    const link = screen.getByRole('link', { name: 'Licence: 4 guards due in Dec 2026, open the Licences list' })
    expect(link.getAttribute('href')).toBe('?tab=licences&month=2026-12&pending=0')
  })

  it('License only: the month and Overdue totals themselves link to the Licences tab, counts stay visible', () => {
    renderIt('lesc')
    expect(hrefOf(screen.getByText('Nov 2026'))).toBe('?tab=licences&month=2026-11&from=2026-11-13&pending=0')
    expect(hrefOf(screen.getByText('Overdue'))).toBe('?tab=licences&window=expired&pending=0')
    expect(screen.queryByText(/opens \d/)).toBeNull()
  })

  it('Overdue links the expired window for the chip\'s documents and offers the chase pack with the same selection', () => {
    renderIt('clinic')
    expect(hrefOf(screen.getByText('Overdue'))).toBe('?tab=records&window=expired&docs=medical_cert,chest_xray&pending=0')
    const pack = screen.getByRole('link', { name: 'Print chase pack' }).getAttribute('href')
    expect(pack).toContain('/print-pack/pdf')
    expect(pack).toContain('types=medical_cert,chest_xray')
  })
})

describe('DueByMonthSection no-licence-date link (F5c)', () => {
  const withCount = (noDateCount?: number | null) => {
    render(<DueByMonthSection data={DATA} initialView="all" typeIdByKey={TYPE_IDS} today="2026-11-13" noDateCount={noDateCount} />)
    openCard()
  }
  const link = () => screen.queryByRole('link', { name: /with no licence date/i })

  it('a count shows the link to the Licences tab no-date window, renewals in review left out', () => {
    withCount(36)
    expect(link()?.getAttribute('href')).toBe('?tab=licences&window=nodate&pending=0')
    expect(link()?.textContent).toContain('36 guards with no licence date')
  })

  it('no link when the count is unknown (a failed read or a caller outside the gate), zero, or the prop is absent; the calendar still renders', () => {
    for (const c of [null, 0, undefined]) {
      withCount(c)
      expect(link()).toBeNull()
      expect(screen.getByText('Renewals due by month')).toBeTruthy()
      cleanup()
    }
  })
})

describe('DueByMonthSection folded card', () => {
  const scrollSpy = vi.fn()
  beforeEach(() => {
    window.location.hash = ''
    scrollSpy.mockReset()
    Element.prototype.scrollIntoView = scrollSpy
  })
  const mount = () => render(
    <section id="due-by-month">
      <DueByMonthSection data={DATA} initialView="clinic" typeIdByKey={TYPE_IDS} today="2026-11-13" />
    </section>,
  )

  it('starts closed: no calendar cells, but the title, chips and the clinic actions stay in the header', () => {
    mount()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Overdue')).toBeNull()
    expect(screen.getByRole('button', { name: 'Clinic docs' })).toBeTruthy()
    expect(hasIcs()).toBe(true)
  })

  // Catches: the dashboard / calendar / digest links to #due-by-month landing on a folded card.
  it('opens and scrolls to the section when the page loads on #due-by-month', () => {
    window.location.hash = '#due-by-month'
    mount()
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('Overdue')).toBeTruthy()
    expect(scrollSpy.mock.instances.at(-1)).toBe(document.getElementById('due-by-month'))
  })

  it('opens on a later hashchange to #due-by-month', async () => {
    mount()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
    await act(async () => {
      window.location.hash = '#due-by-month'
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    expect(toggle().getAttribute('aria-expanded')).toBe('true')
  })

  it('stays closed for #capacity: the planner sits beside the card, not inside it', () => {
    window.location.hash = '#capacity'
    mount()
    expect(toggle().getAttribute('aria-expanded')).toBe('false')
  })

  // Catches: a failed calendar read hidden behind a toggle.
  it('a failed read shows its message with no toggle', () => {
    render(<DueByMonthSection data={null} initialView="clinic" typeIdByKey={TYPE_IDS} today="2026-11-13" />)
    expect(screen.getByText(/couldn.t load the renewal calendar/i)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Renewals due by month/ })).toBeNull()
  })
})
