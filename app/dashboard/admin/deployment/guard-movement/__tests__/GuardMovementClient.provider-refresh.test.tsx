// @vitest-environment jsdom
// R1-S1 (#2109): under the REAL QueueOptimisticProvider (and the REAL useSafeRefresh, with a held ping) a returned error that owes a recovery
// refresh repaints ONCE. The provider owns noteServerReached() and the owed refresh; GuardMovementClient.onTransition used to note + refresh too,
// and its in-flight refresh made the provider's own note report "owed" again, so two probes ran and router.refresh() fired twice.
// Setup: a first, REJECTED change leaves the connection-lost toast up (an owed refresh); the second change then returns an error.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialog } from '@/__tests__/helpers/confirm-dialog'

const h = vi.hoisted(() => ({
  refresh: vi.fn(),
  dispatch: vi.fn(),
  pings: 0,
  pingMode: 'fail' as 'fail' | 'hold',
  held: [] as Array<() => void>,
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/guard-movement',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
vi.mock('../bulk-resolve', () => ({ resolveGmSelection: vi.fn(), recountGmSelection: vi.fn() }))
vi.mock('../actions', () => ({ bulkTransitionMovements: vi.fn() }))
vi.mock('../transition-dispatch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transition-dispatch')>()),
  dispatchMovementTransition: (...a: unknown[]) => h.dispatch(...a),
}))
vi.mock('../export-actions', () => ({ exportGuardMovementRows: vi.fn(async () => []) }))
vi.mock('../QueueNewItemsBanner', () => ({ QueueNewItemsBanner: () => null }))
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
import { OFFLINE_TOAST_TEXT, noteServerReached } from '@/lib/ui/safe-refresh'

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

function props(): ClientProps {
  const pending = MOVEMENT_STATUS_TAXONOMY.find((t) => t.id === 'pending')!
  return {
    sections: [{ taxonomy: pending, rows: ROWS, totalRows: 1, page: 1, perPage: 25 }],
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
    selectAllMatching: undefined,
  }
}

const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Aldo' }
const SENTENCE = 'Aldo would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'

beforeEach(() => {
  cleanup()
  noteServerReached() // the hook's owed-refresh flag is module-level: drop what the previous test's unmount handed off
  h.refresh.mockReset(); h.dispatch.mockReset()
  vi.clearAllMocks()
  h.pings = 0; h.pingMode = 'fail'; h.held = []
  // The real probe's fetch: 'fail' = the server is unreachable; 'hold' = the ping stays pending until the test releases it.
  vi.stubGlobal('fetch', () => {
    h.pings++
    if (h.pingMode === 'fail') return Promise.reject(new Error('network down'))
    return new Promise((resolve) => { h.held.push(() => resolve({ ok: true })) })
  })
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

/** Acknowledge the first row through the keyboard layer ('j' focuses it, 'a' acknowledges): the card's status pill left the Queue face in #2609 PR 3b-2a. */
async function pick() {
  await waitFor(() => expect(document.querySelector('[data-row-focus]')).not.toBeNull())
  fireEvent.keyDown(window, { key: 'j' })
  fireEvent.keyDown(window, { key: 'a' })
}

/** A rejected change with the server unreachable: the connection-lost toast goes up, so a recovery refresh is owed. */
async function leaveARefreshOwed() {
  render(<GuardMovementClient {...props()} />)
  h.dispatch.mockRejectedValueOnce(new Error('connection reset'))
  await pick()
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: 'safe-refresh-offline' })))
  expect(h.pings).toBe(1)
  expect(h.refresh).not.toHaveBeenCalled()
  h.pingMode = 'hold'
}

async function settle() {
  await new Promise((r) => setTimeout(r, 30))
}

describe('GuardMovementClient under the real optimistic provider — one recovery refresh', () => {
  it('a returned error that owes a refresh: ONE probe and ONE router.refresh()', async () => {
    await leaveARefreshOwed()
    h.dispatch.mockResolvedValueOnce({ ok: false, error: 'Only admins can acknowledge.' })
    await pick()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Only admins can acknowledge.', { duration: 5000 }))
    await settle()
    expect(h.pings).toBe(2) // the failed first one + exactly one for the owed refresh
    h.held.forEach((release) => release())
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await settle()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('the quiet store-closed refusal that owes a refresh: ONE probe and ONE router.refresh()', async () => {
    await leaveARefreshOwed()
    h.dispatch.mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
    await pick()
    expect(await dialog()).toHaveTextContent(SENTENCE)
    await settle()
    expect(h.pings).toBe(2)
    h.held.forEach((release) => release())
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await settle()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
})
