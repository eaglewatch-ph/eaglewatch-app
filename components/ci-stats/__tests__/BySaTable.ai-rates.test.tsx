import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { BySaTable } from '../BySaTable'
import { rateCell } from '@/lib/ai-grammar/rates-format'
import type { BySaRow } from '@/lib/ci-stats/types'
import type { SaRateRow } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'

const sa = (id: string | null, name: string): BySaRow => ({ sa_id: id, name, filed: 4, open: 1, lag_p50_h: 5, over_24h: 0, cctv_requested: 0, form_missing: 0, crit_med: 3, agency_med: 2, guard_med: 1, hours: 8, time_missing: 0 })
const ROWS = [sa('sa1', 'Ana'), sa('sa2', 'Ben'), sa('sa3', 'Cy'), sa(null, 'Ghost')]
const RATES = new Map<string, SaRateRow>([
  ['sa1', { saId: 'sa1', checked: 10, proposed: 5, accepted: 2 }],
  ['sa2', { saId: 'sa2', checked: 3, proposed: 1, accepted: 0 }],
])
const HREF = (id: string) => `/dashboard/reports/securityassistant/critical-incident/stats/sa/${id}/coaching`
const ORIGINAL = ['SA', 'Filed', 'Open', 'Lag p50', '> 24 h', 'CCTV req', 'Form missing', 'Crit · Agency · Guard', 'Hours', 'Time missing']
const mount = (extra: Record<string, unknown> = {}, showTable = false) =>
  render(<BySaTable rows={ROWS} onPickSa={() => {}} showTable={showTable} onToggleTable={() => {}} {...extra} />)
const headers = () => screen.getAllByRole('columnheader').map((h) => h.textContent)
const rowOf = (name: string) => screen.getByText(name).closest('tr') as HTMLElement

// MUTATIONS (each performed once, then reverted): always add the AI columns (drop the `aiRates ?` guard) -> the null case red;
// key the lookup by `r.name` instead of `r.sa_id` -> the percent / counts case red; render the link for a null sa_id -> the Ghost case red;
// drop the aiRates term from the generated `table` -> the table-view parity case red.
describe('BySaTable: AI rate columns', () => {
  it('aiRates=null ⇒ exactly the original columns (default view and table view), no coaching link', () => {
    const { unmount } = mount({ aiRates: null, coachingHrefFor: HREF })
    expect(headers()).toEqual(ORIGINAL)
    expect(screen.queryByRole('link')).toBeNull()
    unmount()
    mount({}, true)
    expect(headers()).toEqual(['SA', 'Filed', 'Open', 'Median filing lag (h)', '> 24 h', 'CCTV requested', 'Form missing', 'Crit med', 'Agency med', 'Guard med', 'Hours', 'Time missing'])
  })
  it('with a map: percent at ≥ 5 checked, counts below, a dash for an SA with no entry', () => {
    mount({ aiRates: RATES })
    expect(headers().slice(-2)).toEqual(['AI proposed', 'AI accepted'])
    const cells = (name: string) => Array.from(rowOf(name).querySelectorAll('td')).map((c) => c.textContent).slice(-2)
    expect(cells('Ana')).toEqual([rateCell(5, 10), rateCell(2, 10)])
    expect(cells('Ana')[0]).not.toBe('—')
    expect(cells('Ben')).toEqual(['1 of 3', '0 of 3'])
    expect(cells('Cy')).toEqual(['—', '—'])
  })
  it('coachingHrefFor ⇒ a Coaching column; each link has the SA href and an accessible name; none for a null sa_id', () => {
    mount({ aiRates: RATES, coachingHrefFor: HREF })
    expect(headers().slice(-3)).toEqual(['AI proposed', 'AI accepted', 'Coaching'])
    const link = rowOf('Ana').querySelector('a') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe(HREF('sa1'))
    expect(link).toHaveTextContent('Coaching →')
    expect(screen.getByRole('link', { name: /Coaching →\s*for Ana/ })).toBe(link)
    expect(screen.getAllByRole('link')).toHaveLength(3)
    expect(rowOf('Ghost').querySelector('a')).toBeNull()
  })
  it('no coachingHrefFor ⇒ no Coaching column even with rates', () => {
    mount({ aiRates: RATES })
    expect(headers()).not.toContain('Coaching')
    expect(screen.queryByRole('link')).toBeNull()
  })
  it('table view (the CSV twin): the two AI columns come last, in the same order and with the same text as the default view', () => {
    mount({ aiRates: RATES, coachingHrefFor: HREF }, true)
    const h = headers()
    expect(h.slice(-2)).toEqual(['AI proposed', 'AI accepted'])
    expect(h).toHaveLength(14)
    const tds = (name: string) => Array.from(rowOf(name).querySelectorAll('td')).map((c) => c.textContent)
    expect(tds('Ana').slice(-2)).toEqual([rateCell(5, 10), rateCell(2, 10)])
    expect(tds('Ben').slice(-2)).toEqual(['1 of 3', '0 of 3'])
    expect(tds('Cy').slice(-2)).toEqual(['—', '—'])
    expect(tds('Ghost').slice(-2)).toEqual(['—', '—'])
  })
})
