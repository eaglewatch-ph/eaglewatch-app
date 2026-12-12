// CI Statistics: where the per-SA AI rates reach the page. Three seams, each tested where it can be rendered:
//  - the server page passes `aiRatesHint` from ciRatesAudience() (the page is called and its element tree read);
//  - BySaSection (the people card's wrapper) shows the AI columns / note / error lines from the hook STATE;
//  - the dashboard calls useCiSaRates ONCE at its own level with the page range and the server hint (a single
//    source check: rendering the 600-line dashboard needs a dozen mocks to prove one call).
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ReactElement } from 'react'

const ciRatesAudience = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ai-grammar/rates-scope', () => ({ ciRatesAudience }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => undefined) }))
vi.mock('@/lib/auth', () => ({ requireSaSupervisorOrAdminPage: vi.fn(async () => ({ isAdmin: true, isSa: false, userId: 'u1', employeeId: 'e1' })) }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/ci-stats/query', () => ({ fetchCiStatsKeys: vi.fn(async () => ({})), fetchCiStatsNow: vi.fn(async () => ({})) }))
vi.mock('@/lib/ci-stats/viewer-projection', () => ({
  projectCiStatsForViewer: (x: unknown) => x, projectCiStatsForViewerOrNull: (x: unknown) => x, projectCiStatsNowForViewer: (x: unknown) => x,
}))
vi.mock('@/lib/ci-stats/options', () => ({ loadCiStatsOptions: vi.fn(async () => ({ mcdoClientId: null, clients: [] })) }))
vi.mock('@/lib/ci-stats/targets', () => ({ loadCiTargets: vi.fn(async () => ({})) }))
vi.mock('@/lib/ci-stats/own-filed-ids', () => ({ loadOwnFiledIds: vi.fn(async () => []) }))
vi.mock('../../assign-actions', () => ({ getAssignableUsers: vi.fn(async () => []) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-15' }))
vi.mock('@/components/nav/CriticalIncidentTabBar', () => ({ default: () => null }))
vi.mock('../CiStatsDashboard', () => ({ default: () => null }))

const bySaTable = vi.hoisted(() => vi.fn())
vi.mock('@/components/ci-stats/BySaTable', () => ({ BySaTable: (p: Record<string, unknown>) => { bySaTable(p); return <div data-testid="by-sa-table" /> } }))

import CiStatsPage from '../page'
import { BySaSection } from '@/components/ci-stats/BySaSection'
import type { RatesState } from '@/components/uir-stats/useAiRates'
import type { SaRateRow } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'

beforeEach(() => { vi.clearAllMocks() })

// MUTATION: hard-code `aiRatesHint={true}` (or drop the prop) in page.tsx -> the false case red.
describe('stats page: aiRatesHint comes from ciRatesAudience()', () => {
  const hintFor = async () => {
    const el = (await CiStatsPage({ searchParams: Promise.resolve({}) })) as ReactElement<{ children: ReactElement[] }>
    const dash = (Array.isArray(el.props.children) ? el.props.children : [el.props.children]).find((c) => c && typeof c === 'object' && 'props' in c && 'aiRatesHint' in (c as ReactElement<object>).props) as ReactElement<{ aiRatesHint: boolean }> | undefined
    return dash?.props.aiRatesHint
  }
  it('true when the audience says so', async () => {
    ciRatesAudience.mockResolvedValue(true)
    expect(await hintFor()).toBe(true)
    expect(ciRatesAudience).toHaveBeenCalledTimes(1)
  })
  it('false when the audience is denied (Off, Pilot non-super, supervisor, no scope)', async () => {
    ciRatesAudience.mockResolvedValue(false)
    expect(await hintFor()).toBe(false)
  })
})

const ROWS = [{ sa_id: 'sa1', name: 'Ana' }, { sa_id: null, name: 'Ghost' }] as never
const ready = (rows: SaRateRow[]): RatesState<SaRateRow> => ({ status: 'ready', byId: new Map(rows.map((r) => [r.saId, r])) })
const mount = (rates: RatesState<SaRateRow>, showTable = false) =>
  render(<BySaSection rows={ROWS} rates={rates} onPickSa={() => {}} showTable={showTable} onToggleTable={() => {}} />)
const lastProps = () => bySaTable.mock.calls.at(-1)?.[0] as { aiRates: Map<string, SaRateRow> | null; coachingHrefFor?: (id: string) => string }

// MUTATION: pass `rates.byId` whenever status is ready (drop the `size > 0` test) -> the empty-map case red.
describe('BySaSection: AI rates reach the table only when there is data', () => {
  it('ready with rows ⇒ BySaTable gets the map and a coaching href builder; the note shows', () => {
    mount(ready([{ saId: 'sa1', checked: 6, proposed: 2, accepted: 1 }]))
    expect(lastProps().aiRates?.get('sa1')?.checked).toBe(6)
    expect(lastProps().coachingHrefFor?.('abc')).toBe('/dashboard/reports/securityassistant/critical-incident/stats/sa/abc/coaching')
    expect(screen.getByTestId('ci-ai-rates-note')).toHaveTextContent('AI rates count Critical Incidents by incident date in the selected range and ignore the other filters on this page. Under 5 checked reports shows counts instead of percentages.')
  })
  it.each([
    ['ready with an empty map (denied == no data)', { status: 'ready', byId: new Map() } as RatesState<SaRateRow>],
    ['off', { status: 'off' } as RatesState<SaRateRow>],
    ['loading', { status: 'loading' } as RatesState<SaRateRow>],
  ])('%s ⇒ BySaTable gets null, no coaching href, no note', (_n, state) => {
    mount(state)
    expect(lastProps().aiRates).toBeNull()
    expect(lastProps().coachingHrefFor).toBeUndefined()
    expect(screen.queryByTestId('ci-ai-rates-note')).toBeNull()
    expect(screen.queryByText(/AI rates couldn't be loaded|Range too long/)).toBeNull()
  })
  it('too_long and error each show one muted line and no columns', () => {
    const a = mount({ status: 'too_long' })
    expect(screen.getByText(/Range too long for AI rates/)).toBeInTheDocument()
    expect(lastProps().aiRates).toBeNull()
    a.unmount()
    mount({ status: 'error' })
    expect(screen.getByText("AI rates couldn't be loaded.")).toBeInTheDocument()
    expect(screen.queryByTestId('ci-ai-rates-note')).toBeNull()
  })
  it('table view: coaching links for every SA with an id (outside the card, which the table replaces); none in the default view', () => {
    const a = mount(ready([{ saId: 'sa1', checked: 6, proposed: 2, accepted: 1 }]), true)
    const links = screen.getByTestId('ci-ai-coaching-links').querySelectorAll('a')
    expect(Array.from(links).map((l) => l.getAttribute('href'))).toEqual(['/dashboard/reports/securityassistant/critical-incident/stats/sa/sa1/coaching'])
    a.unmount()
    mount(ready([{ saId: 'sa1', checked: 6, proposed: 2, accepted: 1 }]), false)
    expect(screen.queryByTestId('ci-ai-coaching-links')).toBeNull()
  })
})

describe('CiStatsDashboard: one hook call at the dashboard level', () => {
  it('calls useCiSaRates(params.from, params.to, aiRatesHint) and hands the state to BySaSection', () => {
    const src = readFileSync(join(__dirname, '../CiStatsDashboard.tsx'), 'utf8')
    expect(src.match(/useCiSaRates\(/g)).toHaveLength(1)
    expect(src).toContain('useCiSaRates(params.from, params.to, aiRatesHint)')
    expect(src).toContain('<BySaSection rows={r.by_sa} rates={saRates}')
    // not inside the lazily mounted section render function
    expect(src.indexOf('useCiSaRates(')).toBeLessThan(src.indexOf('<TieredSection id="now"'))
  })
})
