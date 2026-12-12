// The "who fills payroll hours here" tag on the DAR dashboard (Decision 13/23). It follows
// EFFECTIVE ownership: `dar_hours_owned_today` is an SQL fact, never derived from the
// `dar_owns_hours_from` column (right after Stop the column is NULL but today is still owned).
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('../DarRowActions', () => ({ DarRowActions: () => null }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))

import { DarDashboardTable } from '../DarDashboardTable'
import { computeDarReadiness } from '@/lib/dar/readiness'
import type { DarDashboardRow } from '@/lib/dar/list-dar-rows'

const TODAY = '2026-10-08'

const row = (over: Partial<DarDashboardRow>): DarDashboardRow => ({
  detachment_id: 'd1', detachment_name: 'Store One', client_id: null, store_group: null, group_label: null,
  client_label: null, is_dar_enabled: true, dar_owns_hours_from: null, dar_hours_owned_today: false,
  batch_id: null, batch_number: null, payroll_period: null, dmc_deadline_label: '—', dmc_overdue: false,
  payroll_release_label: '—', dar_status: 'not_started', submitted_at: null, submitted_by_name: null,
  mismatch_ds: null, mismatch_ns: null, total_active_posts: 0, posts_in_roster: 0, hidden_posts_count: 0,
  supervisors_count: 1, active_coverage_count: 0, supervisor_warning: false, can_open_count: 1,
  readiness: computeDarReadiness({
    activePosts: 0, supervisors: [{ status: 'on_duty', user_id: 'u1', linked_user_ids: null }], coverers: [], hasDutyWindows: true,
  }),
  completion_pct: null, completion_mode: null, pool_integrity_days: null, days_without: null, days_without_state: 'not_counted', never_filed: false, parent_detachment_id: null,
  ...over,
})

const mount = (rows: DarDashboardRow[], view: 'table' | 'cards' = 'table') =>
  render(
    <DarDashboardTable
      rows={rows} view={view} selected={new Set()} onToggleOne={() => {}} onToggleAll={() => {}}
      onOpenAudit={() => {}} today={TODAY}
    />,
  )
const tag = (text: string) => screen.getByText(text)

afterEach(cleanup)

describe.each(['table', 'cards'] as const)('DarDashboardTable hours tag (%s view)', (view) => {
  it('DAR owns hours from a date on or before today → "Hours: DAR from Oct 1" (indigo)', () => {
    mount([row({ dar_owns_hours_from: '2026-10-01', dar_hours_owned_today: true })], view)
    expect(tag('Hours: DAR from Oct 1').className).toContain('indigo')
  })

  it('ownership read failed (owned today false) but the start is in effect → still "Hours: DAR from Oct 1" (indigo)', () => {
    mount([row({ dar_owns_hours_from: '2026-10-01', dar_hours_owned_today: false })], view)
    expect(tag('Hours: DAR from Oct 1').className).toContain('indigo')
    expect(screen.queryByText('Hours: sound-offs')).toBeNull()
  })

  it('just stopped (column NULL, today still owned) → "Hours: DAR today · sound-offs from Oct 9" (indigo)', () => {
    mount([row({ dar_owns_hours_from: null, dar_hours_owned_today: true })], view)
    expect(tag('Hours: DAR today · sound-offs from Oct 9').className).toContain('indigo')
    expect(screen.queryByText('Hours: sound-offs')).toBeNull()
  })

  it('stopped today with a restart set → "Hours: DAR today · restarts Oct 12" (indigo), not "DAR from"', () => {
    mount([row({ dar_owns_hours_from: '2026-10-12', dar_hours_owned_today: true })], view)
    expect(tag('Hours: DAR today · restarts Oct 12').className).toContain('indigo')
    expect(screen.queryByText('Hours: DAR from Oct 12')).toBeNull()
  })

  it('a future start, today not owned → "Hours: DAR from Oct 9" (zinc)', () => {
    mount([row({ dar_owns_hours_from: '2026-10-09', dar_hours_owned_today: false })], view)
    const t = tag('Hours: DAR from Oct 9')
    expect(t.className).toContain('zinc')
    expect(t.className).not.toContain('indigo')
  })

  it('no start date, today not owned → "Hours: sound-offs" (zinc)', () => {
    mount([row({})], view)
    expect(tag('Hours: sound-offs').className).toContain('zinc')
  })

  it('a site switched off today whose DAR still owns today keeps a tag; a plain non-enrolled site has none', () => {
    mount([
      row({ detachment_id: 'off-today', detachment_name: 'Off Today', is_dar_enabled: false, dar_hours_owned_today: true }),
      row({ detachment_id: 'plain', detachment_name: 'Plain', is_dar_enabled: false, dar_hours_owned_today: false }),
    ], view)
    expect(screen.getAllByText(/^Hours: /)).toHaveLength(1)
    expect(tag('Hours: DAR today · sound-offs from Oct 9')).toBeInTheDocument()
  })
})
