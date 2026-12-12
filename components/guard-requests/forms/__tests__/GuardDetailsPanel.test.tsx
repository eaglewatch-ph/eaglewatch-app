// components/guard-requests/forms/__tests__/GuardDetailsPanel.test.tsx
//
// fetchGuardDetails answers null for a guard outside the viewer's scope: the panel must say so, never hang on
// "Loading…". A rejected call shows the fixed failure sentence (rule S) + a breadcrumb, never the exception's text.
// An emptied guardId clears the previous guard's details.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import type { GuardDetails } from '@/lib/guard-requests/decision-support-pure'

const fetchDetails = vi.fn<(...a: unknown[]) => Promise<GuardDetails | null>>()
const breadcrumb = vi.fn()
vi.mock('@/lib/guard-requests/decision-support-actions', () => ({
  fetchGuardDetails: (...a: unknown[]) => fetchDetails(...a),
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import GuardDetailsPanel from '../shared/GuardDetailsPanel'

const DETAILS: GuardDetails = {
  fullName: 'Juan Dela Cruz', guardCode: 'G-1', hireDate: '2024-01-05', tenureMonths: 20,
  pastCounts: { last3mo: 1, last6mo: 2, last12mo: 3 },
}

beforeEach(() => { fetchDetails.mockReset(); breadcrumb.mockReset() })

describe('GuardDetailsPanel', () => {
  it('null (out of scope) shows "No guard details available." and stops loading', async () => {
    fetchDetails.mockResolvedValue(null)
    render(<GuardDetailsPanel guardId="g1" requestType={'transfer' as never} />)
    expect(await screen.findByText('No guard details available.')).toBeTruthy()
    expect(screen.queryByText(/Loading guard details/)).toBeNull()
  })

  it('a rejected call shows the fixed failure text, not the exception text, and leaves a breadcrumb', async () => {
    fetchDetails.mockRejectedValue(new Error('secret db detail'))
    render(<GuardDetailsPanel guardId="g1" requestType={'transfer' as never} />)
    expect(await screen.findByText('Loading guard details failed — check your connection and try again.')).toBeTruthy()
    expect(screen.queryByText(/secret db detail/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'guard-requests:fetchGuardDetails')
  })

  it('clearing guardId drops the previous guard’s details', async () => {
    fetchDetails.mockResolvedValue(DETAILS)
    const { rerender } = render(<GuardDetailsPanel guardId="g1" requestType={'transfer' as never} />)
    expect(await screen.findByText(/1 year 8 mo/)).toBeTruthy()
    rerender(<GuardDetailsPanel guardId="" requestType={'transfer' as never} />)
    await waitFor(() => expect(screen.getByText('No guard details available.')).toBeTruthy())
    expect(screen.queryByText(/1 year 8 mo/)).toBeNull()
  })
})
