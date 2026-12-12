import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { DarReadinessBanner } from '../DarReadinessBanner'
import type { DarDashboardRow } from '@/lib/dar/list-dar-rows'

describe('DarReadinessBanner — duty-window links', () => {
  it('sends "no duty windows set" to the Authorized Manhours tab, where duty windows are edited', () => {
    const row = {
      detachment_id: 'd1', detachment_name: 'Site A', is_dar_enabled: true,
      readiness: { state: 'ready', missingDutyWindows: true },
    } as unknown as DarDashboardRow
    render(<DarReadinessBanner rows={[row]} />)
    expect(screen.getByRole('link', { name: 'Site A' })).toHaveAttribute(
      'href', '/dashboard/admin/clients/detachments/d1?tab=manhours',
    )
  })
})
