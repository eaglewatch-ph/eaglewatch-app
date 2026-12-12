// @vitest-environment jsdom
// ?new=<guardId> deep link: the movement form opens for a Deployment editor; a viewer gets the read-only toast instead.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'

const h = vi.hoisted(() => ({
  resolve: vi.fn(),
  recount: vi.fn(),
  transition: vi.fn(),
  refresh: vi.fn(),
  crumb: vi.fn(),
  open: vi.fn(),
  toastError: vi.fn(),
  replace: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: h.replace }),
  usePathname: () => '/dashboard/admin/deployment/guard-movement',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: h.open }) }))
vi.mock('../bulk-resolve', () => ({
  resolveGmSelection: (...a: unknown[]) => h.resolve(...a),
  recountGmSelection: (...a: unknown[]) => h.recount(...a),
}))
vi.mock('../actions', () => ({ bulkTransitionMovements: (...a: unknown[]) => h.transition(...a) }))
vi.mock('../export-actions', () => ({ exportGuardMovementRows: vi.fn(async () => []) }))
vi.mock('../QueueNewItemsBanner', () => ({ QueueNewItemsBanner: () => null }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.crumb(...a) }))
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => h.toastError(...a), success: vi.fn() } }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/components/admin/queue-page/FilterBar', () => ({ default: () => null }))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
vi.mock('@/components/movements/MovementRowActions', () => ({ default: () => null }))
vi.mock('@/components/movements/MovementExpandedPanel', () => ({ default: () => null }))
vi.mock('@/components/admin/movements/DeploymentStatsPanel', () => ({ default: () => null }))
vi.mock('@/components/admin/movements/DeploymentDrilldownSheet', () => ({ default: () => null }))
vi.mock('@/components/movements/RemarksCell', () => ({ RemarksCell: () => null }))

import GuardMovementClient from '../GuardMovementClient'
import { MOVEMENT_STATUS_TAXONOMY } from '../guard-movement-config'
import type { GuardMovementRow } from '../guard-movement-config'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { aggregateDeploymentStats } from '@/lib/movements/deployment-category'

function mvRow(id: string, movement_type: string, guard_name: string): GuardMovementRow {
  return {
    id, movement_type, review_status: 'pending', guard_id: `g-${id}`, guard_name, guard_code: `C-${id}`,
    guard_position: 'SG', guard_photo_url: null, guard_contact_number: null,
    detachment_id: null, detachment_name: null,
    effective_date: '2026-10-09', expected_return: null, notes: null, reviewer_notes: null,
    created_at: '2026-10-09T00:00:00Z', reviewed_at: null, updated_at: null,
    supervisor_name: 'SUP', reviewer_name: null, edited_by_name: null,
    submitted_by_admin: false, reviewer_is_admin: false, edited_by_is_admin: false,
    applied_to_status: null, duplicate_of: null, training_warning: null,
    recalled_replacement_name: null, attachment_count: 0, photo_urls: [],
    ao_control_no: null, ao_report_time: null, ao_shift: null, ao_sic_id: null, ao_sounded_off: null, ao_sounded_off_at: null,
    cancelled_at: null, cancelled_by: null, cancel_reason: null, prior_status: null, prior_detachment_id: null,
    rbtd_is_discipline_case: false, rbtd_violation_count: null,
  } as unknown as GuardMovementRow
}

const FILTER: SerializedFilter = { type: 'all', det: null, q: '', acknowledged_from: '2026-10-09', acknowledged_to: '2026-10-09' }
const ROWS = [mvRow('ao-1', 'assignment_order', 'Aldo Ao')]

type ClientProps = React.ComponentProps<typeof GuardMovementClient>

function props(over: Partial<ClientProps> = {}): ClientProps {
  const pending = MOVEMENT_STATUS_TAXONOMY.find((t) => t.id === 'pending')!
  return {
    sections: [{ taxonomy: pending, rows: ROWS, totalRows: 2, page: 1, perPage: 25 }],
    tiles: [], initialQ: '', initialType: null, initialDetachment: null, perPage: 25,
    prefillGuard: null, prefillType: 'on_sick_leave', prefillInitial: null, detachments: [],
    canActOnAutoFiledResignation: false,
    ackFrom: '2026-10-09', ackTo: '2026-10-09', ackFromRaw: undefined, ackToRaw: undefined,
    abtdFrom: '', abtdTo: '', abtdFromRaw: undefined, abtdToRaw: undefined,
    btdFrom: '', btdTo: '', btdFromRaw: undefined, btdToRaw: undefined,
    deployedFrom: '', deployedTo: '', deployedFromRaw: undefined, deployedToRaw: undefined,
    deployedRpcFrom: '', deployedRpcTo: '', deployedStats: aggregateDeploymentStats([]), deployedReportHref: '#',
    pendingFromRaw: undefined, pendingToRaw: undefined, flaggedFromRaw: undefined, flaggedToRaw: undefined,
    needsReviewFromRaw: undefined, needsReviewToRaw: undefined,
    sortRaw: null, exportFilter: FILTER, isSuperAdmin: false, canEdit: true, userId: 'u1', today: '2026-10-09',
    selectAllMatching: { totalMatching: 40, filter: FILTER, filterSummary: 'All movements · rows the action can\'t apply to are skipped' },
    ...over,
  }
}

const GUARD = { id: 'g1', full_name: 'Guard One', guard_code: 'G-1', guard_position: 'SG', detachment_id: 'd1' }

beforeEach(() => {
  cleanup()
  h.open.mockReset()
  h.toastError.mockReset()
  h.replace.mockReset()
  window.history.replaceState({}, '', '/dashboard/admin/deployment/guard-movement')
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})
afterEach(cleanup)

describe('GuardMovementClient — ?new= deep link follows Deployment edit', () => {
  it('opens the movement form for an editor', () => {
    render(<GuardMovementClient {...props({ prefillGuard: GUARD, canEdit: true })} />)
    expect(h.open).toHaveBeenCalledTimes(1)
    expect(h.open.mock.calls[0][0]).toMatchObject({ kind: 'movement', audience: 'admin', guard: GUARD })
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it('review=placement (#1907): the mode is captured in the open request, then stripped from the URL with ?new and ?type', () => {
    window.history.replaceState({}, '', '/dashboard/admin/deployment/guard-movement?new=g1&type=assignment_order&review=placement&det=d9')
    render(<GuardMovementClient {...props({ prefillGuard: GUARD, prefillType: 'assignment_order', prefillInitial: { review_placement: true } })} />)
    expect(h.open.mock.calls[0][0]).toMatchObject({ prefillType: 'assignment_order', prefillInitial: { review_placement: true } })
    expect(h.replace).toHaveBeenCalledWith('/dashboard/admin/deployment/guard-movement?det=d9')
  })

  it('opens nothing for a Deployment viewer and says why (adminSubmitMovement would refuse the form)', () => {
    render(<GuardMovementClient {...props({ prefillGuard: GUARD, canEdit: false })} />)
    expect(h.open).not.toHaveBeenCalled()
    expect(h.toastError).toHaveBeenCalledTimes(1)
    expect(h.toastError.mock.calls[0][0]).toBe('Read-only access for your classification')
  })

  it('shows no toast when the page was not deep-linked', () => {
    render(<GuardMovementClient {...props({ prefillGuard: null, canEdit: false })} />)
    expect(h.open).not.toHaveBeenCalled()
    expect(h.toastError).not.toHaveBeenCalled()
  })
})
