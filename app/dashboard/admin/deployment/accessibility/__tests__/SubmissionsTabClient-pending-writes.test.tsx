import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, act, fireEvent, screen } from '@testing-library/react'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { SUBMISSIONS_TAXONOMY } from '@/lib/accessibility/config'

const push = vi.fn()
const replace = vi.fn()
let currentQuery = 'tab=submissions'
// useSearchParams stays on the OLD query for the whole test: that is the lag a pending navigation causes.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace, refresh: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/accessibility',
  useSearchParams: () => new URLSearchParams(currentQuery),
}))
vi.mock('@/components/admin/queue-page/ExportCsvButton', () => ({ default: () => null }))
// A stand-in picker: one button that picks detachment d1.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: (p: { onChange?: (d: { id: string } | null) => void }) => <button type="button" onClick={() => p.onChange?.({ id: 'd1' })}>pick d1</button>,
}))

import SubmissionsTabClient from '../SubmissionsTabClient'
import type { SubmissionRow } from '@/lib/accessibility/loader'

const sections = (over: { loadFailed?: boolean; rows?: SubmissionRow[] } = {}) => SUBMISSIONS_TAXONOMY.map((taxonomy) => ({
  taxonomy, rows: over.rows ?? [], totalRows: over.rows?.length ?? 0, loadFailed: over.loadFailed, page: 1, perPage: 25, prevHref: null, nextHref: null,
}))
const renderClient = (over: Partial<React.ComponentProps<typeof SubmissionsTabClient>> = {}) => render(
  <SubmissionsTabClient
    sections={sections()} q="" from="" to="" sort={null} searchCapped={false} canViewEmployees={false}
    activeDetachment={null} activeDetachmentName={null} saGroupOptions={[]} activeSaGroup={null} activeSaGroupLabel={null} saGroupOverCap={false}
    {...over} />,
)
const lastQuery = (fn: typeof push) => new URLSearchParams(String(fn.mock.calls.at(-1)?.[0]).split('?')[1])

beforeEach(() => { currentQuery = 'tab=submissions'; push.mockReset(); replace.mockReset(); __resetUrlParamsOptimistic() })

// Failure caught (R1-B6, #2601): the scope picker wrote through useUrlParams but sort / search / dates built their URL from the lagging
// useSearchParams, so changing one right after a scope change navigated back to everyone's submissions (or lost the typed search).
describe('SubmissionsTabClient writes while a navigation is pending', () => {
  it('a sort change right after picking a detachment keeps the detachment', async () => {
    renderClient()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'pick d1' })) })
    await act(async () => { fireEvent.click(screen.getAllByTitle('Sort by Submitted')[0]) })
    const q = lastQuery(push)
    expect(q.get('detachment')).toBe('d1')
    expect(q.get('sort')).toBe('submittedAt:asc')
  })

  it('picking a detachment right after a search keeps the search', async () => {
    renderClient()
    const box = screen.getByRole('searchbox', { name: 'Search name or guard code…' })
    await act(async () => { fireEvent.change(box, { target: { value: 'dela cruz' } }); fireEvent.keyDown(box, { key: 'Enter' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'pick d1' })) })
    const q = lastQuery(push)
    expect(q.get('q')).toBe('dela cruz')
    expect(q.get('detachment')).toBe('d1')
  })
})

// Failure caught (#2603): the summary only showed for a detachment / SA group and its Clear all was the scope-only reset, so a search or a date
// window kept filtering after "Clear all" while the summary vanished: staff thought they were looking at everyone's submissions.
describe('SubmissionsTabClient result summary', () => {
  const FULL = 'tab=submissions&q=dela&from=2026-01-01&to=2026-02-01&detachment=d1&sagroup=g1&check=flagged&sort=submittedAt:asc&changed_page=2&no_changes_page=3'
  const full = { q: 'dela', from: '2026-01-01', to: '2026-02-01', activeDetachment: 'd1', activeDetachmentName: 'Alpha', activeCheck: 'flagged' as const }

  it('Clear all drops search, dates, scope, check and cursors in one write, keeping the sort', async () => {
    currentQuery = FULL
    renderClient(full)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Clear all filters' })) })
    expect(push).toHaveBeenCalledTimes(1)
    const q = lastQuery(push)
    for (const k of ['q', 'from', 'to', 'detachment', 'sagroup', 'check', 'changed_page', 'no_changes_page']) expect(q.has(k), k).toBe(false)
    expect(q.get('sort')).toBe('submittedAt:asc')
    expect(q.get('tab')).toBe('submissions')
  })

  it('shows for a search or date window alone, and each chip clears only its own params', async () => {
    currentQuery = FULL
    renderClient(full)
    expect(screen.getByRole('button', { name: 'Remove Search: dela filter' })).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove 2026-01-01 to 2026-02-01 filter' })) })
    const q = lastQuery(push)
    expect(q.has('from') || q.has('to')).toBe(false)
    expect(q.get('q')).toBe('dela')
    expect(q.get('detachment')).toBe('d1')
    expect(q.get('check')).toBe('flagged')
  })
})

// Failure caught: a submissions read that failed was shown as the empty section ("No submissions here yet."), so an empty history looked real.
describe('SubmissionsTabClient failed read', () => {
  it('a failed section shows the load-failed alert, not the empty state', () => {
    renderClient({ sections: sections({ loadFailed: true }) })
    expect(screen.getAllByText(/Couldn.t load these submissions/).length).toBe(2)
    expect(screen.queryByText('No submissions here yet.')).toBeNull()
  })

  it('CONTROL: a clean empty read shows the empty state and no alert', () => {
    renderClient()
    expect(screen.getAllByText('No submissions here yet.').length).toBeGreaterThan(0)
    expect(screen.queryByText(/Couldn.t load these submissions/)).toBeNull()
  })
})
