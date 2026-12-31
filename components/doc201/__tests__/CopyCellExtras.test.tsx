import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

// Badges inside a supervisor-portal grid cell: which audience may mark an original collected, and who may undo a collected mark.
const m = vi.hoisted(() => ({ refresh: vi.fn(), toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }, undo: vi.fn(), mark: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))
vi.mock('sonner', () => ({ toast: m.toast }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/doc201/copy-actions', () => ({ recordHardCopy: vi.fn() }))
vi.mock('@/lib/doc201/promise-actions', () => ({ undoPromiseRow: m.undo, resolvePromiseMismatch: vi.fn(), carryToResubmission: vi.fn() }))

import CopyCellExtras from '../CopyCellExtras'
import GuardDocGrid from '../GuardDocGrid'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'

const row = (over: Partial<CopyStatusRow> = {}): CopyStatusRow => ({
  employee_id: 'g1', guard_name: 'Juan Cruz', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det', document_type_id: 't1',
  doc_key: 'nbi_clearance', doc_label: 'NBI', record_id: 'r1', issue_date: null, expiry_date: '2027-03-01', generation: 'gen1', is_expired: false,
  soft_state: 'current', hard_receipt_id: null, hard_received_on: null, hard_received_by: null, hard_received_by_name: null, hard_note: null,
  hard_stale: false, lane: 'current', submission_id: null, lane_state: 'active', possession: 'with_guard', deadline: 'none', due_date: null,
  overdue_days: null, promise_id: null, promise_kind: null, promised_by: null, promise_made_at: null, promise_ledger_id: null, promise_source: null,
  promiser_role: null, promiser_name: null, promise_recorded_by: null, promise_recorded_by_name: null, collected_by_name: null, collected_on: null,
  promise_version_check: null, ...over,
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => { vi.resetAllMocks(); stubPing(); m.undo.mockResolvedValue({ ok: true, data: { ledgerId: 1, promiseId: null } }) })

describe('CopyCellExtras (supervisor audience)', () => {
  it('shows both badges and Mark original collected while the original is with the guard', () => {
    const onMark = vi.fn()
    render(<CopyCellExtras guardId="g1" docKey="nbi_clearance" copy={{ byCell: { 'g1:nbi_clearance': [row({ lane: 'pending', submission_id: 's1', soft_state: 'pending' }), row()] }, today: '2026-11-09', onMarkCollected: onMark }} />)
    expect(screen.getByTestId('hard-badge-pending').textContent).toBe('Hard missing · awaiting approval')
    expect(screen.getByTestId('hard-badge-current').textContent).toBe('Hard missing')
    fireEvent.click(screen.getByRole('button', { name: 'Mark original collected' }))
    expect(onMark).toHaveBeenCalledWith('g1', 'nbi_clearance')
  })
  it('badges only (no mark button) for an audience that may not mark, or once HR holds the paper', () => {
    const { unmount } = render(<CopyCellExtras guardId="g1" docKey="nbi_clearance" copy={{ byCell: { 'g1:nbi_clearance': [row()] }, today: '2026-11-09' }} />)
    expect(screen.queryByRole('button', { name: 'Mark original collected' })).toBeNull()
    unmount()
    render(<CopyCellExtras guardId="g1" docKey="nbi_clearance" copy={{ byCell: { 'g1:nbi_clearance': [row({ possession: 'with_hr', hard_receipt_id: 7, hard_received_on: '2026-11-06' })] }, today: '2026-11-09', onMarkCollected: vi.fn() }} />)
    expect(screen.queryByRole('button', { name: 'Mark original collected' })).toBeNull()
    expect(screen.getByTestId('hard-badge-current').textContent).toBe('Hard ✓ Nov 6')
  })
  const mine = row({ possession: 'with_supervisor', collected_by_name: 'Cruz', collected_on: '2026-11-06', promise_kind: 'collected', promise_ledger_id: 40, promise_recorded_by: 'me' })
  it('Undo collected appears only for the supervisor who recorded the mark, behind a confirm', async () => {
    render(<CopyCellExtras guardId="g1" docKey="nbi_clearance" copy={{ byCell: { 'g1:nbi_clearance': [mine] }, today: '2026-11-09', viewerUserId: 'me', onMarkCollected: vi.fn() }} />)
    expect(screen.getByTestId('hard-badge-current').textContent).toBe('With Cruz since Nov 6')
    fireEvent.click(screen.getByRole('button', { name: 'Undo collected' }))
    expect(m.undo).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Undo'))
    await waitFor(() => expect(m.undo).toHaveBeenCalledWith(40))
  })
  it("another supervisor never sees an Undo for someone else's mark", () => {
    render(<CopyCellExtras guardId="g1" docKey="nbi_clearance" copy={{ byCell: { 'g1:nbi_clearance': [mine] }, today: '2026-11-09', viewerUserId: 'someone-else', onMarkCollected: vi.fn() }} />)
    expect(screen.queryByRole('button', { name: 'Undo collected' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Mark original collected' })).toBeNull()
  })
  it('renders nothing for a cell with no projection rows', () => {
    const { container } = render(<CopyCellExtras guardId="g1" docKey="ape" copy={{ byCell: {}, today: '2026-11-09' }} />)
    expect(container.textContent).toBe('')
  })
})

describe('GuardDocGrid with copy props', () => {
  const guardRow: any = {
    guard: { id: 'g1', fullName: 'Juan Cruz', guardCode: 'G1', position: null, detachmentId: 'd1', detachmentName: 'Det' },
    cells: { nbi_clearance: { expiry: '2026-12-01', state: 'expiring', daysUntil: 22, pending: false } },
    expiredCount: 0, expiringCount: 1, missingCount: 0, missingKeys: [],
  }
  // Two layouts are always in the DOM (desktop table + phone cards), so every control of a guard shows up twice; [0] is the desktop one.
  const grid = (byCell: Record<string, CopyStatusRow[]>, over: Record<string, unknown> = {}) => (
    <GuardDocGrid rows={[guardRow]} emphasis="expiring" isAdmin={false} docKeys={['nbi_clearance']}
      copy={{ byCell, today: '2026-11-09', viewerUserId: 'me', ...over }} />
  )
  const toggles = () => screen.queryAllByRole('button', { name: /^Copies/ })

  // Failure: the badges stay crowding every cell, or the panel never opens and the supervisor loses them altogether.
  it('keeps the badges out of the cells until Copies opens them; without the prop the grid is unchanged', () => {
    const { rerender } = render(<GuardDocGrid rows={[guardRow]} emphasis="expiring" isAdmin={false} docKeys={['nbi_clearance']} />)
    expect(screen.queryByTestId('soft-badge')).toBeNull()
    expect(toggles()).toHaveLength(0)
    rerender(grid({ 'g1:nbi_clearance': [row()] }, { onMarkCollected: vi.fn() }))
    expect(screen.queryByTestId('soft-badge')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Mark original collected' })).toBeNull()
    expect(toggles()[0].getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggles()[0])
    expect(toggles()[0].getAttribute('aria-expanded')).toBe('true')
    expect(document.getElementById(toggles()[0].getAttribute('aria-controls')!)).not.toBeNull()
    expect(screen.getAllByTestId('soft-badge').length).toBeGreaterThan(0)
    fireEvent.click(toggles()[0])
    expect(screen.queryByTestId('soft-badge')).toBeNull()
  })

  // Failure: an original still to collect (or overdue) stops being visible once its badge left the cell, above all for a document whose
  // column the document selection hides; or a cancelled renewal is counted as something to collect.
  it('counts the documents to collect and overdue on the toggle, hidden columns included', () => {
    render(grid({
      'g1:nbi_clearance': [row({ lane: 'pending', submission_id: 's1', soft_state: 'pending' }), row()],
      'g1:drug_test': [row({ doc_key: 'drug_test', deadline: 'overdue', overdue_days: 3 })],
      'g1:police_clearance': [row({ doc_key: 'police_clearance', lane: 'pending', submission_id: 's2', lane_state: 'cancelled' })],
    }))
    expect(toggles()[0].textContent).toBe('Copies2 to collect1 overdue')
    fireEvent.click(toggles()[0])
    const panel = document.getElementById('doc201-copies-g1')!
    expect(Array.from(panel.querySelectorAll('li > span'), (el) => el.textContent)).toEqual(['Drug Test', 'NBI', 'Police'])
  })

  // Failure: moving the controls into the panel drops the guard / document they act on.
  it('marks an original collected and undoes a collected mark from the panel', async () => {
    const onMark = vi.fn()
    render(grid({
      'g1:nbi_clearance': [row()],
      'g1:drug_test': [row({ doc_key: 'drug_test', possession: 'with_supervisor', collected_by_name: 'Cruz', collected_on: '2026-11-06', promise_kind: 'collected', promise_ledger_id: 40, promise_recorded_by: 'me' })],
    }, { onMarkCollected: onMark }))
    fireEvent.click(toggles()[0])
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark original collected' })[0])
    expect(onMark).toHaveBeenCalledWith('g1', 'nbi_clearance')
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo collected' })[0])
    fireEvent.click(await dialogBtn('Undo'))
    await waitFor(() => expect(m.undo).toHaveBeenCalledWith(40))
  })

  // Failure: a toggle that opens an empty panel on every guard without copy rows.
  it('gives a guard with no copy rows no Copies button', () => {
    render(grid({ 'someone-else:nbi_clearance': [row()] }))
    expect(toggles()).toHaveLength(0)
  })

  // The supervisor row of a guard with a pending renewal showed two bare "Hard missing" chips: which is the renewal?
  it('labels the two hard badges Renewal: / Current: when both lanes show, and adds no label for a single lane', () => {
    const both = [row({ lane: 'pending', submission_id: 's1', soft_state: 'pending' }), row()]
    const { unmount } = render(<CopyCellExtras guardId="g1" docKey="nbi_clearance" copy={{ byCell: { 'g1:nbi_clearance': both }, today: '2026-11-09' }} />)
    const pending = screen.getByTestId('hard-badge-pending')
    const current = screen.getByTestId('hard-badge-current')
    expect(screen.getByTestId('lane-label-pending').textContent).toBe('Renewal:')
    expect(screen.getByTestId('lane-label-current').textContent).toBe('Current:')
    expect(pending.previousElementSibling).toBe(screen.getByTestId('lane-label-pending'))
    expect(current.previousElementSibling).toBe(screen.getByTestId('lane-label-current'))
    unmount()
    render(<CopyCellExtras guardId="g1" docKey="nbi_clearance" copy={{ byCell: { 'g1:nbi_clearance': [row()] }, today: '2026-11-09' }} />)
    expect(screen.queryByTestId('lane-label-current')).toBeNull()
  })
  // Desktop 1280: nowrap pills made every grid / records cell as wide as its longest badge, so the tables scrolled sideways.
  it('lets a badge wrap inside its cell instead of forcing the column wide', () => {
    render(<CopyCellExtras guardId="g1" docKey="nbi_clearance" copy={{ byCell: { 'g1:nbi_clearance': [row({ lane: 'pending', submission_id: 's1', soft_state: 'pending' })] }, today: '2026-11-09' }} />)
    const cls = screen.getByTestId('hard-badge-pending').className.split(/\s+/)
    expect(cls).toEqual(expect.arrayContaining(['whitespace-normal', 'max-w-full']))
    expect(cls).not.toContain('whitespace-nowrap')
  })
})
