// components/guard-requests/forms/__tests__/RequestVacationLeaveForm.recruit-benefit.test.tsx
//
// "Unused Recruit Benefit" is REQUIRED to submit a Vacation Leave (submit() refuses without it), so it must render
// whatever the guard-details read answers. It used to live inside GuardDetailsPanel, which renders only
// "No guard details available." when fetchGuardDetails answers null (out of scope) and only the failure sentence when
// the call rejects — so either answer left the supervisor with a form they could not submit (CI e2e
// supervisor-files-vl.spec.ts:81 after #1524). The real GuardDetailsPanel runs here; only its server action is mocked.

import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { TodayProvider } from '@/lib/datetime/today-context'
import type { GuardDetails } from '@/lib/guard-requests/decision-support-pure'

const fetchDetails = vi.fn<(...a: unknown[]) => Promise<GuardDetails | null>>()
vi.mock('@/lib/guard-requests/decision-support-actions', () => ({
  fetchGuardDetails: (...a: unknown[]) => fetchDetails(...a),
}))
vi.mock('@/lib/guard-requests/actions', () => ({ submitGuardRequest: vi.fn(), resubmitFlaggedRequest: vi.fn() }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))
vi.mock('@/lib/monitoring/sentry-lazy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/monitoring/sentry-lazy')>()),
  addBreadcrumbLazy: vi.fn(),
}))
vi.mock('@/components/guard-requests/forms/shared/DetachmentDetailsPanel', () => ({ default: () => null }))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))

import RequestVacationLeaveForm from '../RequestVacationLeaveForm'

const DETAILS: GuardDetails = {
  fullName: 'Juan Dela Cruz', guardCode: 'G-1', hireDate: '2024-01-05', tenureMonths: 20,
  pastCounts: { last3mo: 1, last6mo: 2, last12mo: 3 },
}

function renderForm() {
  return render(
    <TodayProvider today="2026-10-19" nowMs={Date.parse('2026-10-19T04:00:00Z')}>
      <RequestVacationLeaveForm userId="u1"
        guardId="g1" guardName="Juan Dela Cruz" guardCode="G-1" detachmentId="d1" detachmentLabel="Det 1"
        onClose={() => {}} onSuccess={() => {}}
      />
    </TodayProvider>,
  )
}
const benefitInput = () => screen.queryByPlaceholderText(/vacation days|gear allowance/i)

describe('<RequestVacationLeaveForm> Unused Recruit Benefit', () => {
  it('renders when guard details load', async () => {
    fetchDetails.mockResolvedValue(DETAILS)
    renderForm()
    expect(await screen.findByText(/1 year 8 mo/)).toBeTruthy()
    expect(benefitInput()).toBeTruthy()
  })

  it('still renders when fetchGuardDetails answers null ("No guard details available.")', async () => {
    fetchDetails.mockResolvedValue(null)
    renderForm()
    expect(await screen.findByText('No guard details available.')).toBeTruthy()
    expect(benefitInput()).toBeTruthy()
  })

  it('still renders when fetchGuardDetails rejects', async () => {
    fetchDetails.mockRejectedValue(new Error('boom'))
    renderForm()
    expect(await screen.findByText(/Loading guard details failed/)).toBeTruthy()
    expect(benefitInput()).toBeTruthy()
  })
})
