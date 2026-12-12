// app/dashboard/admin/settings/__tests__/AiGrammarTab.test.tsx
//
// 2d (Codex #5): after a batch release the tab shows the SERVER's current-month
// budget, never `spend - releasedUsd`. A released batch can belong to an earlier
// month, so subtracting it client-side understated this month's spend; and a
// later cap save (which revalidates the page) would have subtracted it twice.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyGrammarUsage } from '@/lib/ai-grammar/usage-line'
import AiGrammarTab, { type AiGrammarSettingsData } from '../AiGrammarTab'

const actions = vi.hoisted(() => ({
  saveAiGrammarMode: vi.fn(), saveAiGrammarBudget: vi.fn(), releaseUnknownGrammarBatch: vi.fn(),
  saveAiGrammarSlotCap: vi.fn(), resetAiGrammarSlot: vi.fn(), saveAiGrammarSlotFirst: vi.fn(), saveAiGrammarSlotLabel: vi.fn(),
  addAiGrammarPilotTester: vi.fn(), removeAiGrammarPilotTester: vi.fn(), loadAiGrammarPilotTesters: vi.fn(),
}))
vi.mock('../actions', () => actions)

// The API accounts panel (pool mode) refreshes through useSafeRefresh, which needs a mounted app router.
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn(), noteServerReached: vi.fn() }))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const BATCH_ID = '11111111-2222-4333-8444-555555555555'
const BUDGET = { capUsd: 50, spendUsd: 35, filingPaused: true, reviewPaused: false, unavailable: false }

function makeData(budget: AiGrammarSettingsData['budget']): AiGrammarSettingsData {
  return {
    seededKeys: ['ci_review'],
    pilotTesters: { testers: [], unavailable: false },
    testerCandidates: [],
    modes: { ci_review: 'on' } as AiGrammarSettingsData['modes'],
    usage: emptyGrammarUsage(),
    budget,
    unknownBatches: {
      batches: [{ id: BATCH_ID, createdAt: '2026-09-28T02:00:00.000Z', reservedUsd: 5, ageHours: 168 }],
      totalReservedUsd: 5,
    },
    metrics: { available: false },
    spendHistory: { available: false },
    configured: true,
    uirApiKeyEnv: 'ANTHROPIC_API_KEY',
    apiKeyAccounts: { main: 'main-acct@example.test', uir: 'uir-acct@example.test' },
  }
}

beforeEach(() => { vi.clearAllMocks(); actions.loadAiGrammarPilotTesters.mockResolvedValue({ roster: { testers: [], unavailable: false } }) })
afterEach(() => { cleanup() })

describe('AiGrammarTab — budget after releasing an unknown batch', () => {
  it('keeps the server current-month spend (no client subtraction) and does not double-subtract after a cap-save re-render', async () => {
    // A September batch released in October: the server's October spend is unchanged.
    actions.releaseUnknownGrammarBatch.mockResolvedValue({ success: true, releasedUsd: 5, budget: { ...BUDGET } })
    const user = userEvent.setup()
    const { rerender } = render(<AiGrammarTab data={makeData({ ...BUDGET })} />)
    expect(screen.getByText(/≈ \$35\.00 of \$50\.00/)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Release' }))
    await user.click(screen.getByRole('button', { name: 'Yes, release' }))
    await waitFor(() => expect(actions.releaseUnknownGrammarBatch).toHaveBeenCalledWith(BATCH_ID))
    await waitFor(() => expect(screen.queryByText(/with unknown outcome/)).not.toBeInTheDocument())

    // Spend is still $35 (NOT $30) and the filing-paused banner is still up.
    expect(screen.getByText(/≈ \$35\.00 of \$50\.00/)).toBeInTheDocument()
    expect(screen.queryByText(/≈ \$30\.00/)).not.toBeInTheDocument()
    expect(screen.getByText(/Filing checks paused at 70%/)).toBeInTheDocument()
    expect(toast.success).toHaveBeenCalledWith('Batch released — $5.00 returned to budget.')

    // A later revalidate (e.g. after a cap save) hands the tab a NEW data object
    // with spend 36 — that supersedes the release-time budget outright.
    rerender(<AiGrammarTab data={makeData({ ...BUDGET, spendUsd: 36 })} />)
    expect(screen.getByText(/≈ \$36\.00 of \$50\.00/)).toBeInTheDocument()
  })

  it('shows the fresh server budget when the release did move this month\'s spend', async () => {
    actions.releaseUnknownGrammarBatch.mockResolvedValue({
      success: true, releasedUsd: 5, budget: { capUsd: 50, spendUsd: 30, filingPaused: false, reviewPaused: false, unavailable: false },
    })
    const user = userEvent.setup()
    render(<AiGrammarTab data={makeData({ ...BUDGET })} />)
    await user.click(screen.getByRole('button', { name: 'Release' }))
    await user.click(screen.getByRole('button', { name: 'Yes, release' }))
    await waitFor(() => expect(screen.getByText(/≈ \$30\.00 of \$50\.00/)).toBeInTheDocument())
    expect(screen.queryByText(/Filing checks paused at 70%/)).not.toBeInTheDocument()
  })

  it('leaves the shown budget alone when the release carries no budget (server read unavailable)', async () => {
    actions.releaseUnknownGrammarBatch.mockResolvedValue({ success: true, releasedUsd: 5 })
    const user = userEvent.setup()
    render(<AiGrammarTab data={makeData({ ...BUDGET })} />)
    await user.click(screen.getByRole('button', { name: 'Release' }))
    await user.click(screen.getByRole('button', { name: 'Yes, release' }))
    await waitFor(() => expect(screen.queryByText(/with unknown outcome/)).not.toBeInTheDocument())
    expect(screen.getByText(/≈ \$35\.00 of \$50\.00/)).toBeInTheDocument()
  })
})

describe('AiGrammarTab — which API key each report type uses', () => {
  const keyList = () => within(screen.getByRole('list', { name: 'API key per report type' }))

  it('a separate UIR key is set ⇒ UIRs name it; the other report types name the main key', () => {
    const { container } = render(<AiGrammarTab data={{ ...makeData({ ...BUDGET }), uirApiKeyEnv: 'ANTHROPIC_API_KEY_UIR' }} />)
    expect(screen.getByText('Which API key each report type uses')).toBeInTheDocument()
    expect(keyList().getByText(/UIRs:.*separate UIR key/)).toHaveTextContent('UIRs: separate UIR key (ANTHROPIC_API_KEY_UIR) · bills uir-acct@example.test')
    expect(keyList().getByText(/Critical Incidents, IAS records, Inspections and DAR/)).toHaveTextContent('main key (ANTHROPIC_API_KEY) · bills main-acct@example.test')
    expect(container.textContent).not.toMatch(/sk-ant/)
  })

  it('no separate UIR key ⇒ UIRs fall back to the main key and say so', () => {
    const { container } = render(<AiGrammarTab data={{ ...makeData({ ...BUDGET }), uirApiKeyEnv: 'ANTHROPIC_API_KEY' }} />)
    expect(keyList().getByText(/^UIRs:/)).toHaveTextContent('UIRs: main key (ANTHROPIC_API_KEY) — no separate UIR key set · bills main-acct@example.test')
    expect(keyList().getByText(/Critical Incidents, IAS records, Inspections and DAR/)).toHaveTextContent('main key (ANTHROPIC_API_KEY)')
    expect(container.textContent).not.toMatch(/ANTHROPIC_API_KEY_UIR/)
    expect(container.textContent).not.toMatch(/sk-ant/)
  })
})

describe('AiGrammarTab — which API key each report type uses, in pool mode', () => {
  const keyText = () => screen.getByRole('list', { name: 'API key per report type' }).textContent ?? ''
  const slot = (n: 1 | 2, label: string) => ({ slot: n, label, capUsd: 200, spendUsd: 0, enabled: true, configured: true, status: 'active' as const, exhaustedReason: null, monthResetsOn: null })
  const pool = (order: (1 | 2)[]): NonNullable<AiGrammarSettingsData['keyPool']> => ({
    enabled: true, monthPht: '2026-12', slots: [slot(1, 'Personal'), slot(2, 'eaglewatch9002')], order, pick: { slot: order[0], reason: 'ok' } as never,
  })
  const poolData = (order: (1 | 2)[]): AiGrammarSettingsData => ({
    ...makeData({ ...BUDGET }), uirApiKeyEnv: 'ANTHROPIC_API_KEY', keyPool: pool(order),
    apiKeyAccounts: { main: 'Personal', uir: 'eaglewatch9002' },
  })

  it('names the account used first and the fallback instead of claiming slot 1 bills every report type', () => {
    render(<AiGrammarTab data={poolData([2, 1])} />)
    const text = keyText()
    expect(text).toMatch(/eaglewatch9002 first, then Personal/)
    expect(text).not.toMatch(/main key/)
  })

  it('follows the stored order (slot 1 first)', () => {
    render(<AiGrammarTab data={poolData([1, 2])} />)
    expect(keyText()).toMatch(/Personal first, then eaglewatch9002/)
  })

  it('pool mode but the account view could not be read ⇒ a neutral line, never the single-key text', () => {
    render(<AiGrammarTab data={{ ...poolData([2, 1]), poolMode: true, keyPool: null }} />)
    const text = keyText()
    expect(text).toMatch(/All report types: both accounts under API accounts \(order unavailable right now\)/)
    expect(text).not.toMatch(/main key|ANTHROPIC_API_KEY|bills/)
  })

  it('pool mode but a slot row is missing ⇒ the same neutral line', () => {
    const view = pool([2, 1])
    render(<AiGrammarTab data={{ ...poolData([2, 1]), poolMode: true, keyPool: { ...view, slots: [view.slots[0]] } }} />)
    expect(keyText()).toMatch(/order unavailable right now/)
    expect(keyText()).not.toMatch(/main key/)
  })

  it('single-key mode (no pool flag) keeps the main-key text', () => {
    render(<AiGrammarTab data={{ ...makeData({ ...BUDGET }), uirApiKeyEnv: 'ANTHROPIC_API_KEY', keyPool: null, poolMode: false }} />)
    expect(keyText()).toMatch(/main key \(ANTHROPIC_API_KEY\)/)
    expect(keyText()).not.toMatch(/order unavailable/)
  })
})

describe('AiGrammarTab — Usage this month (PHT)', () => {
  const live = { kind: 'uir', stage: 'review', path: 'live', apiKey: 'main', calls: 12, okCalls: 10, failedCalls: 2, costUsd: 3.5, latencyN: 10, p50Ms: 4200, p90Ms: 12400 } as const
  const batch = { kind: 'uir', stage: 'review', path: 'batch', apiKey: 'main', calls: 5, okCalls: 5, failedCalls: 0, costUsd: 1, latencyN: 0, p50Ms: null, p90Ms: null } as const
  const filingFew = { kind: 'dar', stage: 'filing', path: 'live', apiKey: 'main', calls: 3, okCalls: 3, failedCalls: 0, costUsd: 0.3, latencyN: 3, p50Ms: 3000, p90Ms: 3500 } as const
  const withMetrics = (metrics: AiGrammarSettingsData['metrics'], budget = BUDGET): AiGrammarSettingsData =>
    ({ ...makeData(budget), seededKeys: ['ci_review', 'uir_review', 'dar_filing'], metrics })

  it('hides the whole section when metrics are unavailable', () => {
    render(<AiGrammarTab data={makeData({ ...BUDGET })} />)
    expect(screen.queryByText('Usage this month (PHT)')).not.toBeInTheDocument()
  })

  it('renders one row per report type with checks, spend, failures and wait, grouped At review / At filing', () => {
    render(<AiGrammarTab data={withMetrics({ available: true, rows: [live, batch, filingFew], month: { day: 10, daysInMonth: 30 } })} />)
    const section = screen.getByRole('heading', { name: 'Usage this month (PHT)' }).parentElement as HTMLElement
    const review = within(within(section).getByRole('list', { name: 'Usage at review' }))
    const uir = review.getByText('UIRs').closest('li') as HTMLElement
    expect(within(uir).getByText('12 live · 5 overnight')).toBeInTheDocument()
    expect(within(uir).getByText('$4.50')).toBeInTheDocument()
    expect(within(uir).getByText('2 (12%)')).toBeInTheDocument()
    expect(within(uir).getByText('about 4.2 s · most within 12 s')).toBeInTheDocument()
    // A seeded switch with no calls still gets a (zero) row.
    const ci = review.getByText('Critical Incidents').closest('li') as HTMLElement
    expect(within(ci).getByText('0 live')).toBeInTheDocument()
    expect(within(ci).getByText('not enough checks yet')).toBeInTheDocument()
    // Filing group: DAR has only 3 successful live calls => gate.
    const dar = within(within(section).getByRole('list', { name: 'Usage at filing' })).getByText('DAR').closest('li') as HTMLElement
    expect(within(dar).getByText('not enough checks yet')).toBeInTheDocument()
  })

  it('projects month-end spend against the cap, grey when comfortably under', () => {
    // $4.80 spend (the live budget line) over 10 of 30 days => $14.40 of a $50 cap.
    render(<AiGrammarTab data={withMetrics({ available: true, rows: [live, batch, filingFew], month: { day: 10, daysInMonth: 30 } }, { ...BUDGET, spendUsd: 4.8 })} />)
    const line = screen.getByText(/On track for/)
    expect(line).toHaveTextContent('On track for ≈ $14.40 of $50.00 cap by month end.')
    expect(line).not.toHaveClass('text-amber-900')
  })

  it('turns the projection amber when it passes 80% of the cap', () => {
    render(<AiGrammarTab data={withMetrics({ available: true, rows: [{ ...live, costUsd: 20 }], month: { day: 10, daysInMonth: 30 } }, { ...BUDGET, spendUsd: 20 })} />)
    const line = screen.getByText(/On track for/)
    expect(line).toHaveTextContent('≈ $60.00 of $50.00 cap')
    expect(line).toHaveClass('text-amber-900')
  })

  it('forecasts from the live budget spend, not the metrics rows', () => {
    // Budget line says $15 spent; day 10 of 30 => $45 (rows alone would give $14.40... wrong source).
    render(<AiGrammarTab data={withMetrics({ available: true, rows: [live, batch, filingFew], month: { day: 10, daysInMonth: 30 } }, { ...BUDGET, spendUsd: 15 })} />)
    expect(screen.getByText(/On track for/)).toHaveTextContent('≈ $45.00 of $50.00 cap')
  })

  it('after a release, the forecast and the usage rows follow the fresh budget and metrics (no contradiction with the budget line)', async () => {
    const month = { day: 10, daysInMonth: 30 }
    const stuck = { ...live, costUsd: 15, calls: 12, failedCalls: 0, okCalls: 12 }
    const released = { ...live, costUsd: 0, calls: 12, failedCalls: 12, okCalls: 0 }
    actions.releaseUnknownGrammarBatch.mockResolvedValue({
      success: true, releasedUsd: 15,
      budget: { capUsd: 50, spendUsd: 20, filingPaused: false, reviewPaused: false, unavailable: false },
      metrics: { available: true, rows: [released, { ...filingFew, costUsd: 20 }], month },
    })
    const user = userEvent.setup()
    render(<AiGrammarTab data={withMetrics({ available: true, rows: [stuck, { ...filingFew, costUsd: 20 }], month }, { ...BUDGET, spendUsd: 35 })} />)
    expect(screen.getByText(/On track for/)).toHaveTextContent('≈ $105.00 of $50.00 cap')
    const uirRow = () => within(screen.getByRole('list', { name: 'Usage at review' })).getByText('UIRs').closest('li') as HTMLElement
    expect(within(uirRow()).getByText('$15.00')).toBeInTheDocument()
    expect(within(uirRow()).getByText('0', { selector: 'dd' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Release' }))
    await user.click(screen.getByRole('button', { name: 'Yes, release' }))
    await waitFor(() => expect(screen.getByText(/On track for/)).toHaveTextContent('≈ $60.00 of $50.00 cap'))
    expect(screen.getByText(/≈ \$20\.00 of \$50\.00/)).toBeInTheDocument()
    expect(within(uirRow()).getByText('$0.00')).toBeInTheDocument()
    expect(within(uirRow()).getByText('12 (100%)')).toBeInTheDocument()
  })

  it('a release that carries no metrics keeps the rows shown, but the forecast still follows the fresh budget', async () => {
    const month = { day: 10, daysInMonth: 30 }
    actions.releaseUnknownGrammarBatch.mockResolvedValue({
      success: true, releasedUsd: 15,
      budget: { capUsd: 50, spendUsd: 20, filingPaused: false, reviewPaused: false, unavailable: false },
    })
    const user = userEvent.setup()
    render(<AiGrammarTab data={withMetrics({ available: true, rows: [{ ...live, costUsd: 35 }], month }, { ...BUDGET, spendUsd: 35 })} />)
    await user.click(screen.getByRole('button', { name: 'Release' }))
    await user.click(screen.getByRole('button', { name: 'Yes, release' }))
    await waitFor(() => expect(screen.getByText(/On track for/)).toHaveTextContent('≈ $60.00 of $50.00 cap'))
    expect(screen.getByText('$35.00')).toBeInTheDocument()
  })

  it('fresh server data after a release supersedes the release-time metrics', async () => {
    const month = { day: 10, daysInMonth: 30 }
    actions.releaseUnknownGrammarBatch.mockResolvedValue({
      success: true, releasedUsd: 15,
      budget: { capUsd: 50, spendUsd: 20, filingPaused: false, reviewPaused: false, unavailable: false },
      metrics: { available: true, rows: [{ ...live, costUsd: 20 }], month },
    })
    const user = userEvent.setup()
    const { rerender } = render(<AiGrammarTab data={withMetrics({ available: true, rows: [{ ...live, costUsd: 35 }], month }, { ...BUDGET, spendUsd: 35 })} />)
    await user.click(screen.getByRole('button', { name: 'Release' }))
    await user.click(screen.getByRole('button', { name: 'Yes, release' }))
    await waitFor(() => expect(screen.getByText('$20.00')).toBeInTheDocument())
    rerender(<AiGrammarTab data={withMetrics({ available: true, rows: [{ ...live, costUsd: 22 }], month }, { ...BUDGET, spendUsd: 22 })} />)
    expect(screen.getByText('$22.00')).toBeInTheDocument()
    expect(screen.queryByText('$20.00')).not.toBeInTheDocument()
  })

  it('skips the projection when the budget read is unavailable, but still lists the rows', () => {
    render(<AiGrammarTab data={withMetrics({ available: true, rows: [live], month: { day: 10, daysInMonth: 30 } }, { ...BUDGET, unavailable: true })} />)
    expect(screen.queryByText(/On track for/)).not.toBeInTheDocument()
    expect(screen.getByText('about 4.2 s · most within 12 s')).toBeInTheDocument()
  })

  it('says so when nothing has run and no switch is seeded', () => {
    render(<AiGrammarTab data={{ ...withMetrics({ available: true, rows: [], month: { day: 1, daysInMonth: 30 } }), seededKeys: [] }} />)
    expect(screen.getByText('No AI checks yet this month.')).toBeInTheDocument()
  })
})

describe('AiGrammarTab — Spend by month (PHT)', () => {
  const r = (o: Partial<{ kind: string; stage: string; path: string; apiKey: string; calls: number; costUsd: number }>) =>
    ({ kind: 'uir', stage: 'review', path: 'live', apiKey: 'main', calls: 1, okCalls: 1, failedCalls: 0, costUsd: 0, latencyN: 0, p50Ms: null, p90Ms: null, ...o }) as never
  const history: AiGrammarSettingsData['spendHistory'] = {
    available: true,
    months: [
      { month: '2026-11', rows: [r({ costUsd: 3.5 }), r({ path: 'batch', costUsd: 1 }), r({ kind: 'dar', stage: 'filing', costUsd: 0.3 })] },
      { month: '2026-10', rows: [r({ kind: 'ci', costUsd: 12.345 })] },
      { month: '2026-09', rows: [] },
    ],
  }
  const withHistory = (spendHistory: AiGrammarSettingsData['spendHistory']): AiGrammarSettingsData => ({ ...makeData({ ...BUDGET }), spendHistory })

  it('is hidden when the history is unavailable', () => {
    render(<AiGrammarTab data={withHistory({ available: false })} />)
    expect(screen.queryByText('Spend by month (PHT)')).not.toBeInTheDocument()
  })

  it('renders a row per month (newest first), a column per report type and stage, and a Total', () => {
    render(<AiGrammarTab data={withHistory(history)} />)
    const table = within(screen.getByRole('table'))
    const headers = table.getAllByRole('columnheader').map((h) => h.textContent)
    expect(headers).toEqual(['Month', 'Critical IncidentsAt review', 'UIRsAt review', 'DARAt filing', 'Total'])
    const rows = table.getAllByRole('row').slice(1)
    expect(rows.map((x) => within(x).getByRole('rowheader').textContent)).toEqual(['Nov 2026', 'Oct 2026', 'Sep 2026'])
    expect(within(rows[0]).getAllByRole('cell').map((c) => c.textContent)).toEqual(['$0.00', '$4.50', '$0.30', '$4.80'])
    expect(within(rows[1]).getAllByRole('cell').map((c) => c.textContent)).toEqual(['$12.35', '$0.00', '$0.00', '$12.35'])
    expect(within(rows[2]).getAllByRole('cell').map((c) => c.textContent)).toEqual(['$0.00', '$0.00', '$0.00', '$0.00'])
  })

  it('scrolls inside its own container so the page never scrolls sideways on a phone', () => {
    render(<AiGrammarTab data={withHistory(history)} />)
    expect(screen.getByRole('table').parentElement).toHaveClass('overflow-x-auto')
  })

  it('after a release, swaps in the fresh history (and fresh server data supersedes it)', async () => {
    const fresh: AiGrammarSettingsData['spendHistory'] = { available: true, months: [{ month: '2026-11', rows: [r({ costUsd: 0.5 })] }] }
    actions.releaseUnknownGrammarBatch.mockResolvedValue({ success: true, releasedUsd: 5, budget: { ...BUDGET }, spendHistory: fresh })
    const user = userEvent.setup()
    const base = withHistory({ available: true, months: [{ month: '2026-11', rows: [r({ costUsd: 5.5 })] }] })
    const { rerender } = render(<AiGrammarTab data={base} />)
    expect(within(screen.getByRole('table')).getAllByRole('cell').map((c) => c.textContent)).toEqual(['$5.50', '$5.50'])
    await user.click(screen.getByRole('button', { name: 'Release' }))
    await user.click(screen.getByRole('button', { name: 'Yes, release' }))
    await waitFor(() => expect(within(screen.getByRole('table')).getAllByRole('cell').map((c) => c.textContent)).toEqual(['$0.50', '$0.50']))
    rerender(<AiGrammarTab data={withHistory({ available: true, months: [{ month: '2026-11', rows: [r({ costUsd: 0.75 })] }] })} />)
    expect(within(screen.getByRole('table')).getAllByRole('cell').map((c) => c.textContent)).toEqual(['$0.75', '$0.75'])
  })
})

describe('AiGrammarTab — which Anthropic account each key bills', () => {
  const keyList = () => within(screen.getByRole('list', { name: 'API key per report type' }))
  const row = (o: Record<string, unknown>) =>
    ({ kind: 'uir', stage: 'review', path: 'live', apiKey: 'main', calls: 2, okCalls: 2, failedCalls: 0, costUsd: 1, latencyN: 0, p50Ms: null, p90Ms: null, ...o }) as never
  const month = { day: 10, daysInMonth: 30 }
  const withRows = (rows: unknown[], extra: Partial<AiGrammarSettingsData> = {}): AiGrammarSettingsData =>
    ({ ...makeData({ ...BUDGET }), seededKeys: ['ci_review', 'uir_review'], metrics: { available: true, rows: rows as never, month }, ...extra })

  it('with no account env vars the card falls back to the "main key" / "UIR key" labels', () => {
    render(<AiGrammarTab data={{ ...makeData({ ...BUDGET }), uirApiKeyEnv: 'ANTHROPIC_API_KEY_UIR', apiKeyAccounts: { main: 'main key', uir: 'UIR key' } }} />)
    expect(keyList().getByText(/^UIRs:/)).toHaveTextContent('UIRs: separate UIR key (ANTHROPIC_API_KEY_UIR) · bills UIR key')
    expect(keyList().getByText(/Critical Incidents, IAS records/)).toHaveTextContent('main key (ANTHROPIC_API_KEY) · bills main key')
  })

  it('Usage lists a "By account" row per account with spend and checks (main first)', () => {
    render(<AiGrammarTab data={withRows([
      row({ kind: 'ci', calls: 5, costUsd: 4.5 }), row({ apiKey: 'uir', calls: 3, costUsd: 1.25 }), row({ apiKey: 'uir', path: 'batch', calls: 1, costUsd: 0.25 }),
    ])} />)
    const items = within(screen.getByRole('list', { name: 'Usage by Anthropic account' })).getAllByRole('listitem')
    expect(items.map((i) => i.textContent)).toEqual([
      'main-acct@example.test · main key · Spend: $4.50 · Checks: 5',
      'uir-acct@example.test · UIR key · Spend: $1.50 · Checks: 4',
    ])
  })

  it('a single account in use still gets its By account row; no rows ⇒ no By account heading', () => {
    const { unmount } = render(<AiGrammarTab data={withRows([row({ calls: 2, costUsd: 3 })])} />)
    expect(within(screen.getByRole('list', { name: 'Usage by Anthropic account' })).getAllByRole('listitem')).toHaveLength(1)
    unmount()
    render(<AiGrammarTab data={withRows([])} />)
    expect(screen.queryByText('By account')).not.toBeInTheDocument()
  })

  it('Spend by month gets an "Account total" column per account, before Total, when two accounts have spend', () => {
    const history: AiGrammarSettingsData['spendHistory'] = {
      available: true,
      months: [{ month: '2026-11', rows: [row({ kind: 'ci', costUsd: 2 }), row({ apiKey: 'uir', costUsd: 1.5 })] }],
    }
    render(<AiGrammarTab data={{ ...makeData({ ...BUDGET }), spendHistory: history }} />)
    const table = within(screen.getByRole('table'))
    expect(table.getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Month', 'Critical IncidentsAt review', 'UIRsAt review', 'main-acct@example.testAccount total', 'uir-acct@example.testAccount total', 'Total',
    ])
    expect(table.getAllByRole('row')[1]).toHaveTextContent('Nov 2026')
    expect(within(table.getAllByRole('row')[1]).getAllByRole('cell').map((c) => c.textContent)).toEqual(['$2.00', '$1.50', '$2.00', '$1.50', '$3.50'])
    expect(screen.getByRole('table').parentElement).toHaveClass('overflow-x-auto')
  })
})

// #2546: the owner adds a test guard from the list and must see the McDo warning before doing so.
describe('AiGrammarTab — pilot testers', () => {
  const GUARD = { userId: '66666666-7777-4888-8999-000000000001', email: 'guard+synthetic@example.test', fullName: 'Test Guard', roles: ['guard'] }
  const OTHER = { userId: '66666666-7777-4888-8999-000000000002', email: 'other+synthetic@example.test', fullName: 'Other Person', roles: ['sa'] }

  it('shows the McDo warning and the pilot label', () => {
    render(<AiGrammarTab data={makeData({ ...BUDGET })} />)
    expect(screen.getByText(/Pick testers outside McDo stores: a test UIR at a McDo store can be sent to McDo's form\./)).toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Super admins and pilot testers (pilot)' })).toBeInTheDocument()
  })

  it('searches the candidates, adds one through the action and lists it; the fresh list from the server wins', async () => {
    actions.addAiGrammarPilotTester.mockResolvedValue({ success: true, roster: { testers: [{ userId: GUARD.userId, email: GUARD.email, fullName: GUARD.fullName, addedAt: '2026-11-27T00:00:00Z' }], unavailable: false } })
    const user = userEvent.setup()
    render(<AiGrammarTab data={{ ...makeData({ ...BUDGET }), testerCandidates: [GUARD, OTHER] }} />)
    await user.type(screen.getByLabelText('Add a tester'), 'guard')
    expect(screen.queryByRole('button', { name: /Add Other Person/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add Test Guard as a pilot tester' }))
    await waitFor(() => expect(actions.addAiGrammarPilotTester).toHaveBeenCalledWith(GUARD.userId))
    expect(await screen.findByRole('button', { name: 'Remove Test Guard from pilot testers' })).toBeInTheDocument()
  })

  it('a refused add (not a super admin) shows the server error and lists nobody', async () => {
    actions.addAiGrammarPilotTester.mockResolvedValue({ error: 'Forbidden — Super Admin only.' })
    const user = userEvent.setup()
    render(<AiGrammarTab data={{ ...makeData({ ...BUDGET }), testerCandidates: [GUARD] }} />)
    await user.type(screen.getByLabelText('Add a tester'), 'guard')
    await user.click(screen.getByRole('button', { name: 'Add Test Guard as a pilot tester' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Forbidden — Super Admin only.'))
    expect(screen.getByText('No pilot testers yet.')).toBeInTheDocument()
  })

  const LISTED = { userId: GUARD.userId, email: GUARD.email, fullName: GUARD.fullName, addedAt: '2026-11-27T00:00:00Z' }
  const withRoster = (pilotTesters: AiGrammarSettingsData['pilotTesters']) => ({ ...makeData({ ...BUDGET }), pilotTesters, testerCandidates: [GUARD] })

  // A failed roster read must not read as "nobody is a tester" while the accounts still get pilot features.
  it('an unavailable roster says so and offers Retry instead of "No pilot testers yet"', async () => {
    actions.loadAiGrammarPilotTesters.mockResolvedValue({ roster: { testers: [LISTED], unavailable: false } })
    const user = userEvent.setup()
    render(<AiGrammarTab data={withRoster({ testers: [], unavailable: true })} />)
    expect(screen.queryByText('No pilot testers yet.')).not.toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded')
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('button', { name: 'Remove Test Guard from pilot testers' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  // Switching tabs remounts the tab from the original page props: it must re-read, or an added/removed tester is shown wrongly.
  it('re-reads the roster when the tab opens, so a tester changed since the page loaded is shown', async () => {
    actions.loadAiGrammarPilotTesters.mockResolvedValue({ roster: { testers: [LISTED], unavailable: false } })
    render(<AiGrammarTab data={withRoster({ testers: [], unavailable: false })} />)
    expect(await screen.findByRole('button', { name: 'Remove Test Guard from pilot testers' })).toBeInTheDocument()
  })

  // After a remount the page props predate any change made since: a failed on-open read must say so, not show them as current.
  it.each([['rejects', () => Promise.reject(new Error('network'))], ['returns an error', () => Promise.resolve({ error: 'x' })]])('an on-open re-read that %s marks the roster stale with Retry', async (_n, answer) => {
    actions.loadAiGrammarPilotTesters.mockImplementation(answer)
    render(<AiGrammarTab data={withRoster({ testers: [], unavailable: false })} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded')
    expect(screen.queryByText('No pilot testers yet.')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('a failed re-read after a successful add keeps the confirmed list and flags it', async () => {
    actions.loadAiGrammarPilotTesters.mockResolvedValue({ error: 'x' })
    actions.removeAiGrammarPilotTester.mockResolvedValue({ success: true, roster: { testers: [], unavailable: true } })
    const user = userEvent.setup()
    render(<AiGrammarTab data={withRoster({ testers: [LISTED], unavailable: false })} />)
    await user.click(screen.getByRole('button', { name: 'Remove Test Guard from pilot testers' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Tester removed.'))
    expect(screen.getByRole('button', { name: 'Remove Test Guard from pilot testers' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('may be out of date')
  })

  // The write may have landed even though the call rejected: the list must be re-read, not left stale.
  it('a rejected add re-reads the roster', async () => {
    actions.addAiGrammarPilotTester.mockRejectedValue(new Error('network'))
    const user = userEvent.setup()
    render(<AiGrammarTab data={withRoster({ testers: [], unavailable: false })} />)
    actions.loadAiGrammarPilotTesters.mockClear()
    actions.loadAiGrammarPilotTesters.mockResolvedValue({ roster: { testers: [LISTED], unavailable: false } })
    await user.type(screen.getByLabelText('Add a tester'), 'guard')
    await user.click(screen.getByRole('button', { name: 'Add Test Guard as a pilot tester' }))
    expect(await screen.findByRole('button', { name: 'Remove Test Guard from pilot testers' })).toBeInTheDocument()
  })
})
