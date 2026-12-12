// @vitest-environment jsdom
// The queue defined bulk Approve but never passed `bulkMode` to the shell, so no
// admin could ever tick a row or reach the bulk bar (same bug SA payroll had).
// Renders the REAL shell and pins the entry point: a "Select" toggle that turns
// on row checkboxes — Pending only, since bulkApproveAugmentation rejects every
// non-pending report — and reveals the bulk bar once a row is ticked.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen, within } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/clients/idof/augmentation',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('../augmentation-actions', () => ({
  approveAugmentation: vi.fn(),
  rejectAugmentation: vi.fn(),
  unapproveAugmentation: vi.fn(),
  bulkApproveAugmentation: vi.fn(async () => ({ results: [] })),
  setAugmentationTenantJrf: vi.fn(),
  setAugmentationEndDate: vi.fn(),
  closeoutAugmentation: vi.fn(),
  getCloseoutComparisonAction: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/components/admin/queue-page/FilterBar', () => ({ default: () => null }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({
  useDisplayPrefs: () => ({ tableDensity: 'comfortable' }),
}))

import AugmentationQueueClient from '../AugmentationQueueClient'
import { AUGMENTATION_STATUS_TAXONOMY, type AugmentationQueueRow } from '../augmentation-queue-config'

function row(id: string, state: AugmentationQueueRow['state'], site: string): AugmentationQueueRow {
  return {
    id, state, report_kind: 'augmentation',
    detachment_id: `det-${id}`, detachment_name: site,
    guard_id: null, guard_name: null, augmenting_guard_home_detachment_id: null,
    covered_guard_id: null, covered_name: null,
    report_date: '2026-10-01', end_date: null, shift: 'day', hours: 8, guards_count: 1,
    reason: 'Extra cover', tenant_name: null, jrf_signed_on: null, photo_urls: [],
    filer_id: 'u1', filer_name: 'Sam Supervisor',
    created_at: '2026-10-01T00:00:00Z', reviewer_notes: null, reviewed_at: null,
    completed_at: null, idof_entry_id: null, last_nudged_at: null,
  } as AugmentationQueueRow
}

const ROWS: Record<string, AugmentationQueueRow[]> = {
  pending: [row('pend-1', 'pending', 'Site Pending One'), row('pend-2', 'pending', 'Site Pending Two')],
  awaiting_closeout: [row('await-1', 'awaiting_closeout', 'Site Awaiting')],
  active: [row('act-1', 'active', 'Site Active')],
  completed: [row('comp-1', 'completed', 'Site Completed')],
  rejected: [row('rej-1', 'rejected', 'Site Rejected')],
}

function mount(canEdit = true) {
  return render(
    <AugmentationQueueClient
      sections={AUGMENTATION_STATUS_TAXONOMY.map((taxonomy) => ({
        taxonomy,
        rows: ROWS[taxonomy.id] ?? [],
        totalRows: (ROWS[taxonomy.id] ?? []).length,
        page: 1,
        perPage: 10,
      }))}
      canEdit={canEdit}
      initialKind={null}
      initialDetachment={null}
      initialFrom={null}
      initialTo={null}
      perPage={10}
    />,
  )
}

afterEach(cleanup)
beforeEach(() => {
  cleanup()
  // jsdom has no matchMedia; the shell reads it for the desktop/card view switch.
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

describe('AugmentationQueueClient: Select mode', () => {
  // One synchronous test that mounts the full queue shell, toggles select mode and ticks a
  // row — pure CPU (~0.5-0.7s CPU alone, 17.4s (timed out) in the load-55 full run of 2026-10-08).
  // Scoping the toggle queries trimmed it but the mount and re-renders are the bulk; 30s
  // matches the same-shape SaPayroll select-mode test so load alone can't fail it.
  it('edit viewer: Select toggle turns on Pending-only checkboxes and the bulk bar appears on selection', { timeout: 30_000 }, () => {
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
    expect(screen.getAllByRole('checkbox').length).toBeGreaterThanOrEqual(2)
    // Only Pending can be bulk-approved — every other status is non-selectable.
    // (Completed / Rejected render collapsed — no rows at all — so the taxonomy
    // flag is asserted directly below.)
    for (const site of ['Site Awaiting', 'Site Active']) {
      const tr = screen.getAllByText(site)[0].closest('tr')
      expect(tr).not.toBeNull()
      expect(within(tr as HTMLElement).queryAllByRole('checkbox')).toHaveLength(0)
    }
    expect(
      Object.fromEntries(AUGMENTATION_STATUS_TAXONOMY.map((t) => [t.id, t.selectable !== false])),
    ).toEqual({ pending: true, awaiting_closeout: false, active: false, completed: false, rejected: false })
    const pendingRow = screen.getAllByText('Site Pending One')[0].closest('tr') as HTMLElement
    const box = within(pendingRow).getByRole('checkbox')

    expect(screen.queryByText('1 selected')).toBeNull()
    fireEvent.click(box)
    const bar = screen.getByText('1 selected').closest('div') as HTMLElement
    expect(within(bar).getByRole('button', { name: 'Approve' })).toBeTruthy()

    // Leaving select mode hides the checkboxes and the bar again.
    fireEvent.click(within(toolbar).getByRole('button', { name: 'Done selecting' }))
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.queryByText('1 selected')).toBeNull()
    expect(within(toolbar).getByRole('button', { name: 'Select' })).toBeTruthy()
  })
  it('view-only viewer: no Select toggle and no checkboxes', () => {
    mount(false)
    expect(screen.queryByRole('button', { name: 'Select' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Done selecting' })).toBeNull()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  })
})
