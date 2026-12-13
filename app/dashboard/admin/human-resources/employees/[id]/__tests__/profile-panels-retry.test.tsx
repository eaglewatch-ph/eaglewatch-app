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
})

describe('readFailed', () => {
  it('treats an error and an error-less status 0 as failures, a good or empty answer as fine', () => {
    expect(readFailed({ error: { message: 'x' }, status: 500 })).toBe(true)
    expect(readFailed({ error: null, status: 0 })).toBe(true)
    expect(readFailed({ error: null, status: 200 })).toBe(false)
    expect(readFailed({})).toBe(false)
  })
})
