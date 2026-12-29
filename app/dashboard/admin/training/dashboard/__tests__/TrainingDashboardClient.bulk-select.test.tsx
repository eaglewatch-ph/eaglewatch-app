// @vitest-environment jsdom
// The dashboard defined a bulk "Nudge supervisors" action (gated on canNudge) but
// never passed `bulkMode` to the shell, so nobody could tick a row or reach the
// bulk bar (same bug SA payroll had). Renders the REAL list and pins the entry
// point: a "Select" toggle for viewers who can nudge, checkboxes only on the
// actionable states (Overdue / Due soon / On track — Complete is not selectable),
// and the separate chip "Nudge all" staying independent of select mode.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

const nav = vi.hoisted(() => ({ search: '', push: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: nav.push, replace: vi.fn() }),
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
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: (p: { onChange: (d: { id: string }) => void }) => <button type="button" onClick={() => p.onChange({ id: 'det-2' })}>Pick Det Two</button>,
}))

import TrainingDashboardClient from '../TrainingDashboardClient'
import { nudgeTrainingSupervisor } from '../nudge-actions'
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

type Over = { isAdminSurface?: boolean; audience?: 'guards' | 'office'; canEdit?: boolean; rows?: TrainingDashboardRow[]; loadFailed?: boolean }
function view(over: Over = {}) {
  return (
    <TrainingDashboardClient
      rows={over.rows ?? ROWS}
      nowIso="2026-10-07T00:00:00Z"
      initialDetachment={null}
      isAdminSurface={over.isAdminSurface ?? true}
      audience={over.audience}
      canEdit={over.canEdit ?? true}
      exportParams={{ scope: null, detachmentId: null }}
      modules={MODULES}
      loadFailed={over.loadFailed}
    />
  )
}
const mount = (over: Over = {}) => render(view(over))
/** The row of the desktop table holding `name` (jsdom also renders the phone cards). */
const tableRow = (name: string) => screen.getAllByText(name).map((el) => el.closest('tr')).find(Boolean) as HTMLElement

afterEach(cleanup)
beforeEach(() => {
  cleanup()
  nav.search = ''
  nav.push.mockClear()
  __resetUrlParamsOptimistic()
  window.history.replaceState(null, '', '/dashboard/admin/training/dashboard')
  // jsdom has no matchMedia.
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

    const overdueRow = tableRow('Olivia Overdue')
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

describe('TrainingDashboardClient: nothing is lost or silently wrong', () => {
  // The failure caught: a dropped call left the row button on "…" and locked until a reload.
  it('a nudge that does not reach the server leaves a usable Retry', { timeout: 30_000 }, async () => {
    vi.mocked(nudgeTrainingSupervisor).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    mount()
    fireEvent.click(screen.getAllByRole('button', { name: /^Nudge$/ })[0])
    const retry = await screen.findAllByRole('button', { name: /^Retry$/ })
    expect((retry[0] as HTMLButtonElement).disabled).toBe(false)
  })

  // The failure caught: one rejected call of a bulk run threw away every other result.
  it('a bulk nudge with one dropped call still reports the others', { timeout: 30_000 }, async () => {
    vi.mocked(nudgeTrainingSupervisor).mockImplementationOnce(async () => { throw new TypeError('Failed to fetch') })
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(within(tableRow('Olivia Overdue')).getByRole('checkbox'))
    fireEvent.click(within(tableRow('Oscar Overdue')).getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Nudge supervisors' }))
    const dialog = await screen.findByRole('dialog')
    expect(dialog.textContent).toContain('Applied to 1 item')
    expect(dialog.textContent).toContain('Skipped 1')
  })

  // The failure caught: a chip clicked while the detachment was still loading was lost, or threw the detachment away.
  it('a module chip clicked while the detachment is loading keeps both', { timeout: 30_000 }, () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Pick Det Two' }))
    fireEvent.click(screen.getByRole('button', { name: /^Attendance/ }))
    const href = String(nav.push.mock.calls.at(-1)?.[0])
    expect(href).toContain('det=det-2')
    expect(href).toContain('module=m1')
  })

  // The failure caught: an old link to a page that no longer exists showed an empty section.
  it('a page number past the end shows the last page', { timeout: 30_000 }, () => {
    nav.search = 'overdue_page=9'
    mount({ rows: Array.from({ length: 30 }, (_, i) => row(`e${i}`, 'overdue', `Guard ${i + 1}`)) })
    expect(screen.getAllByText('Guard 30').length).toBeGreaterThan(0)
    expect(screen.queryByText('Guard 1')).toBeNull()
  })

  // The failure caught (#520): sorting a lower section put a paged section above it back to page 1, which jumped the window up to that section.
  it('sorting a lower section does not move the window to a paged section above it', { timeout: 30_000 }, () => {
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ top: -300 }) as DOMRect)
    try {
      const rows = [
        ...Array.from({ length: 30 }, (_, i) => row(`e${i}`, 'overdue', `Guard ${i + 1}`)),
        row('d1', 'due_soon', 'Dora DueSoon'),
        row('d2', 'due_soon', 'Dan DueSoon'),
      ]
      const { rerender } = mount({ rows })
      // Shallow writes move window.location; the next/navigation mock has to be told.
      const click = (el: HTMLElement) => {
        fireEvent.click(el)
        nav.search = window.location.search.slice(1)
        rerender(view({ rows }))
      }

      click(screen.getByRole('button', { name: /next/i }))
      expect(screen.queryByText('Guard 1')).toBeNull()
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
      const pageTwo = window.location.pathname + window.location.search

      const dueSoon = tableRow('Dora DueSoon').closest('table') as HTMLElement
      click(within(dueSoon).getByRole('button', { name: /^Guard$/ }))
      expect(nav.search).toContain('sort=fullName')
      expect(screen.getAllByText('Guard 1').length).toBeGreaterThan(0)
      expect(scrollIntoView).toHaveBeenCalledTimes(1)

      // Back to the address the pager made: the list returns to page 2, the window stays.
      window.history.replaceState(null, '', pageTwo)
      fireEvent.popState(window)
      nav.search = window.location.search.slice(1)
      rerender(view({ rows }))
      expect(screen.queryByText('Guard 1')).toBeNull()
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
    } finally {
      rect.mockRestore()
      delete (Element.prototype as Partial<Element>).scrollIntoView
    }
  })

  // The failure caught: a ticked guard filtered out of the list stayed ticked, and the next bulk nudge reached someone no longer on screen.
  it('a ticked row that a filter takes out of the list is un-ticked', { timeout: 30_000 }, () => {
    const { rerender } = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(within(tableRow('Olivia Overdue')).getByRole('checkbox'))
    expect(screen.getByText('1 selected')).toBeTruthy()
    nav.search = 'q=oscar'
    rerender(view())
    expect(screen.queryByText('1 selected')).toBeNull()
  })

  // The failure caught: a refresh that lost the list left the bulk bar up, nudging guards nobody could see.
  it('a selection does not survive the list going away', { timeout: 30_000 }, () => {
    const { rerender } = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(within(tableRow('Olivia Overdue')).getByRole('checkbox'))
    expect(screen.getByText('1 selected')).toBeTruthy()
    rerender(view({ loadFailed: true }))
    expect(screen.queryByText('1 selected')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Nudge supervisors' })).toBeNull()
  })
})

describe('TrainingDashboardClient: a link to one row (?row=)', () => {
  const openDetails = () => screen.getAllByRole('button', { name: 'Details' }).filter((b) => b.getAttribute('aria-expanded') === 'true')

  // The failure caught: the employee profile's "View module checklist" link landed on a closed row.
  it('opens its checklist on the table and its Details on the phone card, and closing stays closed', { timeout: 30_000 }, () => {
    nav.search = 'row=e2%3Ac-onb'
    mount()
    expect(document.getElementById('training-modules-e2-c-onb')).toBeTruthy()
    expect(openDetails()).toHaveLength(1)
    expect(openDetails()[0].closest('.rounded-lg')?.textContent).toContain('Oscar Overdue')
    fireEvent.click(openDetails()[0])
    expect(openDetails()).toHaveLength(0)
    expect(document.getElementById('training-modules-e2-c-onb')).toBeNull()
  })

  // The failure caught: the linked row sat on page 2 of its section, so the link showed a page without it, or pinned the person there.
  it('opens the page holding a linked row when the address names none, and lets the person page away', { timeout: 30_000 }, () => {
    nav.search = 'row=e29%3Ac-onb'
    mount({ rows: Array.from({ length: 30 }, (_, i) => row(`e${i}`, 'overdue', `Guard ${i + 1}`)) })
    expect(screen.getAllByText('Guard 30').length).toBeGreaterThan(0)
    expect(screen.queryByText('Guard 1')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /prev/i }))
    expect(screen.getAllByText('Guard 1').length).toBeGreaterThan(0)
  })
})
