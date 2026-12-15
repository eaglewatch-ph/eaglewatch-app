import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/admin/human-resources/employees/e1',
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
vi.mock('@/components/admin/profile/ProfileHeaderCard', () => ({ default: () => <div data-testid="header" /> }))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))
vi.mock('../EmployeeSearchBar', () => ({ default: () => null }))

import EmployeeProfile from '../EmployeeProfile'
import { readFailed } from '../read-status'
import { getLastAction } from '../last-action'
import { TooltipProvider } from '@/components/ui/tooltip'

beforeEach(() => {
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(cleanup)

const renderIt = (initialTab: string, over: Record<string, unknown> = {}) =>
  render(
    <TooltipProvider><EmployeeProfile
      employee={{ id: 'e1', full_name: 'Test Guard', employee_type: 'guard', status: 'on_duty', guard_code: 'G1' } as never}
      detachmentName="Det 1" dependents={[]} contacts={[]} employmentHistory={[]}
      lastReport={null as never} today="2026-11-14" nowMs={Date.UTC(2026, 10, 14)}
      initialTab={initialTab} {...over}
    /></TooltipProvider>,
  )

// Failure caught: a failed dependents / contacts / enrollment read rendered as an empty table or "Not enrolled in training".
describe('EmployeeProfile failed reads', () => {
  it('deny: failed dependents and contacts reads show alerts on the Personal tab, not empty tables', () => {
    renderIt('Personal', { dependentsFailed: true, contactsFailed: true })
    expect(screen.getByText("Couldn't load the dependents")).toBeTruthy()
    expect(screen.getByText("Couldn't load the contact numbers")).toBeTruthy()
  })
  it('allow: good reads show no alert on the Personal tab', () => {
    renderIt('Personal')
    expect(screen.queryByRole('alert')).toBeNull()
  })
  // Failure caught: an empty dependents read drawing a headed table with nothing under it (the old "No records" row), which also hid
  // that a dependent WAS on file once the list had rows.
  it('allow: an empty dependents list reads as a sentence with no table; a dependent is listed', () => {
    renderIt('Personal')
    expect(screen.getByText('No dependents on file.')).toBeTruthy()
    expect(screen.queryByText('Birth date')).toBeNull()
    cleanup()
    renderIt('Personal', { dependents: [{ id: 'd1', name: 'Sample Dependent', relation: 'Child', birth_date: '2015-03-02' }] })
    expect(screen.queryByText('No dependents on file.')).toBeNull()
    expect(screen.getAllByText('Sample Dependent').length).toBeGreaterThan(0)
  })
  it('deny: a failed enrollment read does not say "Not enrolled in training"', () => {
    renderIt('Training', { trainingFailed: true })
    expect(screen.getByText("Couldn't load the training enrollments")).toBeTruthy()
    expect(screen.queryByText('Not enrolled in training.')).toBeNull()
  })
  it('allow: an empty but successful enrollment read still says "Not enrolled in training"', () => {
    renderIt('Training')
    expect(screen.getByText('Not enrolled in training.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
  it('deny: a failed header read is flagged; allow: none when fine', () => {
    renderIt('Overview', { disciplineCases12moFailed: true })
    expect(screen.getByText("Couldn't load the discipline count")).toBeTruthy()
    cleanup()
    renderIt('Overview')
    expect(screen.queryByText(/Couldn't load the discipline count/)).toBeNull()
  })
  // Failure caught: a failed previous-employment read was turned into [] and the Employment tab said "No previous employment on file".
  it('deny: a failed previous-employment read shows the alert, not "No previous employment on file"', () => {
    renderIt('Employment', { priorEmployment: null })
    expect(screen.getByText("Couldn't load the previous employment")).toBeTruthy()
    expect(screen.queryByText('No previous employment on file.')).toBeNull()
  })
  it('allow: an empty but successful previous-employment read still says none on file', () => {
    renderIt('Employment', { priorEmployment: [] })
    expect(screen.getByText('No previous employment on file.')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
  // Failure caught: a failed employment-episodes read was turned into [] and the Overview drew the employees-row fallback table
  // (or the Employment tab an empty timeline) as if that were the whole history.
  it('deny: a failed employment-history read shows the alert on Overview, not the fallback table', () => {
    renderIt('Overview', { episodes: null })
    expect(screen.getByText("Couldn't load the employment history")).toBeTruthy()
    expect(screen.queryByText('Employment type')).toBeNull()
  })
  it('allow: an empty but successful employment-history read on Overview shows the fallback table, no alert', () => {
    renderIt('Overview', { episodes: [] })
    expect(screen.queryByText("Couldn't load the employment history")).toBeNull()
    expect(screen.getAllByText('Employment type').length).toBeGreaterThan(0)
  })
  it('deny: a failed employment-history read shows the alert on the Employment tab, not "No employment episodes on file"', () => {
    renderIt('Employment', { episodes: null })
    expect(screen.getByText("Couldn't load the employment history")).toBeTruthy()
    expect(screen.queryByText('No employment episodes on file.')).toBeNull()
  })
  it('allow: an empty but successful employment-history read on the Employment tab still says none on file', () => {
    renderIt('Employment', { episodes: [] })
    expect(screen.getByText('No employment episodes on file.')).toBeTruthy()
    expect(screen.queryByText("Couldn't load the employment history")).toBeNull()
  })
  it('deny: a failed last-action read is flagged in the header', () => {
    renderIt('Overview', { lastActionFailed: true })
    expect(screen.getByText("Couldn't load the last action")).toBeTruthy()
  })
})

// The "Last action" line merges two reads (movements + requests). Failure caught: a lookup that ignored either half's
// failure showed the other half's older entry as the latest action, with no warning.
describe('getLastAction', () => {
  type Res = { data: Record<string, string> | null; error: unknown; status: number }
  const ok = (data: Record<string, string> | null): Res => ({ data, error: null, status: 200 })
  const down: Res = { data: null, error: null, status: 0 }
  const errored: Res = { data: null, error: { message: 'x' }, status: 500 }
  const fakeDb = (byTable: Record<string, Res>) => ({
    from: (table: string) => {
      const q = { select: () => q, eq: () => q, order: () => q, limit: () => q, maybeSingle: async () => byTable[table] }
      return q
    },
  })
  const movement = ok({ movement_type: 'pull_out', created_at: '2026-11-10T01:00:00Z' })
  const request = ok({ request_type: 'leave', filed_at: '2026-11-12T01:00:00Z' })

  it('deny: movement read fine, request read down: keeps the movement but flags the lookup', async () => {
    const r = await getLastAction(fakeDb({ guard_movement_reports: movement, guard_requests: down }), 'e1')
    expect(r.failed).toBe(true)
    expect(r.action?.kind).toBe('movement')
  })
  it('deny: request read fine, movement read errored: keeps the request but flags the lookup', async () => {
    const r = await getLastAction(fakeDb({ guard_movement_reports: errored, guard_requests: request }), 'e1')
    expect(r.failed).toBe(true)
    expect(r.action?.kind).toBe('request')
  })
  it('allow: both reads fine: the newer one wins, no flag', async () => {
    const r = await getLastAction(fakeDb({ guard_movement_reports: movement, guard_requests: request }), 'e1')
    expect(r).toMatchObject({ failed: false, action: { kind: 'request', at: '2026-11-12T01:00:00Z' } })
  })
  it('allow: both reads fine, the movement is newer: the movement wins, no flag', async () => {
    const newerMovement = ok({ movement_type: 'pull_out', created_at: '2026-11-13T01:00:00Z' })
    const r = await getLastAction(fakeDb({ guard_movement_reports: newerMovement, guard_requests: request }), 'e1')
    expect(r).toMatchObject({ failed: false, action: { kind: 'movement', at: '2026-11-13T01:00:00Z' } })
  })
  it('allow: both reads fine and empty: no action, no flag', async () => {
    const r = await getLastAction(fakeDb({ guard_movement_reports: ok(null), guard_requests: ok(null) }), 'e1')
    expect(r).toEqual({ action: null, failed: false })
  })
})

describe('readFailed', () => {
  it('treats an error and an error-less status 0 as failures, a good or empty answer as fine', () => {
    expect(readFailed({ error: { message: 'x' }, status: 500 })).toBe(true)
    expect(readFailed({ error: null, status: 0 })).toBe(true)
    expect(readFailed({ error: null, status: 200 })).toBe(false)
    expect(readFailed({})).toBe(false)
  })
})
