import React from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The supervisor's guard view carries the off-duty banner (spec 5.7): on_duty / borrowed + licence expired (PHT day from the server).
const h = vi.hoisted(() => ({ employee: {} as Record<string, unknown>, inReview: vi.fn(), pii: vi.fn(async (): Promise<unknown> => null), historyError: false }))

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound') } }))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: vi.fn(async () => ({ isAdmin: false, detachmentIds: ['d1'] })) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const q: any = {
        select: () => q, eq: () => q,
        maybeSingle: async () => ({ data: table === 'employees' ? h.employee : { name: 'Det One' }, error: null }),
        then: (res: (v: unknown) => unknown) => res({ data: [], error: null }),
      }
      return q
    },
  }),
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: h.pii }))
vi.mock('@/lib/experience/employment-history-load', () => ({
  loadEmploymentHistory: async () => {
    if (h.historyError) {
      const { EmploymentHistoryReadError } = await import('@/lib/experience/employment-history-read-error')
      throw new EmploymentHistoryReadError('employee_employment_episodes')
    }
    return { hasPrior: false }
  },
}))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <p>{`Couldn't load ${what}`}</p> }))
vi.mock('@/lib/page-titles', () => ({ employeeNameForTitle: async () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/components/PhoneNumber', () => ({ PhoneNumber: () => null }))
vi.mock('@/components/experience/EmploymentHistoryList', () => ({ EmploymentHistoryList: () => null }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14' }))
vi.mock('@/lib/doc201/licence-review', () => ({ loadLicenceRenewalInReview: h.inReview }))

import Page from '../page'

const emp = (over: Record<string, unknown>) => ({
  id: 'g1', full_name: 'Test Guard', guard_code: 'G1', employee_type: 'guard', status: 'on_duty', position: null, photo_url: null,
  employment_type: null, detachment_id: 'd1', start_date: '2024-01-01', created_at: '2024-01-01', license_expiry_date: '2026-11-01', ...over,
})
async function show(over: Record<string, unknown> = {}) {
  h.employee = emp(over)
  render((await Page({ params: Promise.resolve({ id: 'g1' }) })) as React.ReactElement)
}

beforeEach(() => { h.inReview.mockReset().mockResolvedValue(false); h.pii.mockClear(); h.historyError = false })
afterEach(cleanup)

describe('supervisor guard view scope (#2448)', () => {
  it('a non-admin is refused a guard with NO detachment, and the service-role PII read never runs', async () => {
    await show({ detachment_id: null })
    expect(screen.getByText('Access denied')).toBeTruthy()
    expect(h.pii).not.toHaveBeenCalled()
  })

  it('a non-admin is refused a guard of another detachment, and still reads the guard of its own', async () => {
    await show({ detachment_id: 'd2' })
    expect(screen.getByText('Access denied')).toBeTruthy()
    expect(h.pii).not.toHaveBeenCalled()
    cleanup()
    await show({ detachment_id: 'd1' })
    expect(h.pii).toHaveBeenCalledTimes(1)
  })
})

describe('supervisor guard view employment history', () => {
  // A read error on the history used to render as no earlier employment; it must say it could not load, and the rest of the page stays.
  it('a history read error shows the load alert in that section and the rest of the page still renders', async () => {
    h.historyError = true
    await show()
    expect(screen.getByText("Couldn't load the earlier employment history")).toBeTruthy()
    expect(screen.getByText('Service Record')).toBeTruthy()
  })
})

describe('supervisor guard view off-duty banner', () => {
  it('shows for an on_duty guard with an expired licence', async () => {
    await show()
    expect(screen.getByText('Expired — should be off duty')).toBeTruthy()
    expect(screen.queryByText(/waiting for HR approval/)).toBeNull()
  })
  it('stays while a renewal is in review and says it is waiting for HR', async () => {
    h.inReview.mockResolvedValue(true)
    await show()
    expect(screen.getByText('Expired — should be off duty')).toBeTruthy()
    expect(screen.getByText(/renewal in review — waiting for HR approval/)).toBeTruthy()
  })
  it('does not show for a reserve guard or a licence expiring today, and then reads no renewal state', async () => {
    await show({ status: 'reserve' })
    expect(screen.queryByText('Expired — should be off duty')).toBeNull()
    cleanup()
    await show({ license_expiry_date: '2026-11-14' })
    expect(screen.queryByText('Expired — should be off duty')).toBeNull()
    expect(h.inReview).not.toHaveBeenCalled()
  })
})
