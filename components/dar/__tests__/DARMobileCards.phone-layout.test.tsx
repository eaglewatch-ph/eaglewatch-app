// At 390px two side-by-side datetime-local fields were ~170px each and clipped
// their AM/PM. Time in / Time out must stack one per row on a phone and only sit
// side by side from `sm` (real geometry: e2e/phone-layout-1509.spec.ts).

import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import type { RosterRow } from '@/lib/dar/build-roster'

const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }))   // stable: DARMobileCards keeps it in a callback's deps
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/lib/dar/save-entry', () => ({ saveDarEntry: vi.fn() }))
vi.mock('@/lib/dar/submit-actions', () => ({ submitDarForDate: vi.fn() }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))

import { DARMobileCards } from '@/components/dar/DARMobileCards'

const row: RosterRow = {
  post_id: 'p-1', post_code: 'P1', post_name: 'Main Lobby', shift: 'DS', command_role: null,
  guard_id: null, status_code: 'present', time_in: null, time_out: null,
  draft_or_submitted: 'draft', unmanned_reason: null, photo_urls: [], post_type: 'permanent',
  is_historical: false, mismatchKind: null, area_id: null, area_name: null, area_sort: null,
  area_color: null, is_area_lead: false, lead_kind: null, area_lead_post_id: null,
  sched_time_in: null, sched_time_out: null, time_prefilled: false,
}

describe('<DARMobileCards> phone layout', () => {
  it('stacks Time in / Time out on a phone and splits into two columns from sm', () => {
    const { container } = render(
      <DARMobileCards
        detachmentId="det-1" workDate="2026-09-10" roster={[row]} guards={[]} detachmentGuards={[]}
        leadEmployeeId={null} deadlineMinutes={null} dutyWindows={null} initialSubmittedAt={null}
        periodClosed={false} initialNotes={{}} nowMs={Date.parse('2026-09-10T04:00:00Z')}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /Main Lobby/ }))
    const inputs = container.querySelectorAll<HTMLInputElement>('input[type="datetime-local"]')
    expect(inputs).toHaveLength(2)
    const grid = inputs[0].parentElement!.parentElement!
    expect(grid.contains(inputs[1])).toBe(true)
    const cls = grid.className.split(/\s+/)
    expect(cls).toContain('grid-cols-1')
    expect(cls).toContain('sm:grid-cols-2')
    expect(cls).not.toContain('grid-cols-2')
    // each field may shrink to the column instead of overflowing it
    expect(inputs[0].parentElement!.className).toContain('min-w-0')
  })
})
