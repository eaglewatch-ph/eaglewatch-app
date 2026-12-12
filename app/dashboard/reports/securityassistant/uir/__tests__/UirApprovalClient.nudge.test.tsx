// app/dashboard/reports/securityassistant/uir/__tests__/UirApprovalClient.nudge.test.tsx
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const fetchCounts = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/grammar-fetch', () => ({ fetchGrammarPendingCounts: (...a: unknown[]) => fetchCounts(...a), fetchGrammarReview: vi.fn() }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteUirs: vi.fn() }))
import { toast } from '@/__tests__/helpers/sonner-mock'
const approveUirAction = vi.hoisted(() => vi.fn())
const returnToPendingUirAction = vi.hoisted(() => vi.fn())
const setUirStatusBulk = vi.hoisted(() => vi.fn())
const getUirSectionIds = vi.hoisted(() => vi.fn())
vi.mock('../actions', () => ({
  approveUirAction, reviseUirAction: vi.fn(), rejectUirAction: vi.fn(), returnToPendingUirAction,
  setUirStatusBulk, getUirSectionIds, reassignUirs: vi.fn(),
}))
const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard/reports/securityassistant/uir',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/components/admin/queue-page/PullToRefresh', () => ({ default: ({ children }: { children: React.ReactNode }) => <>{children}</> }))
// rowNudgeText is the row builder's only non-trivial call: a spy over the real one lets a test make `build` throw.
const rowNudgeTextSpy = vi.hoisted(() => vi.fn())
vi.mock('@/components/reports/ai-grammar/uir-pending-tally', async (orig) => {
  const real = await orig<typeof import('@/components/reports/ai-grammar/uir-pending-tally')>()
  rowNudgeTextSpy.mockImplementation(real.rowNudgeText)
  return { ...real, rowNudgeText: (...a: Parameters<typeof real.rowNudgeText>) => rowNudgeTextSpy(...a) }
})
vi.mock('../UirViewSheet', () => ({ default: () => null }))
vi.mock('../UirShareLinkDialog', () => ({ UirShareLinkDialog: () => null }))
vi.mock('../UirLiveLinkChip', () => ({ UirLiveLinkChip: () => null }))
vi.mock('@/components/ui/dropdown-menu', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>
  return {
    DropdownMenu: Pass, DropdownMenuTrigger: Pass, DropdownMenuContent: Pass, DropdownMenuSeparator: () => null,
    DropdownMenuItem: ({ children, onClick, onSelect, disabled }: { children: React.ReactNode; onClick?: (e: unknown) => void; onSelect?: (e: unknown) => void; disabled?: boolean }) =>
      <button type="button" disabled={disabled} onClick={(e) => { onClick?.(e); onSelect?.(e) }}>{children}</button>,
  }
})

import UirApprovalClient from '../UirApprovalClient'
import { failedText } from '@/lib/ui/failure-text'

const uir = (id: string, status: string) => ({
  id, uir_ref: id.toUpperCase(), incident_date: '2026-10-01T02:00:00Z', created_at: '2026-10-01T03:00:00Z',
  incident_type: 'theft', risk_category: 'blue', review_status: status, store_id: 's1', store_name: 'Store 1',
  detachment_id: 'd1', detachment_name: 'Det 1', guard_id: 'g1', guard_name: 'Guard One',
  reviewed_at: null, reviewer_id: null, reviewer_name: null, reviewer_notes: null,
  approved_at: null, approved_by: null, approved_by_name: null,
  rejected_at: null, rejected_by: null, rejected_by_name: null, rejection_reason: null, revised_at: null,
})
const many = (n: number, status = 'pending') => Array.from({ length: n }, (_, i) => uir(`p${i + 1}`, status))

// `total` = the section total when only a first page is rendered (the "Select all N matching" path).
type Row = ReturnType<typeof uir>
function renderIt(hint: boolean, opts: { pending?: Row[]; forRevision?: Row[]; total?: number } = {}) {
  const pending = opts.pending ?? many(3)
  const forRevision = opts.forRevision ?? []
  const total = opts.total ?? pending.length

  return render(
    <UirApprovalClient
      pending={pending} forRevision={forRevision} rejected={[]} approved={[]}
      counts={{ pending: total, for_revision: forRevision.length, rejected: 0, approved: 0, total: total + forRevision.length }}
      pageSize={200} pages={{ pending: 1, for_revision: 1, rejected: 1, approved: 1 }}
      filters={{ from: '', to: '', storeId: '', saId: '', guard: '' }}
      sort={{ key: null, dir: 'asc' }} shortfalls={[]} shortfallError={false} shortWindow={{ from: '2026-10-01', to: '2026-10-05', isDefault: true, previousMonth: false, capped: false, todayExcluded: false, invalid: false, empty: false }} guardNamesById={{}} detachmentNamesById={{}}
      isAdmin isSuperAdmin canEdit sas={[]} stores={[]} storeToSaName={{}} detachmentToSaName={{}}
      liveShareIds={[]} sectionKey={'mcdonalds' as never} today="2026-10-06" aiReviewHint={hint}
    />,
  )
}
// Selects ALL n pending UIRs the way a reviewer does for a big batch: tick the page, then "Select all n matching".
// Rendering n real rows instead makes every click re-render n rows (16 s for 120), which times out under load.
async function selectAllMatching(n: number) {
  getUirSectionIds.mockResolvedValue({ ids: Array.from({ length: n }, (_, i) => `p${i + 1}`), capped: false, total: n })
  fireEvent.click(screen.getAllByLabelText('Select all Pending on this page')[0])
  fireEvent.click(await screen.findByRole('button', { name: `Select all ${n} matching` }))
  await screen.findByText(new RegExp(`\\b${n} selected`))
}
const tick = (ref: string) => fireEvent.click(screen.getAllByLabelText(`Select UIR ${ref}`)[0])
const rowApprove = () => screen.getAllByRole('button', { name: /✓ Approve/ })[0]
const countsFor = (map: Record<string, number>) => async (_k: string, ids: string[]) => ({ ok: true, data: Object.fromEntries(ids.filter((i) => map[i]).map((i) => [i, map[i]])) })

beforeEach(() => {
  vi.clearAllMocks()
  approveUirAction.mockResolvedValue({})
  setUirStatusBulk.mockImplementation(async (ids: string[]) => ({ updated: ids.length, skipped: 0, updatedIds: ids }))
  fetchCounts.mockImplementation(countsFor({}))
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
})
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('UIR queue — row Approve nudge', () => {
  it('hint off ⇒ approves at once, no counts call', async () => {
    renderIt(false)
    fireEvent.click(rowApprove())
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    expect(fetchCounts).not.toHaveBeenCalled()
  })
  it('undecided suggestions ⇒ asks first; Approve anyway then approves exactly once', async () => {
    fetchCounts.mockImplementation(countsFor({ p1: 2 }))
    renderIt(true)
    fetchCounts.mockClear()
    fireEvent.click(rowApprove())
    const dlg = await screen.findByRole('alertdialog')
    expect(dlg).toHaveTextContent("2 AI grammar suggestions on this UIR haven't been reviewed — continue anyway?")
    expect(approveUirAction).not.toHaveBeenCalled()
    expect(fetchCounts).toHaveBeenLastCalledWith('uir', ['p1'], expect.anything())
    fireEvent.click(screen.getByRole('button', { name: 'Approve anyway' }))
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    expect(approveUirAction.mock.calls[0][0]).toBe('p1')
  })
  it('Cancel approves nothing; Review suggestions goes to the detail page and approves nothing', async () => {
    fetchCounts.mockImplementation(countsFor({ p1: 1 }))
    renderIt(true)
    fireEvent.click(rowApprove())
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(approveUirAction).not.toHaveBeenCalled()
    fireEvent.click(rowApprove())
    fireEvent.click(await screen.findByRole('button', { name: 'Review suggestions' }))
    expect(push).toHaveBeenCalledWith('/dashboard/reports/securityassistant/uir/p1')
    expect(approveUirAction).not.toHaveBeenCalled()
  })
  it('nothing undecided ⇒ approves without a dialog', async () => {
    renderIt(true)
    fireEvent.click(rowApprove())
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
  it('the counts call REJECTS ⇒ approves anyway (a nudge never blocks)', async () => {
    renderIt(true)
    fetchCounts.mockRejectedValue(new Error('net'))
    fireEvent.click(rowApprove())
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
  })
  it('the counts call HANGS ⇒ approves after the timeout', async () => {
    renderIt(true)
    vi.useFakeTimers()
    fetchCounts.mockImplementation((_k: string, _i: string[], signal?: AbortSignal) =>
      new Promise((_r, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted')))))
    fireEvent.click(rowApprove())
    await act(async () => { await vi.advanceTimersByTimeAsync(6100) })
    expect(approveUirAction).toHaveBeenCalledTimes(1)
  })
  // The catch has no lock release of its own (it was dead: the inner `finally` frees the lock whenever no nudge was built, and
  // build() throws before one is). MUTATION: remove the inner finally's `lockAi(null)` -> the lock sticks, the row control stays
  // disabled and the follow-up click never opens the nudge -> red.
  it('a throwing build releases the lock and toasts the fixed retry text', async () => {
    fetchCounts.mockImplementation(countsFor({ p1: 2 }))
    renderIt(true)
    rowNudgeTextSpy.mockImplementationOnce(() => { throw new Error("secret internal detail: build blew up") })
    fireEvent.click(rowApprove())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(failedText('Approval check')))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(toast.error.mock.calls)).not.toMatch(/secret internal detail/)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(approveUirAction).not.toHaveBeenCalled()
    // the lock is released: the row control is enabled again and the next click is a real decision (the nudge, now that build works)
    await waitFor(() => expect(rowApprove()).not.toBeDisabled())
    fireEvent.click(rowApprove())
    const dlg = await screen.findByRole('alertdialog')
    expect(dlg).toHaveTextContent("2 AI grammar suggestions on this UIR haven't been reviewed")
    expect(toast.message).not.toHaveBeenCalledWith('Finish the current approval check first.')
  })
  it('the row menu item is DISABLED while its count is in flight (the menu cannot start a second request)', async () => {
    renderIt(true)
    fetchCounts.mockClear()
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    fireEvent.click(rowApprove())
    await waitFor(() => expect(rowApprove()).toBeDisabled())
    await act(async () => { release({ ok: true, data: {} }) })
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    expect(fetchCounts).toHaveBeenCalledTimes(1)
  })
  it('bulk Approve clicked twice in the SAME tick (before React re-renders) ⇒ ONE count pass and ONE bulk approve — only the lock ref can stop the second click', async () => {
    renderIt(true)
    fetchCounts.mockClear()
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    tick('P1'); tick('P2')
    const bulk = screen.getByRole('button', { name: 'Approve' })
    await act(async () => { bulk.click(); bulk.click() })          // both clicks run against the same render: the button is still enabled for the second
    await act(async () => { release({ ok: true, data: {} }) })
    await waitFor(() => expect(setUirStatusBulk).toHaveBeenCalledTimes(1))
    expect(fetchCounts).toHaveBeenCalledTimes(1)
  })

  // ---- 3d-1 Task 8 (D): the lock knows WHO holds it ----
  // MUTATION: owner-agnostic lock (aiBlocked toasts whenever the lock is held, whoever asks) -> the duplicate toasts -> red.
  it('the SAME row action twice in one tick: ONE count, ONE approve, and NO "Finish the current approval check" toast', async () => {
    renderIt(true)
    fetchCounts.mockClear()
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    const b = rowApprove()
    await act(async () => { b.click(); b.click() })                // both clicks run against the same render: the item is still enabled for the second
    await act(async () => { release({ ok: true, data: {} }) })
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    expect(fetchCounts).toHaveBeenCalledTimes(1)
    expect(toast.message).not.toHaveBeenCalledWith('Finish the current approval check first.')
  })
  // MUTATION: swallow EVERY blocked call silently (drop the toast for a different owner) -> no toast -> red.
  it('a DIFFERENT row action arriving while the first count is open: the toast fires and no second count starts', async () => {
    renderIt(true)
    fetchCounts.mockClear()
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    const approveP1 = screen.getAllByRole('button', { name: /✓ Approve/ })[0]
    const rejectP2 = screen.getAllByRole('button', { name: /✕ Reject/ })[1]
    await act(async () => { approveP1.click(); rejectP2.click() })
    expect(toast.message).toHaveBeenCalledWith('Finish the current approval check first.')
    expect(toast.message).toHaveBeenCalledTimes(1)
    expect(fetchCounts).toHaveBeenCalledTimes(1)
    await act(async () => { release({ ok: true, data: {} }) })
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
  it('the same action on a DIFFERENT row is a different owner (toast), and the lock is free again once the decision ran', async () => {
    renderIt(true)
    fetchCounts.mockClear()
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    const items = screen.getAllByRole('button', { name: /✓ Approve/ })
    await act(async () => { items[0].click(); items[1].click() })
    expect(toast.message).toHaveBeenCalledTimes(1)
    await act(async () => { release({ ok: true, data: {} }) })
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(rowApprove()).not.toBeDisabled())
    fetchCounts.mockImplementation(countsFor({}))
    toast.message.mockClear()
    fireEvent.click(screen.getAllByRole('button', { name: /✓ Approve/ })[1])
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(2))
    expect(toast.message).not.toHaveBeenCalled()
  })

  // ---- Codex plan review 2, finding 2: a delayed count continuation can only run the decision that started it ----
  it('revision chosen while a bulk approve is being counted: Send for Revision / Reject are DISABLED and open nothing; the approve then runs exactly once and no other decision ever runs', async () => {
    renderIt(true)
    fetchCounts.mockClear()
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    tick('P1'); tick('P2')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    for (const name of ['Send for Revision', 'Reject']) {
      const b = screen.getByRole('button', { name })
      expect(b).toBeDisabled()
      fireEvent.click(b)
    }
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.queryByText(/Notes for the guard|What needs to be revised/i)).toBeNull()
    await act(async () => { release({ ok: true, data: {} }) })
    await waitFor(() => expect(setUirStatusBulk).toHaveBeenCalledTimes(1))
    expect(setUirStatusBulk.mock.calls[0][1]).toBe('approved')
  })
  it('a count that TIMES OUT (the fallback path) still runs only the original decision — the wait is not a window for another one', async () => {
    renderIt(true)
    tick('P1')
    vi.useFakeTimers()
    fetchCounts.mockImplementation((_k: string, _i: string[], signal?: AbortSignal) =>
      new Promise((_r, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted')))))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    fireEvent.click(screen.getByRole('button', { name: 'Send for Revision' }))      // disabled: nothing
    await act(async () => { await vi.advanceTimersByTimeAsync(6100) })
    expect(setUirStatusBulk).toHaveBeenCalledTimes(1)
    expect(setUirStatusBulk.mock.calls[0][1]).toBe('approved')
  })
  it('the same rule for ROW actions: while a row approve is being counted, a second row action and every bulk action do nothing', async () => {
    renderIt(true)
    fetchCounts.mockClear()
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    tick('P3')
    fireEvent.click(screen.getAllByRole('button', { name: /✓ Approve/ })[0])
    const otherRowReject = screen.getAllByRole('button', { name: /✕ Reject/ })[1]
    expect(otherRowReject).toBeDisabled()
    fireEvent.click(otherRowReject)
    expect(screen.getByRole('button', { name: 'Approve' })).toBeDisabled()
    await act(async () => { release({ ok: true, data: {} }) })
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    expect(fetchCounts).toHaveBeenCalledTimes(1)
    expect(setUirStatusBulk).not.toHaveBeenCalled()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })
  it('the lock also covers the CONFIRMATION: with the nudge dialog open every other decision stays disabled; Cancel releases it', async () => {
    fetchCounts.mockImplementation(countsFor({ p1: 2 }))
    renderIt(true)
    tick('P1'); tick('P2')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await screen.findByRole('alertdialog')
    expect(screen.getByRole('button', { name: 'Send for Revision', hidden: true })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByRole('button', { name: 'Send for Revision' })).not.toBeDisabled()
    expect(setUirStatusBulk).not.toHaveBeenCalled()
  })
  it('a toast Undo invoked while an approval is being counted is refused by the handler itself (it is not behind a disabled button)', async () => {
    renderIt(true)                                       // counts are {} ⇒ the first approve runs at once and offers Undo
    fireEvent.click(rowApprove())
    await waitFor(() => expect(approveUirAction).toHaveBeenCalledTimes(1))
    const opts = (toast.success as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)![1] as { action: { onClick: () => void } }
    await waitFor(() => expect(rowApprove()).not.toBeDisabled())                   // the first approve's transition has settled
    let release!: (v: unknown) => void
    fetchCounts.mockClear()
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    fireEvent.click(screen.getAllByRole('button', { name: /✓ Approve/ })[1])      // another row: counting
    opts.action.onClick()                                                          // Undo of the first approve, called directly
    expect(returnToPendingUirAction).not.toHaveBeenCalled()
    await act(async () => { release({ ok: true, data: {} }) })
  })
  it('Revise and Reject from the row menu are nudged too; Continue opens their dialog (no action yet)', async () => {
    fetchCounts.mockImplementation(countsFor({ p1: 3 }))
    renderIt(true)
    fireEvent.click(screen.getAllByRole('button', { name: /↩ Send for Revision/ })[0])
    fireEvent.click(await screen.findByRole('button', { name: 'Send for revision anyway' }))
    expect(await screen.findByText(/Notes for the guard|What needs to be revised/i)).toBeTruthy()
    expect(approveUirAction).not.toHaveBeenCalled()
  })
})

describe('UIR queue — bulk approve nudge', () => {
  it('120 selected pending UIRs ⇒ exactly three counts calls of ≤ 50 ids, then "N of the 120 selected …"', async () => {
    fetchCounts.mockImplementation(countsFor({ p3: 1, p77: 2, p120: 1 }))
    renderIt(true, { pending: many(2), total: 120 })
    fetchCounts.mockClear()
    await selectAllMatching(120)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    const dlg = await screen.findByRole('alertdialog')
    expect(fetchCounts).toHaveBeenCalledTimes(3)
    for (const c of fetchCounts.mock.calls) expect(c[1].length).toBeLessThanOrEqual(50)
    expect(dlg).toHaveTextContent("3 of the 120 selected UIRs still have AI suggestions you haven't reviewed.")
    expect(setUirStatusBulk).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Approve anyway' }))
    await waitFor(() => expect(setUirStatusBulk).toHaveBeenCalledTimes(1))
    expect(setUirStatusBulk.mock.calls[0][0]).toHaveLength(120)
    expect(setUirStatusBulk.mock.calls[0][1]).toBe('approved')
  })
  it('a chunk that fails ⇒ the wording says "At least"', async () => {
    renderIt(true, { pending: many(2), total: 60 })
    fetchCounts.mockClear()
    fetchCounts.mockImplementationOnce(countsFor({ p2: 1 })).mockRejectedValueOnce(new Error('net'))
    await selectAllMatching(60)
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/At least 1 of the 60 selected UIRs/)
  })
  it('nothing undecided ⇒ approves the selection straight away', async () => {
    renderIt(true)
    tick('P1'); tick('P2')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(setUirStatusBulk).toHaveBeenCalledTimes(1))
    expect(setUirStatusBulk.mock.calls[0][0].sort()).toEqual(['p1', 'p2'])
  })
  it('the action runs on the ids captured AT CLICK TIME even if the selection changes while counting', async () => {
    renderIt(true)
    fetchCounts.mockClear()
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    tick('P1'); tick('P2')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    tick('P3')
    await act(async () => { release({ ok: true, data: { p1: 1 } }) })
    fireEvent.click(await screen.findByRole('button', { name: 'Approve anyway' }))
    await waitFor(() => expect(setUirStatusBulk).toHaveBeenCalledTimes(1))
    expect(setUirStatusBulk.mock.calls[0][0].sort()).toEqual(['p1', 'p2'])
  })
  it('a For Revision selection is never counted (only pending UIRs carry suggestions)', async () => {
    renderIt(true, { pending: [], forRevision: [uir('r1', 'for_revision'), uir('r2', 'for_revision')] })
    fetchCounts.mockClear()
    tick('R1')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(setUirStatusBulk).toHaveBeenCalledTimes(1))
    expect(fetchCounts).not.toHaveBeenCalled()
  })
  it('hint off ⇒ bulk approve is unchanged (no counts call)', async () => {
    renderIt(false)
    tick('P1')
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(setUirStatusBulk).toHaveBeenCalledTimes(1))
    expect(fetchCounts).not.toHaveBeenCalled()
  })
})

// Codex final review P1: a count that resolves AFTER the reviewer left the queue (row Edit link → detail page) must not
// run the decision — setUirStatus does not check the previous status, so it could overwrite a newer decision.
describe('UIR queue — a count that resolves after the queue unmounted', () => {
  const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
  it('row Approve: unmount while counting, then an empty reply ⇒ approveUirAction never runs', async () => {
    const view = renderIt(true)
    fetchCounts.mockClear()
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    fireEvent.click(rowApprove())
    view.unmount()
    await act(async () => { release({ ok: true, data: {} }) })
    await settle()
    expect(approveUirAction).not.toHaveBeenCalled()
  })
  it('row Approve: unmount while counting, then the TIMEOUT fallback ⇒ approveUirAction never runs', async () => {
    const view = renderIt(true)
    vi.useFakeTimers()
    fetchCounts.mockImplementation((_k: string, _i: string[], signal?: AbortSignal) =>
      new Promise((_r, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted')))))
    fireEvent.click(rowApprove())
    view.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(6100) })
    await settle()
    expect(approveUirAction).not.toHaveBeenCalled()
  })
  it('bulk Approve: unmount while counting, then an empty reply ⇒ the bulk action never runs', async () => {
    const view = renderIt(true)
    tick('P1'); tick('P2')
    fetchCounts.mockClear()
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    view.unmount()
    await act(async () => { release({ ok: true, data: {} }) })
    await settle()
    expect(setUirStatusBulk).not.toHaveBeenCalled()
  })
  it('a suggestion-bearing reply after unmount opens no nudge either (nothing mounted to show it; no state update)', async () => {
    const view = renderIt(true)
    fetchCounts.mockClear()
    let release!: (v: unknown) => void
    fetchCounts.mockImplementation(() => new Promise((r) => { release = r }))
    fireEvent.click(rowApprove())
    view.unmount()
    await act(async () => { release({ ok: true, data: { p1: 2 } }) })
    await settle()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(approveUirAction).not.toHaveBeenCalled()
  })
})
