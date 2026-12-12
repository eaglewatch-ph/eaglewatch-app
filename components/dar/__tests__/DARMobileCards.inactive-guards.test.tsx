// "Add a guard" on the supervisor DAR cards: the search-any-guard picker lists assignable guards by
// default; a "Show inactive guards" toggle widens ONLY the status set, so a guard who has since
// resigned / gone AWOL / gone on leave can still be put on a day they already worked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import type { RosterRow } from '@/lib/dar/build-roster'

const saveDarEntry = vi.hoisted(() => vi.fn())
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }))   // stable: DARMobileCards keeps it in a callback's deps
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/lib/dar/save-entry', () => ({ saveDarEntry }))
vi.mock('@/lib/dar/submit-actions', () => ({ submitDarForDate: vi.fn() }))
vi.mock('@/components/pickers/EmployeePicker', () => ({
  default: ({ searchOpts }: { searchOpts?: { statusIn?: readonly string[] } }) => (
    <div data-testid="picker" data-statuses={JSON.stringify(searchOpts?.statusIn ?? null)} />
  ),
}))

import { DARMobileCards } from '@/components/dar/DARMobileCards'

const GUARDS = [{ id: 'g-1', full_name: 'Arnel Halimbawa', guard_code: 'EW-001' }]
const row = (): RosterRow => ({
  post_id: 'p-1', post_code: 'P1', post_name: 'Main Lobby', shift: 'DS', command_role: null,
  guard_id: 'g-1', status_code: 'present', time_in: null, time_out: null,
  draft_or_submitted: 'draft', unmanned_reason: null, photo_urls: [], post_type: 'permanent',
  is_historical: false, mismatchKind: null, area_id: null, area_name: null, area_sort: null,
  area_color: null, is_area_lead: false, lead_kind: null, area_lead_post_id: null,
  sched_time_in: null, sched_time_out: null, time_prefilled: false,
})

function open() {
  render(
    <DARMobileCards
      detachmentId="det-1" workDate="2026-10-08" roster={[row()]} guards={GUARDS} detachmentGuards={GUARDS}
      leadEmployeeId={null} deadlineMinutes={null} dutyWindows={null} initialSubmittedAt={null}
      periodClosed={false} initialNotes={{}} nowMs={Date.parse('2026-10-08T04:00:00Z')}
    />,
  )
  fireEvent.click(screen.getByRole('button', { name: /Main Lobby/ }))
  fireEvent.click(screen.getByRole('button', { name: /Guard is not part of roster/ }))
}
const statuses = () => JSON.parse(screen.getByTestId('picker').dataset.statuses!) as string[]

describe('<DARMobileCards> inactive guards in the search picker', () => {
  beforeEach(() => { vi.useFakeTimers(); saveDarEntry.mockReset(); saveDarEntry.mockResolvedValue({ ok: true, updatedAt: 'x', isLate: false }) })
  afterEach(() => { vi.useRealTimers() })

  it('defaults to assignable guards only', () => {
    open()
    expect(statuses()).toContain('on_duty')
    for (const s of ['resigned', 'dismissed', 'awol_confirmed', 'on_sick_leave', 'suspended']) expect(statuses()).not.toContain(s)
  })

  it('"Show inactive guards" adds separated, out and AWOL statuses on top of the assignable ones', () => {
    open()
    fireEvent.click(screen.getByRole('checkbox', { name: /Show inactive guards/ }))
    const got = statuses()
    for (const s of ['on_duty', 'reserve', 'resigned', 'dismissed', 'backout', 'awol_permanent', 'awol_confirmed', 'on_sick_leave', 'suspended']) {
      expect(got).toContain(s)
    }
    // widened to the named sets only — pipeline / training-only identities are still not offered
    expect(got).not.toContain('applicant')
    fireEvent.click(screen.getByRole('checkbox', { name: /Show inactive guards/ }))
    expect(statuses()).not.toContain('resigned')
  })

  it('is a view-only toggle: it does not dirty the card or trigger a save', async () => {
    open()
    // (opening the any-guard search is itself an existing autosaving edit — let that settle first)
    await act(async () => { vi.advanceTimersByTime(10_000) })
    saveDarEntry.mockClear()
    fireEvent.click(screen.getByRole('checkbox', { name: /Show inactive guards/ }))
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(saveDarEntry).not.toHaveBeenCalled()
  })
})
