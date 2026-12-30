import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

// The header's chase-list buttons: both PDFs and the Excel twin point at the portal routes for the roster's detachment. Heavy children stubbed
// like the sibling RosterTable tests.
vi.mock('../RosterSections', () => ({
  arrivalNeedsSoundoff: () => false,
  OnDutySection: () => null,
  OutSection: () => null,
  OnLeaveSection: () => null,
}))
vi.mock('../ManpowerSummaryStrip', () => ({ default: () => null }))
vi.mock('../RosterRealtime', () => ({ default: () => null }))
vi.mock('../DetachmentBubblePicker', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/forms/RequestBackToDutyForm', () => ({ default: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/components/admin/queue-page/GuardThumbnail', () => ({ default: () => null }))
vi.mock('@/components/admin/CardColumnsControl', () => ({ default: () => null }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import RosterTable from '../RosterTable'

afterEach(() => { cleanup(); vi.clearAllMocks() })

const DET = '00000000-0000-4000-8000-000000000001'
const BASE = '/dashboard/supervisors-portal/expiring-files/chase-list'

function mount(scopeDetachmentId: string | null) {
  return render(
    <RosterTable userId="u1"
      detachmentId={DET} detachmentName="Det One" relieverRatio="4:1" guards={[]}
      counts={{ roster: 0, onLeave: 0, absent: 0, authorizedToday: 0 }} onDutyCounts={{ onDuty: 0, incoming: 0 }} effectiveIsAdmin={false}
      matrix={{} as never} reportDate="2026-10-07" scopeDetachmentId={scopeDetachmentId}
    />,
  )
}

describe('RosterTable chase-list buttons', () => {
  it('offers the Excel workbook next to the two PDFs, all for the same detachment', () => {
    mount(DET)
    expect(screen.getByRole('link', { name: 'Print 201 Report' })).toHaveAttribute('href', `${BASE}/pdf?det=${DET}`)
    expect(screen.getByRole('link', { name: 'Medical 201' }).getAttribute('href')).toMatch(new RegExp(`^${BASE}/pdf\\?det=${DET}&types=`))
    const excel = screen.getByRole('link', { name: 'Download Excel' })
    expect(excel).toHaveAttribute('href', `${BASE}/xlsx?det=${DET}`)
    expect(excel).toHaveAttribute('download')
  })

  it('shows none of them without a single-detachment scope', () => {
    mount(null)
    expect(screen.queryByRole('link', { name: 'Download Excel' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Print 201 Report' })).toBeNull()
  })
})
