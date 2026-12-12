// Part A (PR #1533): a staged 3rd-day update has no row yet, so its proof is named, not linked; a persisted one links through the route.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'

const fetchRows = vi.hoisted(() => vi.fn())
vi.mock('../rbtd/decision-support-actions', () => ({
  fetchThirdDayUpdates: fetchRows, fileThirdDayUpdate: vi.fn(), deleteThirdDayUpdate: vi.fn(),
}))
vi.mock('@/components/reports/EagerUploader', () => ({ default: () => null }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) } }) }))

import ThirdDayUpdateModal from '../rbtd/ThirdDayUpdateModal'

afterEach(cleanup)

const base = { open: true, onOpenChange: vi.fn(), guardId: 'g1', leaveType: 'sick' as const, canAdd: false, userId: 'u-1' }

describe('ThirdDayUpdateModal attachments', () => {
  it('a staged update shows "Attached: <file name> — viewable after save" and no link', () => {
    render(
      <ThirdDayUpdateModal
        {...base} parentMovementId={null} pendingMode
        pendingUpdates={[{ reportDate: '2026-10-06', conditionUpdate: 'Recovering', contactedBy: 'Spouse', attachmentUrl: 'movement-documents/guard-movements/3rd_day_attachment/u-1/1-eu1.pdf' }]}
      />,
    )
    expect(screen.getByText(/Attached: 1-eu1\.pdf — viewable after save/)).toBeTruthy()
    expect(screen.queryByText('View attachment')).toBeNull()
  })

  it('a persisted update links through the route by its row id, for a private reference and a legacy URL alike', async () => {
    fetchRows.mockResolvedValue([
      { id: '5f0c1d2e-0000-4000-8000-0000000000a1', report_date: '2026-10-06', condition_update: 'ok', contacted_by: null, contact_number: null, filed_during_rbtd_review: false, created_at: '2026-10-06T00:00:00Z', submitted_by: null, attachment_url: 'movement-documents/guard-movements/3rd_day_attachment/u-1/1-a.pdf' },
      { id: '5f0c1d2e-0000-4000-8000-0000000000a2', report_date: '2026-10-07', condition_update: 'ok', contacted_by: null, contact_number: null, filed_during_rbtd_review: false, created_at: '2026-10-07T00:00:00Z', submitted_by: null, attachment_url: 'https://old.example/storage/v1/object/public/photos/guard-movements/u-1/1-b.pdf' },
    ])
    render(<ThirdDayUpdateModal {...base} parentMovementId="8b1a3f5e-0000-4000-8000-000000000001" />)
    await waitFor(() => expect(screen.getAllByText('View attachment')).toHaveLength(2))
    const hrefs = screen.getAllByText('View attachment').map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual([
      '/api/movements/attachment?t=5f0c1d2e-0000-4000-8000-0000000000a1',
      '/api/movements/attachment?t=5f0c1d2e-0000-4000-8000-0000000000a2',
    ])
  })
})
