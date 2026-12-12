// @vitest-environment jsdom
// h34 for the Guard Movement queue's store-closed retry. (The provider path's own rejected / returned handling is covered by
// components/admin/queue-page/__tests__/QueueOptimisticContext.test.tsx; the status pill's no-provider fallback left with the pill, #2609 PR 3b-2a.)
//  - the store-closed retry the admin confirms in the prompt: the same, caught in the client (the prompt hook's own catch only toasts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const h = vi.hoisted(() => ({
  refresh: vi.fn(),
  safeRefresh: vi.fn(),
  noteServerReached: vi.fn(),
  crumb: vi.fn(),
  dispatch: vi.fn(),
  reassign: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/guard-movement',
  useSearchParams: () => new URLSearchParams(),
}))
// `safeRefresh` stands for the hook's probe-then-refresh (the hook itself is tested in lib/ui).
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => h.safeRefresh, noteServerReached: () => h.noteServerReached() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.crumb(...a) }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
vi.mock('../bulk-resolve', () => ({ resolveGmSelection: vi.fn(), recountGmSelection: vi.fn() }))
vi.mock('../actions', () => ({ bulkTransitionMovements: vi.fn() }))
vi.mock('../transition-dispatch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../transition-dispatch')>()),
  dispatchMovementTransition: (...a: unknown[]) => h.dispatch(...a),
}))
vi.mock('@/lib/movements/revert-reassign-actions', () => ({ revertMovementAndReassign: (...a: unknown[]) => h.reassign(...a) }))
// The "Reassign to an open store" picker: one button that picks an open store.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ onChange }: { onChange?: (d: { id: string } | null) => void }) => (
    <button type="button" onClick={() => onChange?.({ id: 'd-open' })}>pick Open Mall</button>
  ),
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
    ...over,
  }
}

const closed = { kind: 'revert' as const, canConfirm: true, detachmentId: 'd1', detachmentName: 'Old Store', endDate: '2026-10-01', guardName: 'Aldo' }
const SENTENCE = 'Aldo would go back to Old Store, which closed on Oct 1, 2026. Reopen the store first, or confirm to put the guard back without a store.'
const RESTORE_MAYBE = 'Restoring the guard failed — check your connection and try again. It may already be restored.'

beforeEach(() => {
  cleanup()
  h.noteServerReached.mockReset().mockReturnValue(false)
  h.refresh.mockReset(); h.safeRefresh.mockReset(); h.crumb.mockReset(); h.dispatch.mockReset(); h.reassign.mockReset()
  vi.clearAllMocks()
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})
afterEach(cleanup)

/** Drive the first row's status change through the keyboard layer (the card's status pill left the Queue face in #2609 PR 3b-2a; the keyboard,
 *  swipe and the Details region are the entry points to onTransition now): 'a' acknowledges a pending row; 'c' cancels (reverts) an acknowledged one. */
async function changeStatus(target: RegExp = /acknowledged/i, from: 'pending' | 'acknowledged' = 'pending') {
  const taxonomy = MOVEMENT_STATUS_TAXONOMY.find((t) => t.id === from)!
  const rows = [{ ...ROWS[0], review_status: from } as GuardMovementRow]
  render(<GuardMovementClient {...props({ sections: [{ taxonomy, rows, totalRows: 1, page: 1, perPage: 25 }] })} />)
  // A Done section (Acknowledged) is folded by default: open it so the row's status pill is on screen.
  if (taxonomy.defaultCollapsed) {
    fireEvent.click(screen.getAllByRole('button', { name: new RegExp(taxonomy.label) }).find((b) => b.hasAttribute('aria-expanded'))!)
  }
  void target
  await waitFor(() => expect(document.querySelector('[data-row-focus]')).not.toBeNull())
  fireEvent.keyDown(window, { key: 'j' })
  fireEvent.keyDown(window, { key: from === 'pending' ? 'a' : 'c' })
  // Undoing an acknowledgment asks for an optional reason first.
  if (from === 'acknowledged') fireEvent.click(await screen.findByRole('button', { name: 'Confirm' }))
}

describe('GuardMovementClient store-closed retry — rejected and returned results', () => {
  async function confirmRestore(retry: () => Promise<unknown>) {
    h.dispatch
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockImplementationOnce(retry)
    await changeStatus()
    expect(await dialog()).toHaveTextContent(SENTENCE)
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(h.dispatch).toHaveBeenCalledTimes(2))
    expect(h.dispatch.mock.calls[1][4]).toBe(true) // confirmClosedStore
  }

  it('REJECTS: the fixed sentence once (the prompt hook does not toast a second one), ONE breadcrumb, exactly one safe refresh', async () => {
    await confirmRestore(() => Promise.reject(new Error('secret_sql_text')))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(RESTORE_MAYBE, { duration: 5000 }))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(h.crumb).toHaveBeenCalledTimes(1)
    expect(h.crumb).toHaveBeenCalledWith('action.rejected', 'guard-movement:store-closed-retry')
    expect(h.safeRefresh).toHaveBeenCalledTimes(1)
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('returned error: its text, noteServerReached() called, no refresh when nothing is owed', async () => {
    await confirmRestore(async () => ({ ok: false, error: 'Aldo is not on leave any more.' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Aldo is not on leave any more.', { duration: 5000 }))
    expect(h.noteServerReached).toHaveBeenCalledTimes(2) // the refused first dispatch is noted once, by the optimistic runner (R1-S1: onTransition no longer notes under it), the confirmed retry once
    expect(h.crumb).not.toHaveBeenCalled()
    expect(h.safeRefresh).not.toHaveBeenCalled()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('ok: one safe refresh, never a bare router.refresh', async () => {
    await confirmRestore(async () => ({ ok: true }))
    await waitFor(() => expect(h.safeRefresh).toHaveBeenCalledTimes(1))
    expect(h.refresh).not.toHaveBeenCalled() // the first call was refused quietly, so the provider does not repaint either
  })
})

// #2435: the retry's failure was only toasted (a store that closed after the licence reason was a dead end) and the Reassign carried no reason.
describe('GuardMovementClient: a licence reason already given, then the store is closed', () => {
  const licence = { ok: false, error: 'Licence expired on 5 Mar 2026', licenceBlocked: { state: 'expired', date: '2026-03-05', canOverride: true, unprovable: false } }
  async function giveReasonThenMeetClosedStore(target?: RegExp, from?: 'pending' | 'acknowledged') {
    h.dispatch
      .mockResolvedValueOnce(licence)
      .mockResolvedValueOnce({ ok: false, error: SENTENCE, storeClosed: closed })
      .mockResolvedValue({ ok: true })
    await changeStatus(target, from)
    fireEvent.change(await screen.findByLabelText('Reason for override'), { target: { value: 'approved by ops' } })
    fireEvent.click(await dialogBtn('Complete with this reason'))
    await waitFor(() => expect(h.dispatch).toHaveBeenCalledTimes(2))
    expect(h.dispatch.mock.calls[1][5]).toBe('approved by ops')
    expect(h.dispatch.mock.calls[1][4]).toBeUndefined() // the first call carried no closed-store answer
    // The store prompt replaced the licence box through a queue advance: it ignores input for QUEUE_ADVANCE_SETTLE_MS.
    expect(await dialog()).toHaveTextContent(SENTENCE)
    await waitFor(async () => expect(await dialogBtn('Restore without a store')).not.toHaveAttribute('aria-disabled', 'true'), { timeout: 2500 })
  }

  it('Restore without a store re-sends the status change WITH the reason; no second licence box', async () => {
    await giveReasonThenMeetClosedStore()
    fireEvent.click(await dialogBtn('Restore without a store'))
    await waitFor(() => expect(h.dispatch).toHaveBeenCalledTimes(3))
    expect(h.dispatch.mock.calls[2][4]).toBe(true)
    expect(h.dispatch.mock.calls[2][5]).toBe('approved by ops')
    expect(screen.queryByLabelText('Reason for override')).toBeNull()
  })

  it('Reassign to an open store sends the reason too; no second licence box', async () => {
    h.reassign.mockResolvedValue({ ok: true, outcome: 'reassigned', message: 'Reverted and reassigned to Open Mall.' })
    await giveReasonThenMeetClosedStore(/pending/i, 'acknowledged')
    fireEvent.click(await dialogBtn('Reassign to an open store'))
    fireEvent.click(await screen.findByText('pick Open Mall'))
    fireEvent.click(await dialogBtn('Put back and reassign'))
    await waitFor(() => expect(h.reassign).toHaveBeenCalledTimes(1))
    expect(h.reassign).toHaveBeenCalledWith(expect.objectContaining({ movementId: 'ao-1', kind: 'cancel', detachmentId: 'd-open', licenceOverrideReason: 'approved by ops' })) // 'c' (cancel an acknowledged row) is the keyboard's revert; the reason carry-through is what is pinned
    expect(screen.queryByLabelText('Reason for override')).toBeNull()
  })
})
