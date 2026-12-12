import React, { StrictMode } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, waitFor, within, act } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteUirs: vi.fn() }))
vi.mock('../../actions', () => ({ returnToPendingUirAction: vi.fn(), setUirStatusBulk: vi.fn(), reassignUirs: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/uir/approved',
  useSearchParams: () => new URLSearchParams(),
}))
const fetchRates = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/grammar-fetch', () => ({ fetchUirGuardRates: (...a: unknown[]) => fetchRates(...a) }))

import ApprovedUirDashboard from '../ApprovedUirDashboard'
import { approvedRatesWindow } from '@/lib/ai-grammar/rates-range'
import { formatDatePHT } from '@/lib/datetime/pht'
import { rateCell } from '@/lib/ai-grammar/rates-format'

// Testing Library collapses NBSP (fmtPct's `40.0\u00a0%`) to a space in node text, but not in the matcher string.
const txt = (x: string) => x.replace(/\u00a0/g, ' ')
const TODAY = '2026-11-03'
const row = (id: string, guard: string) => ({
  id, uir_ref: id.toUpperCase(), incident_date: '2026-10-01T02:00:00Z', created_at: '2026-10-01T03:00:00Z',
  approved_at: '2026-10-02T03:00:00Z', risk_category: 'blue', incident_type: 'theft', store_id: 's1',
  store_name: 'Store 1', detachment_id: 'd1', detachment_name: 'Det 1', guard_id: guard, guard_name: `Name ${guard}`,
  guard_code: `C-${guard}`, who_text: null, what_text: null,
})
const RATES = [
  { guardId: 'g1', checked: 10, proposed: 4, accepted: 2 }, // 40 % / 20 %
  { guardId: 'g2', checked: 3, proposed: 1, accepted: 0 },  // 1 of 3 / 0 of 3
]
type Filters = { guard: string; from?: string; to?: string }
const renderIt = (props: { rows?: ReturnType<typeof row>[]; aiRatesHint?: boolean; filters?: Filters; strict?: boolean } = {}) => {
  const ui = (
    <ApprovedUirDashboard
      rows={props.rows ?? [row('a1', 'g1'), row('a2', 'g2'), row('a3', 'g9')]} stores={[]} isAdmin isSuperAdmin canEdit sas={[]}
      storeToSaName={{}} detachmentToSaName={{}} totalApproved={3} riskCounts={{ blue: 3 }} trend={[]}
      filters={props.filters ?? { guard: '' }} page={1} pageSize={25} today={TODAY}
      {...(props.aiRatesHint === undefined ? {} : { aiRatesHint: props.aiRatesHint })}
    />
  )
  return render(props.strict ? <StrictMode>{ui}</StrictMode> : ui)
}
const tableRow = (ref: string) => screen.getByLabelText(`Select UIR ${ref}`).closest('tr') as HTMLElement

beforeEach(() => {
  fetchRates.mockReset()
  fetchRates.mockResolvedValue({ ok: true, data: RATES })
  localStorage.clear()
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(cleanup)

// MUTATION: ignore aiRatesHint (enable the hook always) -> the "off" tests go red.
describe('ApprovedUirDashboard AI rates — hint off', () => {
  it('no prop (fails closed) and aiRatesHint=false ⇒ no fetch, no AI columns, no footnote', async () => {
    renderIt()
    await Promise.resolve()
    expect(fetchRates).not.toHaveBeenCalled()
    expect(screen.queryByText('AI proposed')).toBeNull()
    expect(screen.queryByTestId('ai-rates-note')).toBeNull()
    cleanup()
    renderIt({ aiRatesHint: false })
    await Promise.resolve()
    expect(fetchRates).not.toHaveBeenCalled()
    expect(screen.queryByText('AI accepted')).toBeNull()
  })
})

describe('ApprovedUirDashboard AI rates — hint on', () => {
  it('shows each row ITS guard\'s proposed / accepted cells; an unknown guard gets dashes', async () => {
    renderIt({ aiRatesHint: true })
    await screen.findByText('AI proposed')
    expect(screen.getByText('AI accepted')).toBeInTheDocument()
    const r1 = within(tableRow('A1'))
    expect(r1.getByText(txt(rateCell(4, 10)))).toBeInTheDocument()
    expect(r1.getByText(txt(rateCell(2, 10)))).toBeInTheDocument()
    const r2 = within(tableRow('A2'))
    expect(r2.getByText('1 of 3')).toBeInTheDocument()
    expect(r2.getByText('0 of 3')).toBeInTheDocument()
    expect(within(tableRow('A3')).getAllByText('—').length).toBeGreaterThanOrEqual(2)
  })

  it('two rows of the same guard get the same cells', async () => {
    renderIt({ aiRatesHint: true, rows: [row('a1', 'g1'), row('a4', 'g1')] })
    await screen.findByText('AI proposed')
    expect(within(tableRow('A1')).getByText(txt(rateCell(4, 10)))).toBeInTheDocument()
    expect(within(tableRow('A4')).getByText(txt(rateCell(4, 10)))).toBeInTheDocument()
  })

  it('card view shows a compact "AI: x · y" line per row', async () => {
    localStorage.setItem('ewApprovedUirView', 'cards')
    renderIt({ aiRatesHint: true })
    expect(await screen.findByText(txt(`AI: ${rateCell(4, 10)} · ${rateCell(2, 10)}`))).toBeInTheDocument()
    expect(screen.getByText('AI: 1 of 3 · 0 of 3')).toBeInTheDocument()
    expect(screen.getByText('AI: — · —')).toBeInTheDocument()
  })

  // MUTATION: call the hook per row / per guard -> this once-assertion goes red.
  it('ONE fetch for 25 visible rows from 7 guards, for the six-month default window', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => row(`u${i}`, `g${i % 7}`))
    renderIt({ aiRatesHint: true, rows })
    await screen.findByText('AI proposed')
    expect(fetchRates).toHaveBeenCalledTimes(1)
    expect(fetchRates).toHaveBeenCalledWith({ from: '2026-05-03', toExclusive: '2026-11-04' }, expect.any(AbortSignal))
  })

  it('StrictMode: the first request is aborted, the second one wins', async () => {
    renderIt({ aiRatesHint: true, strict: true })
    await screen.findByText('AI proposed')
    expect(fetchRates.mock.calls.length).toBe(2)
    expect((fetchRates.mock.calls[0][1] as AbortSignal).aborted).toBe(true)
    expect((fetchRates.mock.calls[1][1] as AbortSignal).aborted).toBe(false)
  })

  it('the footnote prints the ACTUAL window with PhtDate (default window)', async () => {
    renderIt({ aiRatesHint: true })
    const note = await screen.findByTestId('ai-rates-note')
    const w = approvedRatesWindow({}, TODAY)
    expect(w).toEqual({ from: '2026-05-03', to: TODAY })
    const times = note.querySelectorAll('time')
    expect([...times].map((t) => t.getAttribute('datetime'))).toEqual([w.from, w.to])
    expect(note.textContent).toBe(
      `AI rates shown for ${formatDatePHT(w.from)} – ${formatDatePHT(w.to)} by incident date; the list above is filtered by approval date and the other filters are ignored. Under 5 checked UIRs shows counts instead of percentages.`,
    )
  })

  it('both filters set ⇒ those dates are requested and printed', async () => {
    renderIt({ aiRatesHint: true, filters: { guard: '', from: '2026-09-01', to: '2026-09-30' } })
    const note = await screen.findByTestId('ai-rates-note')
    expect(fetchRates).toHaveBeenCalledWith({ from: '2026-09-01', toExclusive: '2026-10-01' }, expect.any(AbortSignal))
    expect([...note.querySelectorAll('time')].map((t) => t.getAttribute('datetime'))).toEqual(['2026-09-01', '2026-09-30'])
  })

  // MUTATION: keep from = today − 6mo for a to-only filter -> no request, no columns, no footnote (red).
  it('only an OLD `to` ⇒ the window steps back from that `to`; columns and footnote still show', async () => {
    renderIt({ aiRatesHint: true, filters: { guard: '', to: '2025-12-15' } })
    const note = await screen.findByTestId('ai-rates-note')
    expect(fetchRates).toHaveBeenCalledWith({ from: '2025-06-15', toExclusive: '2025-12-16' }, expect.any(AbortSignal))
    expect([...note.querySelectorAll('time')].map((t) => t.getAttribute('datetime'))).toEqual(['2025-06-15', '2025-12-15'])
    expect(screen.getByText('AI proposed')).toBeInTheDocument()
  })

  it('only `from` ⇒ to = from + 6 months', async () => {
    renderIt({ aiRatesHint: true, filters: { guard: '', from: '2026-01-15' } })
    await screen.findByTestId('ai-rates-note')
    expect(fetchRates).toHaveBeenCalledWith({ from: '2026-01-15', toExclusive: '2026-07-16' }, expect.any(AbortSignal))
  })

  it('an empty map (denied / no data) ⇒ no columns and no footnote', async () => {
    fetchRates.mockResolvedValue({ ok: true, data: [] })
    renderIt({ aiRatesHint: true })
    await waitFor(() => expect(fetchRates).toHaveBeenCalled())
    // Settle the hook: the fetch promise resolves, its .then runs and setLoaded commits -> status 'ready' with an EMPTY
    // map. Asserting before this point would pass in the 'loading' state and prove nothing.
    await act(async () => { await fetchRates.mock.results[0].value })
    expect(screen.queryByText('AI proposed')).toBeNull()
    expect(screen.queryByText('AI accepted')).toBeNull()
    expect(screen.queryByTestId('ai-rates-note')).toBeNull()
    expect(screen.queryByText("AI rates couldn't be loaded.")).toBeNull()
    expect(screen.getByLabelText('Select UIR A1')).toBeInTheDocument()
  })

  it('range over 400 days ⇒ the too-long line, no request, rows still render', () => {
    renderIt({ aiRatesHint: true, filters: { guard: '', from: '2025-01-01', to: '2026-09-30' } })
    expect(screen.getByText('Range too long for AI rates (the limit is 400 days).')).toBeInTheDocument()
    expect(fetchRates).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Select UIR A1')).toBeInTheDocument()
    expect(screen.queryByText('AI proposed')).toBeNull()
  })

  // MUTATION: remove the validity guard in approvedRatesWindow (or compute the window with the hint off) -> RangeError during render (red).
  it.each([
    ['junk to', { to: 'garbage' }],
    ['junk from', { from: 'garbage' }],
    ['impossible day', { to: '2026-02-31' }],
    ['month 13', { from: '2026-13-45' }],
  ])('%s in the URL ⇒ no throw, no request, no AI columns, rows still render', (_n, f) => {
    renderIt({ aiRatesHint: true, filters: { guard: '', ...f } })
    expect(screen.getByLabelText('Select UIR A1')).toBeInTheDocument()
    expect(fetchRates).not.toHaveBeenCalled()
    expect(screen.queryByText('AI proposed')).toBeNull()
    expect(screen.queryByTestId('ai-rates-note')).toBeNull()
  })

  // Hint OFF is every viewer without the AI gate, and the URL bounds are untrusted: the rates window must not even be asked for.
  // The outcome is asserted as a whole — rows render, NO rates request (after effects and the pending microtasks flush), and NO rates
  // UI of any kind (columns, footnote, the too-long and failed-load lines) — and the same page with VALID bounds is the control, so
  // the silence comes from the hint, not from the junk.
  // MUTATION: ignore aiRatesHint (enable the rates hook always) -> the valid-bounds control requests rates and the "no request" lines go red.
  // MUTATION: make aiRatesHint=false still paint a rates line (e.g. render the too-long / failed-load text from the window alone) -> the no-UI lines go red.
  it.each([
    ['junk to', { to: 'garbage' }],
    ['impossible from', { from: '2026-02-31' }],
    ['valid bounds (control)', { from: '2026-10-01', to: '2026-10-31' }],
    ['a range over 400 days', { from: '2025-01-01', to: '2026-09-30' }],
  ])('hint OFF + %s ⇒ rows render, no rates request, no rates UI at all', async (_n, f) => {
    renderIt({ aiRatesHint: false, filters: { guard: '', ...f } })
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(screen.getByLabelText('Select UIR A1')).toBeInTheDocument()
    expect(screen.getByLabelText('Select UIR A3')).toBeInTheDocument()
    expect(fetchRates).not.toHaveBeenCalled()
    expect(screen.queryByText('AI proposed')).toBeNull()
    expect(screen.queryByText('AI accepted')).toBeNull()
    expect(screen.queryByTestId('ai-rates-note')).toBeNull()
    expect(screen.queryByText(/Range too long for AI rates/)).toBeNull()
    expect(screen.queryByText(/AI rates couldn't be loaded/)).toBeNull()
  })

  it('the same valid bounds with the hint ON do request rates (so the OFF rows above are the hint at work)', async () => {
    renderIt({ aiRatesHint: true, filters: { guard: '', from: '2026-10-01', to: '2026-10-31' } })
    await waitFor(() => expect(fetchRates).toHaveBeenCalledTimes(1))
    expect(fetchRates).toHaveBeenCalledWith({ from: '2026-10-01', toExclusive: '2026-11-01' }, expect.anything())
  })

  it('a failed load ⇒ "AI rates couldn\'t be loaded." and no columns', async () => {
    fetchRates.mockResolvedValue({ error: 'nope' })
    renderIt({ aiRatesHint: true })
    expect(await screen.findByText("AI rates couldn't be loaded.")).toBeInTheDocument()
    expect(screen.queryByText('AI proposed')).toBeNull()
    expect(screen.getByLabelText('Select UIR A1')).toBeInTheDocument()
  })
})
