// @vitest-environment jsdom
// The dashboard defined a bulk "Nudge supervisors" action (gated on canNudge) but
// never passed `bulkMode` to the shell, so nobody could tick a row or reach the
// bulk bar (same bug SA payroll had). Renders the REAL shell and pins the entry
// point: a "Select" toggle for viewers who can nudge, checkboxes only on the
// actionable states (Overdue / Due soon / On track — Complete is not selectable),
// and the separate chip "Nudge all" staying independent of select mode.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen, within } from '@testing-library/react'

const nav = vi.hoisted(() => ({ search: '' }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/training/dashboard',
  useSearchParams: () => new URLSearchParams(nav.search),
}))
vi.mock('../nudge-actions', () => ({
  nudgeTrainingSupervisor: vi.fn(async () => ({ ok: true })),
  bulkNudgeTrainingSupervisors: vi.fn(async () => ({ ok: true, data: { guards: 0, detachments: 0, skipped: 0 } })),
}))
vi.mock('../export-actions', () => ({ exportTrainingDashboardRows: vi.fn(async () => []) }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/training/CertificateLink', () => ({ CertificateLink: () => null }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/components/admin/queue-page/FilterBar', () => ({ default: () => null }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({
  useDisplayPrefs: () => ({ tableDensity: 'comfortable' }),
}))

import TrainingDashboardClient from '../TrainingDashboardClient'
import { TRAINING_STATE_TAXONOMY } from '../training-dashboard-config'
import type { TrainingDashboardModule, TrainingDashboardRow } from '@/lib/training/dashboard-loader'

function row(id: string, state: TrainingDashboardRow['state'], name: string): TrainingDashboardRow {
  return {
    employeeId: id, guardCode: `G-${id}`, fullName: name, status: 'for_ojt',
    detachmentId: 'det-1', detachmentName: 'Det One', dateHired: '2026-09-01',
    assignedAt: '2026-09-01T00:00:00Z',
    completedAt: state === 'complete' ? '2026-09-20T00:00:00Z' : null,
    enrollmentStatus: state === 'complete' ? 'complete' : 'in_progress',
    requiredModulesTotal: 1, requiredModulesComplete: state === 'complete' ? 1 : 0,
    overallPct: state === 'complete' ? 100 : 0, requiredComplete: state === 'complete',
    lastActivityAt: null, daysStuck: state === 'complete' ? null : 10, state,
    curriculumId: 'c-onb', curriculumName: 'New Guard Onboarding',
    moduleProgress: [{ moduleId: 'm1', title: 'Attendance', complete: state === 'complete', completedAt: null }],
  }
}

const ROWS = [
  row('e1', 'overdue', 'Olivia Overdue'),
  row('e2', 'overdue', 'Oscar Overdue'),
  row('e3', 'due_soon', 'Dora DueSoon'),
  row('e4', 'on_track', 'Tess OnTrack'),
  row('e5', 'complete', 'Cara Complete'),
]
const MODULES: TrainingDashboardModule[] = [
  { id: 'm1', title: 'Attendance', position: 1, curriculumId: 'c-onb', curriculumName: 'New Guard Onboarding' },
]

function mount(over: { isAdminSurface?: boolean; audience?: 'guards' | 'office'; canEdit?: boolean } = {}) {
  return render(
    <TrainingDashboardClient
      rows={ROWS}
      nowIso="2026-10-07T00:00:00Z"
      initialDetachment={null}
      isAdminSurface={over.isAdminSurface ?? true}
      audience={over.audience}
      canEdit={over.canEdit ?? true}
      exportParams={{ scope: null, detachmentId: null }}
      modules={MODULES}
    />,
  )
}

afterEach(cleanup)
beforeEach(() => {
  cleanup()
  nav.search = ''
  // jsdom has no matchMedia; the shell reads it for the desktop/card view switch.
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

describe('TrainingDashboardClient: Select mode', () => {
  // One synchronous test that mounts the full queue shell, toggles select mode and ticks a
  // row — pure CPU (~0.6-0.9s CPU alone, 21.9s (timed out) in the load-55 full run of 2026-10-08).
  // Scoping the toggle queries trimmed it but the mount and re-renders are the bulk; 30s
  // matches the same-shape SaPayroll select-mode test so load alone can't fail it.
  it('admin surface: Select toggle turns on row checkboxes (not Complete) and the bulk bar appears on selection', { timeout: 30_000 }, () => {
    mount()
    const toggle = screen.getByRole('button', { name: 'Select' })
    // Query the toggle's own toolbar after each click, not the whole document: a whole-document
    // getByRole recomputes visibility + accessible name for every button in the table on each
    // call, and that is what pushed this test past its timeout on a loaded machine.
    const toolbar = toggle.parentElement as HTMLElement
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)

    fireEvent.click(toggle)

    const done = within(toolbar).getByRole('button', { name: 'Done selecting' })
    expect(done.getAttribute('aria-pressed')).toBe('true')
    expect(screen.getAllByRole('checkbox').length).toBeGreaterThanOrEqual(4)
    // Complete renders collapsed (no rows) and is not selectable — assert the flag directly.
    expect(TRAINING_STATE_TAXONOMY.find((t) => t.id === 'complete')?.selectable).toBe(false)
    expect(screen.queryByText('Cara Complete')).toBeNull()

    const overdueRow = screen.getAllByText('Olivia Overdue')[0].closest('tr') as HTMLElement
    const box = within(overdueRow).getByRole('checkbox')

    expect(screen.queryByText('1 selected')).toBeNull()
    fireEvent.click(box)
    const bar = screen.getByText('1 selected').closest('div') as HTMLElement
    expect(within(bar).getByRole('button', { name: 'Nudge supervisors' })).toBeTruthy()

    // Leaving select mode hides the checkboxes and the bar again.
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Done selecting' }))
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.queryByText('1 selected')).toBeNull()
    expect(within(toolbar).getByRole('button', { name: 'Select' })).toBeTruthy()
  })

  it('supervisors portal (not an admin surface): no Select toggle and no checkboxes', () => {
    mount({ isAdminSurface: false })
    expect(screen.queryByRole('button', { name: 'Select' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Done selecting' })).toBeNull()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })

  it('office-staff lens (canNudge false): no Select toggle and no checkboxes', () => {
    mount({ isAdminSurface: true, audience: 'office' })
    expect(screen.queryByRole('button', { name: 'Select' })).toBeNull()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })

  it('the module-chip "Nudge all" stays available and independent of select mode', () => {
    nav.search = 'module=m1'
    mount()
    const chipNudge = () => screen.getByRole('button', { name: /Nudge all/ })
    expect(chipNudge()).toBeTruthy()
    const toggle = screen.getByRole('button', { name: 'Select' })
    fireEvent.click(toggle)
    expect(chipNudge()).toBeTruthy()
    fireEvent.click(within(toggle.parentElement as HTMLElement).getByRole('button', { name: 'Done selecting' }))
    expect(chipNudge()).toBeTruthy()
  })

  it('view-only training admin (canEdit false): no Select toggle, no per-row Nudge, no chip "Nudge all"', () => {
    nav.search = 'module=m1'
    mount({ canEdit: false })
    expect(screen.queryByRole('button', { name: 'Select' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Done selecting' })).toBeNull()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: /^Nudge$/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Nudge all/ })).toBeNull()
  })

  it('edit admin: per-row Nudge buttons, the Select toggle and the chip "Nudge all" are all present', () => {
    nav.search = 'module=m1'
    mount({ canEdit: true })
    expect(screen.getByRole('button', { name: 'Select' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /^Nudge$/ }).length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: /Nudge all/ })).toBeTruthy()
  })
})
