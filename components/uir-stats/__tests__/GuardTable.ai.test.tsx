import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'

const fetchRates = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/grammar-fetch', () => ({ fetchUirGuardRates: (...a: unknown[]) => fetchRates(...a) }))

import { GuardTable } from '../GuardTable'
import type { UirStatsResult } from '@/lib/uir-stats/types'

const guard = (id: string, name: string) => ({ guard_id: id, guard_code: id.toUpperCase(), guard: name, site: 'Site', n: 4, rejected: 1, with_photo: 2, guard_days: 10, per_duty_day: 0.4 })
const result = { guards: { most_filed: [guard('g1', 'Ana'), guard('g2', 'Ben'), guard('g3', 'Cy')], most_rejected: [], below_2: [] } } as unknown as UirStatsResult
const RANGE = { from: '2026-09-01', to: '2026-09-30' }
const HREF = (id: string) => `/dashboard/reports/securityassistant/uir/guards/${id}/history#ai-coaching`
const mount = (extra: Record<string, unknown> = {}) => render(<GuardTable result={result} showTable={false} onToggleTable={() => {}} {...extra} />)
const row = (id: string) => screen.getByTestId(`guard-row-${id}`)
beforeEach(() => {
  fetchRates.mockReset()
  fetchRates.mockResolvedValue({ ok: true, data: [{ guardId: 'g1', checked: 10, proposed: 5, accepted: 2 }, { guardId: 'g2', checked: 3, proposed: 1, accepted: 0 }] })
})

describe('GuardTable — AI rate columns (default view)', () => {
  it('no hint ⇒ no request and the original columns only', () => {
    mount({ range: RANGE })
    expect(fetchRates).not.toHaveBeenCalled()
    expect(screen.queryByText('AI proposed')).toBeNull()
  })
  it('percentages at ≥ 5 checked, counts below, a dash for a guard with no checks', async () => {
    mount({ range: RANGE, aiRatesHint: true })
    await screen.findByText('AI proposed')
    expect(row('g1')).toHaveTextContent('50.0 %')
    expect(row('g1')).toHaveTextContent('20.0 %')
    expect(row('g2')).toHaveTextContent('1 of 3')
    expect(row('g3').textContent).toMatch(/—.*—/)
    expect(fetchRates).toHaveBeenCalledWith({ from: '2026-09-01', toExclusive: '2026-10-01' }, expect.any(AbortSignal))
  })
  it('each row links to the coaching card on that guard\'s history page', async () => {
    mount({ range: RANGE, aiRatesHint: true })
    await screen.findByText('AI proposed')
    expect(row('g1').querySelector('a')?.getAttribute('href')).toBe(HREF('g1'))
  })
  it('each per-row Coaching link names its guard for a screen reader (the visible text alone repeats on every row)', async () => {
    mount({ range: RANGE, aiRatesHint: true })
    await screen.findByText('AI proposed')
    const link = within(row('g1')).getByRole('link', { name: 'Coaching → for Ana' })
    expect(link.getAttribute('href')).toBe(HREF('g1'))
    expect(within(row('g2')).getByRole('link', { name: 'Coaching → for Ben' })).toBeTruthy()
  })
  it('the disclaimer says rates use the incident date and ignore the other filters', async () => {
    mount({ range: RANGE, aiRatesHint: true })
    expect(await screen.findByTestId('ai-rates-note')).toHaveTextContent(/incident date.*ignore the other filters/i)
  })
  it('an empty reply (denied OR no data) shows NO AI columns and no note', async () => {
    fetchRates.mockResolvedValue({ ok: true, data: [] })
    mount({ range: RANGE, aiRatesHint: true })
    await waitFor(() => expect(fetchRates).toHaveBeenCalled())
    await Promise.resolve()
    expect(screen.queryByText('AI proposed')).toBeNull()
    expect(screen.queryByTestId('ai-rates-note')).toBeNull()
  })
})

describe('GuardTable — TABLE view (ChartCard replaces its children with the generated table)', () => {
  it('keeps the AI columns in the generated table AND the disclaimer outside it', async () => {
    mount({ range: RANGE, aiRatesHint: true, showTable: true })
    // the table is already there while the rates load: wait for the AI columns to be added
    await waitFor(() => expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toEqual(expect.arrayContaining(['AI proposed', 'AI accepted'])))
    expect(screen.getByRole('table')).toBeTruthy()
    const note = screen.getByTestId('ai-rates-note')
    expect(note).toHaveTextContent(/incident date.*ignore the other filters/i)
    expect(within(screen.getByRole('table')).queryByTestId('ai-rates-note')).toBeNull()   // outside the replaced children
  })
  it('the generated table carries the same AI cell values as the default view (50.0 %, 1 of 3, a dash for no checks)', async () => {
    mount({ range: RANGE, aiRatesHint: true, showTable: true })
    await waitFor(() => expect(screen.getAllByRole('columnheader').map((h) => h.textContent)).toContain('AI proposed'))
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1)
    const cells = (r: HTMLElement) => within(r).getAllByRole('cell').map((c) => (c.textContent ?? '').replace(/\s+/g, ' '))
    const ana = cells(rows[0]); const ben = cells(rows[1]); const cy = cells(rows[2])
    expect(ana.slice(-2)).toEqual(['50.0 %', '20.0 %'])
    expect(ben.slice(-2)).toEqual(['1 of 3', '0 of 3'])
    expect(cy.slice(-2)).toEqual(['—', '—'])
  })
  it('keeps coaching navigation: a link per visible guard OUTSIDE the table', async () => {
    mount({ range: RANGE, aiRatesHint: true, showTable: true })
    const strip = await screen.findByTestId('ai-coaching-links')
    const hrefs = within(strip).getAllByRole('link').map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual([HREF('g1'), HREF('g2'), HREF('g3')])
    expect(within(screen.getByRole('table')).queryAllByRole('link')).toHaveLength(0)
  })
  it('the strip is a TABLE-view device: the default view uses the per-row links instead (no duplicates)', async () => {
    mount({ range: RANGE, aiRatesHint: true })
    await screen.findByText('AI proposed')
    expect(screen.queryByTestId('ai-coaching-links')).toBeNull()
  })
  it('a range over 400 days: the warning shows in BOTH views, no columns, no request', () => {
    for (const showTable of [false, true]) {
      const { unmount } = mount({ range: { from: '2025-01-01', to: '2026-09-30' }, aiRatesHint: true, showTable })
      expect(screen.getByText(/Range too long for AI rates/)).toBeTruthy()
      expect(screen.queryByText('AI proposed')).toBeNull()
      unmount()
    }
    expect(fetchRates).not.toHaveBeenCalled()
  })
  it('a failed request: the message shows in BOTH views and the guards still render', async () => {
    fetchRates.mockRejectedValue(new Error('net'))
    for (const showTable of [false, true]) {
      const { unmount } = mount({ range: RANGE, aiRatesHint: true, showTable })
      expect(await screen.findByText(/AI rates couldn't be loaded/)).toBeTruthy()
      expect(screen.getAllByText('Ana').length).toBeGreaterThan(0)          // the guards themselves still render
      expect(screen.getAllByText('Ben').length).toBeGreaterThan(0)
      unmount()
    }
  })
})
