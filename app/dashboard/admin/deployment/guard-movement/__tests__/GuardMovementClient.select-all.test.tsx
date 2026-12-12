// @vitest-environment jsdom
// Guard Movements "select all N matching": renders the REAL client + REAL queue shell (only the network /
// heavy children are mocked) and drives the banner → bulk bar → typed-count confirm → resolver path.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

const h = vi.hoisted(() => ({
  resolve: vi.fn(),
  recount: vi.fn(),
  transition: vi.fn(),
  refresh: vi.fn(),
  crumb: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/deployment/guard-movement',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
vi.mock('../bulk-resolve', () => ({
  resolveGmSelection: (...a: unknown[]) => h.resolve(...a),
  recountGmSelection: (...a: unknown[]) => h.recount(...a),
}))
vi.mock('../actions', () => ({ bulkTransitionMovements: (...a: unknown[]) => h.transition(...a) }))
vi.mock('../export-actions', () => ({ exportGuardMovementRows: vi.fn(async () => []) }))
vi.mock('../QueueNewItemsBanner', () => ({ QueueNewItemsBanner: () => null }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.crumb(...a) }))
vi.mock('sonner', () => ({ toast: { error: (...a: unknown[]) => h.toastError(...a), success: vi.fn(), dismiss: vi.fn() } }))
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
import { MOVEMENT_STATUS_TAXONOMY, TAXONOMY_BY_SECTION } from '../guard-movement-config'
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
const ROWS = [mvRow('rbtd-1', 'request_back_to_duty', 'Rita Rbtd'), mvRow('ao-1', 'assignment_order', 'Aldo Ao')]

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

const rowEl = (name: string) => screen.getAllByText(name)[0].closest('tr') as HTMLElement
const tick = (name: string) => fireEvent.click(within(rowEl(name)).getByRole('checkbox'))
const barBtn = (name: string) => within(screen.getByText(/\d+ selected/).closest('div') as HTMLElement).getByRole('button', { name }) as HTMLButtonElement

async function enterSelectAllWithMixedKinds() {
  fireEvent.click(screen.getByRole('button', { name: 'Select' }))
  tick('Rita Rbtd'); tick('Aldo Ao')
  // ids mode with an AO ticked: Approve returns is disabled client-side
  expect(barBtn('Approve returns').disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: /Select all 40 movements matching/ }))
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  cleanup()
  ping = stubPing() // the server answers; the recovery refresh probes /api/public/ping first
  h.toastError.mockReset()
  h.resolve.mockReset().mockResolvedValue({ ok: true, matched: 0, eligible: [], skipped: [] })
  h.recount.mockReset().mockResolvedValue(40)
  h.transition.mockReset()
  h.refresh.mockReset(); h.crumb.mockReset()
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('GuardMovementClient — select all matching', () => {
  it('a mixed RBTD + AO selection: Approve returns is enabled after select-all and resolves through the server resolver', { timeout: 30_000 }, async () => {
    render(<GuardMovementClient {...props()} />)
    await enterSelectAllWithMixedKinds()
    expect(screen.getByText(/All 40 movements matching/)).toBeTruthy()

    // filter mode: the server reports skips, so the button is enabled
    expect(barBtn('Approve returns').disabled).toBe(false)
    fireEvent.click(barBtn('Approve returns'))

    // 40 > 25 → typed-count confirm, count from the live recount
    const confirm = await screen.findByRole('dialog')
    await waitFor(() => expect(h.recount).toHaveBeenCalledWith({ mode: 'filter', filter: FILTER, excludedIds: [] }))
    fireEvent.change(await within(confirm).findByPlaceholderText('Type 40 to confirm'), { target: { value: '40' } })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Approve returns' }))

    await waitFor(() => expect(h.resolve).toHaveBeenCalledWith({
      selection: { mode: 'filter', filter: FILTER, excludedIds: [] },
      action: 'approve_rbtd',
    }))
    expect(h.transition).not.toHaveBeenCalled()   // resolver returned nothing eligible
  })

  it('over the 5,000 read ceiling: the confirm shows the exact copy, Confirm stays disabled, no Retry, nothing resolves', { timeout: 30_000 }, async () => {
    h.recount.mockResolvedValue({ error: 'Too many movements match (more than 5,000). Refine the filter.' })
    render(<GuardMovementClient {...props()} />)
    await enterSelectAllWithMixedKinds()
    fireEvent.click(barBtn('Approve returns'))
    const confirm = await screen.findByRole('dialog')
    expect(await within(confirm).findByText('Too many movements match (more than 5,000). Refine the filter.')).toBeTruthy()
    expect(within(confirm).queryByRole('button', { name: 'Retry' })).toBeNull()
    expect((within(confirm).getByRole('button', { name: 'Approve returns' }) as HTMLButtonElement).disabled).toBe(true)
    expect(h.resolve).not.toHaveBeenCalled()
  })

  it('unticking a row in select-all mode sends it as an excluded id', { timeout: 30_000 }, async () => {
    render(<GuardMovementClient {...props()} />)
    await enterSelectAllWithMixedKinds()
    tick('Aldo Ao')   // in filter mode this EXCLUDES the row
    fireEvent.click(barBtn('Approve returns'))
    const confirm = await screen.findByRole('dialog')
    await waitFor(() => expect(h.recount).toHaveBeenCalledWith({ mode: 'filter', filter: FILTER, excludedIds: ['ao-1'] }))
    fireEvent.change(await within(confirm).findByPlaceholderText('Type 40 to confirm'), { target: { value: '40' } })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Approve returns' }))
    await waitFor(() => expect(h.resolve).toHaveBeenCalledWith({
      selection: { mode: 'filter', filter: FILTER, excludedIds: ['ao-1'] }, action: 'approve_rbtd',
    }))
  })

  // ── the run itself (ids mode: no typed-count confirm in the way) ─────────────────────────────────────────
  async function runApproveOnRbtd() {
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    tick('Rita Rbtd')
    fireEvent.click(barBtn('Approve returns'))
  }
  const eligibleRbtd = { id: 'rbtd-1', review_status: 'pending', movement_type: 'request_back_to_duty', fromStatus: 'pending', label: 'RITA RBTD' }

  it('a lost response: reconciles, shows the saved-but-lost warning with a link, refreshes ONCE, no raw error', { timeout: 30_000 }, async () => {
    h.resolve
      .mockResolvedValueOnce({ ok: true, matched: 1, eligible: [eligibleRbtd], skipped: [] })
      .mockResolvedValueOnce({ ok: true, matched: 1, eligible: [], skipped: [{ id: 'rbtd-1', reason: 'x', status: 'approved_back_to_duty', label: 'RITA RBTD' }] })
    h.transition.mockRejectedValue(new Error('<html>502 Bad Gateway</html>'))
    render(<GuardMovementClient {...props()} />)
    await runApproveOnRbtd()
    expect(await screen.findByText('Check these movements')).toBeTruthy()
    expect(screen.getByText("Saved, but the response was lost — open the movement to check the guard's record")).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Rita Rbtd (C-rbtd-1)' }).getAttribute('href'))
      .toBe('/dashboard/admin/deployment/guard-movement/rbtd-1')
    expect(screen.queryByText(/502|Bad Gateway/)).toBeNull()
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    expect(h.resolve).toHaveBeenLastCalledWith({ selection: { mode: 'ids', ids: ['rbtd-1'] }, action: 'approve_rbtd' })
  })

  it('an all-warning batch (applied 0, outcome unknown) still refreshes once, and lists the row to check', { timeout: 30_000 }, async () => {
    h.resolve.mockResolvedValueOnce({ ok: true, matched: 1, eligible: [eligibleRbtd], skipped: [] })
    h.transition.mockResolvedValue({ ok: true, results: [{ id: 'rbtd-1', ok: false, outcomeUnknown: true, error: 'x' }] })
    render(<GuardMovementClient {...props()} />)
    await runApproveOnRbtd()
    expect(await screen.findByText('Outcome unknown — open the movement to check')).toBeTruthy()
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a clean run refreshes once; a run that changed nothing does not refresh', { timeout: 30_000 }, async () => {
    h.resolve.mockResolvedValueOnce({ ok: true, matched: 1, eligible: [eligibleRbtd], skipped: [] })
    h.transition.mockResolvedValue({ ok: true, results: [{ id: 'rbtd-1', ok: true }] })
    render(<GuardMovementClient {...props()} />)
    await runApproveOnRbtd()
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    cleanup(); h.refresh.mockClear()

    h.resolve.mockResolvedValueOnce({ ok: true, matched: 1, eligible: [], skipped: [{ id: 'rbtd-1', reason: 'Not available from Flagged.', status: 'flagged' }] })
    render(<GuardMovementClient {...props()} />)
    await runApproveOnRbtd()
    expect(await screen.findByText('Not available from Flagged.')).toBeTruthy()
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('R1-B1: a run that changed nothing still settles an owed connection-lost state with one refresh', { timeout: 30_000 }, async () => {
    // An earlier bulk run lost its response and the recovery probe failed (the toast is up, a refresh is owed); the retry is answered but every
    // row is now skipped, so nothing was touched — the server answered, so the owed refresh must still run once.
    const ping = stubPing({ reachable: false })
    h.resolve.mockRejectedValueOnce(new Error('Failed to find Server Action "abc"'))
    render(<GuardMovementClient {...props()} />)
    await runApproveOnRbtd()
    expect(await screen.findByText('Approve failed — check your connection and try again.')).toBeTruthy()
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()

    // R2-F1: retry on the SAME instance (no remount: a remount's mount-time settle would refresh by itself and mask the bug), with the
    // selection and the bar still up, once the connection is back.
    ping.setReachable(true)
    h.resolve.mockResolvedValueOnce({ ok: true, matched: 1, eligible: [], skipped: [{ id: 'rbtd-1', reason: 'Not available from Flagged.', status: 'flagged' }] })
    fireEvent.click(barBtn('Approve returns'))
    expect(await screen.findByText('Not available from Flagged.')).toBeTruthy()
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })

  it('a chunk that rejects with the server unreachable: no router.refresh, the connection toast is shown, the "Check these movements" list stays', { timeout: 30_000 }, async () => {
    ping.setReachable(false)
    h.resolve
      .mockResolvedValueOnce({ ok: true, matched: 1, eligible: [eligibleRbtd], skipped: [] })
      .mockRejectedValueOnce(new Error('Failed to fetch')) // the reconcile re-read fails too: every row is "Outcome unknown"
    h.transition.mockRejectedValue(new Error('Failed to fetch'))
    render(<GuardMovementClient {...props()} />)
    await runApproveOnRbtd()
    expect(await screen.findByText('Check these movements')).toBeTruthy()
    expect(screen.getByText('Outcome unknown — open the movement to check')).toBeTruthy()
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(screen.getByText('Check these movements')).toBeTruthy() // still on screen after the probe settled
  })

  it('a rejected resolver shows the fixed copy (never the raw text), one breadcrumb and one refresh', { timeout: 30_000 }, async () => {
    h.resolve.mockRejectedValue(new Error('Failed to find Server Action "abc"'))
    render(<GuardMovementClient {...props()} />)
    await runApproveOnRbtd()
    expect(await screen.findByText('Approve failed — check your connection and try again.')).toBeTruthy()
    expect(screen.queryByText(/Server Action/)).toBeNull()
    expect(h.crumb).toHaveBeenCalledWith('action.rejected', 'guard-movement:bulk-approve_rbtd')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('a signed-out bulk run: the signed-out note is shown, nothing is re-read (no router.refresh, no probe), the typed selection stays', { timeout: 30_000 }, async () => {
    h.resolve.mockResolvedValueOnce({ ok: true, matched: 1, eligible: [eligibleRbtd], skipped: [] })
    h.transition.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    render(<GuardMovementClient {...props()} />)
    await runApproveOnRbtd()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeTruthy()
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(ping.pings()).toBe(0)
    expect(h.resolve).toHaveBeenCalledTimes(1)   // no reconcile re-read either
    expect(screen.queryByText('Check these movements')).toBeNull()
    expect(barBtn('Approve returns')).toBeTruthy() // the bar (selection) is still up
  })

  it('a signed-out bulk run after a committed chunk: the result stays on screen with the signed-out toast, no refresh', { timeout: 30_000 }, async () => {
    const many = Array.from({ length: 26 }, (_, i) => ({ ...eligibleRbtd, id: i === 0 ? 'rbtd-1' : `x-${i}` }))
    h.resolve.mockResolvedValueOnce({ ok: true, matched: 26, eligible: many, skipped: [] })
    h.transition
      .mockResolvedValueOnce({ ok: true, results: many.slice(0, 25).map((e) => ({ id: e.id, ok: true })) })
      .mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    render(<GuardMovementClient {...props()} />)
    await runApproveOnRbtd()
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(SIGNED_OUT_NOTE, expect.anything()))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(ping.pings()).toBe(0)
    expect(h.resolve).toHaveBeenCalledTimes(1)
  })

  it('R1-B1: a signed-out chunk after warnings-only chunk (applied 0): the warnings stay on screen with the signed-out toast, no refresh', { timeout: 30_000 }, async () => {
    const many = Array.from({ length: 26 }, (_, i) => ({ ...eligibleRbtd, id: i === 0 ? 'rbtd-1' : `x-${i}` }))
    h.resolve.mockResolvedValueOnce({ ok: true, matched: 26, eligible: many, skipped: [] })
    h.transition
      .mockResolvedValueOnce({ ok: true, results: many.slice(0, 25).map((e) => (e.id === 'rbtd-1' ? { id: e.id, ok: false, outcomeUnknown: true, error: 'x' } : { id: e.id, ok: false, error: 'Not changed' })) })
      .mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    render(<GuardMovementClient {...props()} />)
    await runApproveOnRbtd()
    expect(await screen.findByText('Outcome unknown — open the movement to check')).toBeTruthy()
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(SIGNED_OUT_NOTE, expect.anything()))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(ping.pings()).toBe(0)
  })

  it('a rejected resolver with the server unreachable: no router.refresh, the connection toast is shown, the fixed copy stays', { timeout: 30_000 }, async () => {
    ping.setReachable(false)
    h.resolve.mockRejectedValue(new Error('Failed to find Server Action "abc"'))
    render(<GuardMovementClient {...props()} />)
    await runApproveOnRbtd()
    expect(await screen.findByText('Approve failed — check your connection and try again.')).toBeTruthy()
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
  })

  it('without selectAllMatching data no banner is offered (ids mode only)', () => {
    render(<GuardMovementClient {...props({ selectAllMatching: undefined })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    tick('Rita Rbtd')
    expect(screen.queryByRole('button', { name: /Select all .* matching/ })).toBeNull()
  })
})

// ── Print Assignment Orders: ONE window, opened synchronously inside the click (spec §5.7) ─────────────────────────────────────
describe('GuardMovementClient — Print Assignment Orders opens one batch window', () => {
  const BASE = '/dashboard/admin/deployment/guard-movement/print-batch'
  let open: ReturnType<typeof vi.fn>
  beforeEach(() => {
    open = vi.fn(() => ({}) as Window)
    window.open = open as unknown as typeof window.open
  })

  it('ids mode: ONE window.open to ?ids=… (never one window per id), inside the click with nothing awaited', { timeout: 30_000 }, () => {
    render(<GuardMovementClient {...props({ sections: [{ ...props().sections[0], rows: [mvRow('ao-1', 'assignment_order', 'Aldo Ao'), mvRow('ao-2', 'for_ojt', 'Olga Ojt')] }] })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    tick('Aldo Ao'); tick('Olga Ojt')
    fireEvent.click(barBtn('Print Assignment Orders'))
    // no `await` between the click and the assertion: a popup blocker only allows window.open in the click's own tick
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(`${BASE}?ids=ao-1,ao-2`, '_blank')
    expect(h.resolve).not.toHaveBeenCalled()   // the server resolves inside the new window, not before opening it
  })

  it('a blocked pop-up (window.open → null) says so and keeps the selection', { timeout: 30_000 }, async () => {
    open.mockReturnValue(null)
    render(<GuardMovementClient {...props({ sections: [{ ...props().sections[0], rows: [mvRow('ao-1', 'assignment_order', 'Aldo Ao')] }] })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    tick('Aldo Ao')
    fireEvent.click(barBtn('Print Assignment Orders'))
    expect(await screen.findByText('The print window was blocked — allow pop-ups for this site and try again.')).toBeTruthy()
    expect(screen.getByText(/1 selected/)).toBeTruthy()
  })

  it('select-all: Print stays enabled with an RBTD ticked (filterModeEligibility: server) and, after the typed-count Confirm, opens ?filter=…&excluded=… synchronously', { timeout: 30_000 }, async () => {
    render(<GuardMovementClient {...props()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    tick('Rita Rbtd'); tick('Aldo Ao')
    expect(barBtn('Print Assignment Orders').disabled).toBe(true)   // ids mode: an RBTD is not printable
    fireEvent.click(screen.getByRole('button', { name: /Select all 40 movements matching/ }))
    expect(barBtn('Print Assignment Orders').disabled).toBe(false)
    tick('Rita Rbtd')   // select-all mode: unticking EXCLUDES the row

    fireEvent.click(barBtn('Print Assignment Orders'))
    expect(open).not.toHaveBeenCalled()   // the shell's confirm dialog comes first
    const confirm = await screen.findByRole('dialog')
    await waitFor(() => expect(h.recount).toHaveBeenCalled())
    fireEvent.change(await within(confirm).findByPlaceholderText('Type 40 to confirm'), { target: { value: '40' } })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Print Assignment Orders' }))

    // Confirm click → window.open with no awaited call in between (the dialog's handler is synchronous up to onBulk)
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(`${BASE}?filter=${encodeURIComponent(JSON.stringify(FILTER))}&excluded=rbtd-1`, '_blank')
    expect(h.resolve).not.toHaveBeenCalled()
  })

  it('select-all minus more than 100 unticked rows is refused with the cap copy and no window opens', { timeout: 60_000 }, async () => {
    const many = Array.from({ length: 101 }, (_, i) => mvRow(`ao-${i}`, 'assignment_order', `Guard ${i}`))
    render(<GuardMovementClient {...props({ sections: [{ ...props().sections[0], rows: many, totalRows: 101, perPage: 200 }], selectAllMatching: { totalMatching: 500, filter: FILTER, filterSummary: 'All' } })} />)
    // getByRole over a 101-row table recomputes every element's accessible name: ~20s per lookup on a loaded
    // machine, which is what pushed this test past 180s (getByLabelText is no better: ~10s). Text and attribute
    // lookups find the same controls in a fraction of that.
    fireEvent.click(screen.getByText('Select', { selector: 'button' }))
    tick('Guard 0')
    fireEvent.click(screen.getByText(/Select all 500 movements matching/, { selector: 'button' }))
    // select-all mode: unticking EXCLUDES rows → untick the whole section with its header box = 101 exclusions in
    // ONE click. (It used to untick the 101 row boxes one by one; each click re-rendered the whole table, ~20s
    // locally and over 180s on a loaded machine. The one-row untick path is covered by the test above.)
    const header = document.querySelector('input[aria-label="Select all pending rows"]') as HTMLInputElement
    expect(header).not.toBeNull()
    expect(header.checked).toBe(true)
    fireEvent.click(header)
    expect(header.checked).toBe(false)
    h.recount.mockResolvedValue(399)
    fireEvent.click(barBtn('Print Assignment Orders'))
    const confirm = await screen.findByRole('dialog')
    fireEvent.change(await within(confirm).findByPlaceholderText('Type 399 to confirm'), { target: { value: '399' } })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Print Assignment Orders' }))
    expect(await screen.findByText('Too many rows unticked to print at once (101). Narrow the filter instead.')).toBeTruthy()
    expect(open).not.toHaveBeenCalled()
  })
})

describe('GuardMovementClient — a filter change mid-run', () => {
  it('the shell drops the select-all, the run carries on against the confirmed query and finishes (one refresh)', { timeout: 30_000 }, async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      id: `m${i}`, review_status: 'pending', movement_type: 'request_back_to_duty', fromStatus: 'pending', label: `G${i}`,
    }))
    h.resolve.mockResolvedValueOnce({ ok: true, matched: 30, eligible: many, skipped: [] })
    let releaseFirst!: () => void
    h.transition
      .mockImplementationOnce(({ ids }: { ids: string[] }) => new Promise((res) => {
        releaseFirst = () => res({ ok: true, results: ids.map((id) => ({ id, ok: true })) })
      }))
      .mockImplementation(async ({ ids }: { ids: string[] }) => ({ ok: true, results: ids.map((id) => ({ id, ok: true })) }))

    const first = props()
    const { rerender } = render(<GuardMovementClient {...first} />)
    await enterSelectAllWithMixedKinds()
    h.recount.mockResolvedValue(30)
    fireEvent.click(barBtn('Approve returns'))
    const confirm = await screen.findByRole('dialog')
    await waitFor(() => expect(h.recount).toHaveBeenCalled())
    fireEvent.change(await within(confirm).findByPlaceholderText('Type 30 to confirm'), { target: { value: '30' } })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Approve returns' }))
    await waitFor(() => expect(h.transition).toHaveBeenCalledTimes(1))   // chunk 1 is in flight

    // the admin edits the filter now: the page re-renders with a different captured filter
    const changed = props({
      selectAllMatching: { totalMatching: 12, filter: { ...FILTER, type: 'on_sick_leave' }, filterSummary: 'Sick leave' },
    })
    rerender(<GuardMovementClient {...changed} />)
    await waitFor(() => expect(screen.queryByText(/All 40 movements matching/)).toBeNull())   // the shell cleared the select-all

    releaseFirst()
    // the run still finishes: chunk 2 goes out, on the CONFIRMED selection (resolved exactly once)
    await waitFor(() => expect(h.transition).toHaveBeenCalledTimes(2))
    expect(h.transition.mock.calls.flatMap(([i]) => (i as { ids: string[] }).ids)).toEqual(many.map((m) => m.id))
    expect(h.resolve).toHaveBeenCalledTimes(1)
    expect(h.resolve).toHaveBeenCalledWith({ selection: { mode: 'filter', filter: FILTER, excludedIds: [] }, action: 'approve_rbtd' })
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })
})

describe('GuardMovementClient — a failed guard search', () => {
  it('shows the fixed "Search failed — try again" card, no sections, and Retry refreshes the page', async () => {
    render(<GuardMovementClient {...props({ searchFailed: true, sections: [], selectAllMatching: undefined, initialQ: 'cruz' })} />)
    const card = screen.getByTestId('gm-search-failed')
    expect(card.textContent).toContain('Search failed — try again')
    expect(screen.queryByText('Rita Rbtd')).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })

  it('Retry with the server unreachable: no router.refresh, the connection toast is shown, the card stays', async () => {
    ping.setReachable(false)
    render(<GuardMovementClient {...props({ searchFailed: true, sections: [], selectAllMatching: undefined, initialQ: 'cruz' })} />)
    const card = screen.getByTestId('gm-search-failed')
    fireEvent.click(within(card).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
    expect(screen.getByTestId('gm-search-failed')).toBeTruthy()
  })

  it('no card when the search worked', () => {
    render(<GuardMovementClient {...props()} />)
    expect(screen.queryByTestId('gm-search-failed')).toBeNull()
  })
})

describe('GuardMovementClient — Queue sections (#2609 PR 3b-1)', () => {
  const sec = (id: keyof typeof TAXONOMY_BY_SECTION, rows: GuardMovementRow[] = []) =>
    ({ taxonomy: TAXONOMY_BY_SECTION[id], rows, totalRows: rows.length, page: 1, perPage: 25 })
  const headings = () => Array.from(document.querySelectorAll('h2, h3')).map((h) => h.textContent ?? '')

  // Catches: Other-report sections cluttering the page when empty, or an RBTD row listed below the approvals.
  it('renders the RBTD group above Other and hides empty Other sections', () => {
    render(<GuardMovementClient {...props({
      sections: [sec('rbtd_pending', [ROWS[0]]), sec('approved_back_to_duty'), sec('pending'), sec('needs_review'), sec('flagged')],
    })} />)
    const text = document.body.textContent ?? ''
    const iWait = text.indexOf('Waiting for your approval to return to duty')
    const iApproved = text.indexOf('Approved — waiting for Assignment Order')
    const iOther = text.indexOf('Other reports to review')
    expect(iWait).toBeGreaterThanOrEqual(0)
    expect(iWait).toBeLessThan(iApproved)
    expect(iApproved).toBeLessThan(iOther)
    expect(text).toContain('Nothing else is waiting for review ✓')
    expect(text).not.toContain('Needs Review')
    void headings
  })

  // Catches: an explicit date range on an empty Other section hiding the section that holds the range inputs.
  it('keeps an empty Other section whose own range is set', () => {
    render(<GuardMovementClient {...props({
      sections: [sec('rbtd_pending', [ROWS[0]]), sec('pending'), sec('needs_review'), sec('flagged')],
      pendingFromRaw: '2026-11-01',
    })} />)
    expect(screen.getAllByText('Pending').length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toContain('Nothing else is waiting for review ✓')
  })

  // Catches: select-all silently reaching the folded Done lists with no word on it in the banner.
  it('select-all banner names the open scope', async () => {
    render(<GuardMovementClient {...props({
      sections: [sec('rbtd_pending', [ROWS[0]])],
      selectAllMatching: { totalMatching: 40, filter: FILTER, filterSummary: 'All movements · open lists only (Done is not included)' },
    })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    tick('Rita Rbtd')
    fireEvent.click(screen.getByRole('button', { name: /Select all 40 movements matching/ }))
    expect(screen.getByText(/open lists only/)).toBeTruthy()
  })

  // Catches: a flagged-only queue (tile: "Waiting for return approval: 1") with the Pending approval list saying "No one is waiting".
  it('Pending approval says "No pending return requests" while another waiting list has a request, and "No one is waiting" only when all three are empty', () => {
    const { unmount } = render(<GuardMovementClient {...props({
      sections: [sec('rbtd_pending'), sec('rbtd_needs_review'), sec('rbtd_flagged', [ROWS[0]])],
    })} />)
    expect(document.body.textContent).toContain('No pending return requests')
    expect(document.body.textContent).not.toContain('No one is waiting for return approval')
    unmount()
    render(<GuardMovementClient {...props({ sections: [sec('rbtd_pending'), sec('rbtd_needs_review'), sec('rbtd_flagged')] })} />)
    expect(document.body.textContent).toContain('No one is waiting for return approval')
  })

  // Catches: the all-clear "No one is waiting for return approval" shown while a date range hides waiting guards.
  it('Pending approval keeps "No pending return requests" when a section date range narrows the view', () => {
    render(<GuardMovementClient {...props({
      sections: [sec('rbtd_pending'), sec('rbtd_needs_review'), sec('rbtd_flagged')],
      pendingFromRaw: '2026-11-01',
    })} />)
    expect(document.body.textContent).not.toContain('No one is waiting for return approval')
    expect(document.body.textContent).toContain('No pending return requests')
  })

  // Catches: a cleared date range (Apply with blank dates sends ?pending_from=) counting as active, so the all-clear never returns.
  it('Pending approval says "No one is waiting" again when the date range was cleared (blank value)', () => {
    render(<GuardMovementClient {...props({
      sections: [sec('rbtd_pending'), sec('rbtd_needs_review'), sec('rbtd_flagged')],
      pendingFromRaw: '',
    })} />)
    expect(document.body.textContent).toContain('No one is waiting for return approval')
  })

  // Catches: the roster-import-returns view claiming nobody is waiting (return approval or other reports) when the filter only hides them.
  it('import-returns view: neither all-clear sentence is shown, the Other placeholder is neutral', () => {
    render(<GuardMovementClient {...props({
      sections: [sec('rbtd_pending'), sec('rbtd_needs_review'), sec('rbtd_flagged'), sec('pending'), sec('needs_review'), sec('flagged')],
      importReturnsActive: true,
    })} />)
    const text = document.body.textContent ?? ''
    expect(text).not.toContain('No one is waiting for return approval')
    expect(text).toContain('No pending return requests')
    expect(text).not.toContain('Nothing else is waiting for review ✓')
    expect(text).toContain('No other reports in this view')
  })

  // Catches: a section whose read failed counting as "nothing else is waiting" (an affirmative all-clear over a failed read).
  it('a failed Other section keeps its "couldn\'t load" state and the all-clear line is not shown', () => {
    render(<GuardMovementClient {...props({
      sections: [sec('rbtd_pending', [ROWS[0]]), { ...sec('pending'), loadFailed: true }, sec('needs_review'), sec('flagged')],
    })} />)
    expect(document.body.textContent).not.toContain('Nothing else is waiting for review ✓')
    expect(screen.getAllByText('Pending').length).toBeGreaterThan(0)
  })

  const ACK_ROW = { ...mvRow('ack-1', 'on_sick_leave', 'Ada Ack'), review_status: 'acknowledged' } as GuardMovementRow
  const withAck = (extra: Partial<ClientProps> = {}) => props({
    sections: [sec('rbtd_pending', [ROWS[0]]), sec('acknowledged', [ACK_ROW])], ...extra,
  })
  // The section header's fold toggle (the only button with aria-expanded whose name carries the section label).
  const expandDone = (label: string) =>
    fireEvent.click(screen.getAllByRole('button', { name: new RegExp(label) }).find((b) => b.hasAttribute('aria-expanded'))!)

  // Catches: after "Select all matching" (open lists only) an expanded Done row showing ticked, so unticking it lowers the
  // count and can hide the bar while open requests still match.
  it('select-all: an expanded Done row is not ticked, has no checkbox to untick, and the count stays', () => {
    render(<GuardMovementClient {...withAck()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    tick('Rita Rbtd')
    fireEvent.click(screen.getByRole('button', { name: /Select all 40 movements matching/ }))
    expandDone('Acknowledged')
    expect(within(rowEl('Ada Ack')).queryByRole('checkbox')).toBeNull()
    expect((within(rowEl('Rita Rbtd')).getByRole('checkbox') as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText(/All 40 movements matching/)).toBeTruthy()
  })

  // Catches: the Done row losing its checkbox for ordinary (ids-mode) selection, which still works on Done rows.
  it('ids mode: an expanded Done row is still selectable by hand', () => {
    render(<GuardMovementClient {...withAck()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    expandDone('Acknowledged')
    tick('Ada Ack')
    expect(screen.getByText('1 selected')).toBeTruthy()
  })

  // Catches: j then c opening a cancellation for a movement folded out of sight under Done.
  it('keyboard: j / c never reach a row folded under Done, and do once it is expanded', async () => {
    render(<GuardMovementClient {...props({ sections: [sec('acknowledged', [ACK_ROW])] })} />)
    fireEvent.keyDown(document.body, { key: 'j' })
    fireEvent.keyDown(document.body, { key: 'c' })
    expect(screen.queryByRole('dialog')).toBeNull()

    expandDone('Acknowledged')
    fireEvent.keyDown(document.body, { key: 'j' })
    fireEvent.keyDown(document.body, { key: 'c' })
    expect(await screen.findByRole('dialog')).toBeTruthy()
  })

  // Catches: a row focused while visible still taking c after its section is folded.
  it('keyboard: folding the section of the focused row drops the focus', async () => {
    render(<GuardMovementClient {...props({ sections: [sec('acknowledged', [ACK_ROW])] })} />)
    expandDone('Acknowledged')
    fireEvent.keyDown(document.body, { key: 'j' })
    expandDone('Acknowledged')
    fireEvent.keyDown(document.body, { key: 'c' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  // Catches: x on an expanded Done row under "Select all matching" adding it to the exclusions, so the bar's count drops
  // for a row that was never part of the selection.
  it('select-all: x on an expanded Done row leaves the count alone', () => {
    render(<GuardMovementClient {...withAck()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    tick('Rita Rbtd')
    fireEvent.click(screen.getByRole('button', { name: /Select all 40 movements matching/ }))
    expandDone('Acknowledged')
    fireEvent.keyDown(document.body, { key: 'j' })
    fireEvent.keyDown(document.body, { key: 'j' })
    fireEvent.keyDown(document.body, { key: 'x' })
    expect(screen.getByText(/All 40 movements matching/)).toBeTruthy()
  })

  // Catches: a row focused before its section was folded, then filtered out of the list, taking c once another row is visible.
  it('keyboard: a focused row that is folded and then filtered out no longer takes c', () => {
    const view = render(<GuardMovementClient {...props({ sections: [sec('rbtd_pending', [ROWS[0]]), sec('acknowledged', [ACK_ROW])] })} />)
    expandDone('Acknowledged')
    fireEvent.keyDown(document.body, { key: 'j' }) // focus Rita Rbtd
    expandDone('Pending approval') // fold her section
    view.rerender(<GuardMovementClient {...props({ sections: [sec('rbtd_pending'), sec('acknowledged', [ACK_ROW])] })} />)
    fireEvent.keyDown(document.body, { key: 'c' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})
