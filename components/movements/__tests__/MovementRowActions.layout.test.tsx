import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))

const resubmitMovement = vi.fn()
const approveBackToDutyMovement = vi.fn()
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({
  acknowledgeMovement: vi.fn(), approveBackToDutyMovement: (...a: unknown[]) => approveBackToDutyMovement(...a), confirmBorrowedMovement: vi.fn(),
  flagMovement: vi.fn(), withdrawMovement: vi.fn(), cancelMovement: vi.fn(),
  resubmitMovement: (...a: unknown[]) => resubmitMovement(...a),
  deleteMovementReport: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/tracker/nudge-actions', () => ({ nudgeOverdueSupervisor: vi.fn() }))
vi.mock('@/components/training/TrainingEligibilityWarning', () => ({
  default: ({ guardId }: { guardId: string }) => <div data-testid="training-warning">{guardId}</div>,
}))

import MovementRowActions, { type MovementRowActionsProps } from '../MovementRowActions'
import { buildGuardMovementRowActions, type GuardMovementRow } from '@/app/dashboard/admin/deployment/guard-movement/guard-movement-config'
import type { MobileFieldsContext } from '@/components/admin/queue-page/types'

const base: MovementRowActionsProps = {
  movementId: 'm1', movementType: 'on_sick_leave', reviewStatus: 'acknowledged', tab: 'records',
  canEdit: true, isSuperAdmin: false, guardName: 'Juan Dela Cruz',
}
const user = () => userEvent.setup()
const actionsBtn = () => screen.getByRole('button', { name: /^Juan Dela Cruz — .+ actions$/ })

afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('MovementRowActions — stacked list tabs', () => {
  it('records: no standalone Edit link; the menu carries "Edit record" into the editor', async () => {
    // Catches: Records losing its only way into the full editor once the blue Edit button is gone.
    render(<MovementRowActions {...base} />)
    expect(screen.queryByRole('link', { name: 'Edit' })).toBeNull()
    await user().click(actionsBtn())
    const link = await screen.findByRole('menuitem', { name: /Edit record/ })
    expect(link).toHaveAttribute('href', '/dashboard/admin/deployment/guard-movement/m1')
  })

  it('Details is a real toggle button: announced collapsed/expanded, wired to its region, calls onToggle once', async () => {
    // Catches: Details ▾ not wired or not announced to screen readers.
    const onToggle = vi.fn()
    const { rerender } = render(<MovementRowActions {...base} details={{ open: false, onToggle, controlsId: 'gm-row-details-m1' }} />)
    const btn = screen.getByRole('button', { name: 'Details' })
    expect(btn).toHaveAttribute('aria-expanded', 'false')
    expect(btn).toHaveAttribute('aria-controls', 'gm-row-details-m1')
    await user().click(btn)
    expect(onToggle).toHaveBeenCalledTimes(1)
    rerender(<MovementRowActions {...base} details={{ open: true, onToggle, controlsId: 'gm-row-details-m1' }} />)
    expect(screen.getByRole('button', { name: 'Details' })).toHaveAttribute('aria-expanded', 'true')
  })

  it('queue stacks like the other tabs: main button, Action menu with Edit record, Details; no blue Edit link', async () => {
    // Catches: the Queue row losing its way into the editor, or keeping two competing layouts (blue Edit beside a grey Action).
    render(<MovementRowActions {...base} tab="queue" reviewStatus="pending" details={{ open: false, onToggle: vi.fn(), controlsId: 'row-panel-m1' }} />)
    expect(screen.queryByRole('link', { name: 'Edit' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Acknowledge' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Details' })).toHaveAttribute('aria-controls', 'row-panel-m1')
    await user().click(actionsBtn())
    expect(await screen.findByRole('menuitem', { name: /Edit record/ })).toHaveAttribute('href', '/dashboard/admin/deployment/guard-movement/m1')
    // the main action is not repeated in the menu
    expect(screen.queryByRole('menuitem', { name: /^Acknowledge$/ })).toBeNull()
  })

  it('Queue row: "File a different movement" / "File a guard request" show for a viewer who can file, and not for a read-only viewer', async () => {
    // Catches: the phone card losing its only way to quick-file (the chip is plain text now), or a read-only admin being offered a filing form.
    const row = {
      id: 'm1', movement_type: 'on_sick_leave', review_status: 'pending', guard_id: 'g1', guard_name: 'Juan Dela Cruz', guard_code: 'C-1',
      guard_position: 'SG', detachment_id: 'd1', detachment_name: 'Store', effective_date: '2026-10-09', expected_return: null, notes: null,
      supervisor_name: 'SUP', created_at: '2026-10-09T00:00:00Z', rbtd_is_discipline_case: false,
    } as unknown as GuardMovementRow
    const onQuickFile = vi.fn()
    const viewerCtx: MobileFieldsContext<GuardMovementRow> = { onChipClick: vi.fn(), onQuickFile }
    const rowActions = buildGuardMovementRowActions({ canEdit: true, isSuperAdmin: false, canActOnAutoFiledResignation: false })
    const u = user()
    const { unmount } = render(<>{rowActions(row, viewerCtx, 'card')}</>)
    await u.click(actionsBtn())
    await u.click(await screen.findByRole('menuitem', { name: 'File a different movement' }))
    expect(onQuickFile).toHaveBeenCalledWith(expect.objectContaining({ id: 'g1', full_name: 'Juan Dela Cruz' }), 'movement')
    unmount()
    cleanup()

    // Read-only: the page passes neither onChipClick nor onQuickFile.
    render(<>{buildGuardMovementRowActions({ canEdit: false, isSuperAdmin: false, canActOnAutoFiledResignation: false })(row, {}, 'card')}</>)
    await u.click(actionsBtn())
    await screen.findAllByRole('menuitem')
    expect(screen.queryByRole('menuitem', { name: 'File a different movement' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'File a guard request' })).toBeNull()
  })

  it('queue: a discipline-case return approves through the note dialog, never in one click', async () => {
    // Catches: the new one-tap "Approve return" skipping the written note the server demands for a discipline case (audit requirement).
    render(<MovementRowActions {...base} tab="queue" movementType="request_back_to_duty" reviewStatus="pending" isDisciplineCase />)
    await user().click(screen.getByRole('button', { name: 'Approve return' }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(approveBackToDutyMovement).not.toHaveBeenCalled()
  })

  it('card layout, read-only admin: no main write button; actions + Details only; menu is Copy details + File a guard request', async () => {
    // Catches: a read-only Deployment admin seeing a write button on the phone card.
    render(
      <MovementRowActions
        {...base} tab="out-guards" variant="card" canEdit={false}
        onQuickFile={vi.fn()} details={{ open: false, onToggle: vi.fn(), controlsId: 'gm-card-details-m1' }}
      />,
    )
    expect(screen.queryByRole('button', { name: /Mark returned|Open report|File missing record/ })).toBeNull()
    expect(screen.getByRole('button', { name: 'Details' })).toBeInTheDocument()
    await user().click(actionsBtn())
    const items = (await screen.findAllByRole('menuitem')).map((i) => i.textContent)
    expect([...items].sort()).toEqual(['Copy details', 'File a guard request'])
  })

  it('card layout shows the main button and keeps the nudge note out of the card face', () => {
    // Catches: the card face regrowing with a note line (it moves into Details).
    render(
      <MovementRowActions
        {...base} tab="out-guards" variant="card" primary={{ label: 'Mark returned', onClick: vi.fn() }} note="Not yet nudged"
        details={{ open: false, onToggle: vi.fn(), controlsId: 'c' }}
      />,
    )
    expect(screen.getByRole('button', { name: 'Mark returned' })).toBeInTheDocument()
    expect(screen.queryByText('Not yet nudged')).toBeNull()
  })

  it('a disabled main button renders disabled with its reason as the title and never fires', async () => {
    // Catches: the two-open-loans block on Borrowed "Return now" becoming clickable (or a disabled link that still navigates).
    const onClick = vi.fn()
    render(<MovementRowActions {...base} tab="borrowed" reviewStatus="borrowed" movementType="on_duty_borrowed" primary={{ label: 'Return now', onClick, disabled: true, title: '2 open loans' }} />)
    const btn = screen.getByRole('button', { name: 'Return now' })
    expect(btn).toBeDisabled()
    expect(btn).toHaveAttribute('title', '2 open loans')
    await user().click(btn)
    expect(onClick).not.toHaveBeenCalled()
  })

  it('borrowed: "Extend return date…" in the real menu calls onExtend once', async () => {
    // Catches: the `case 'extend'` dispatch (or the onExtend prop) lost: the item still renders but nothing opens, and Extend has no other entry.
    const onExtend = vi.fn()
    const u = user()
    render(<MovementRowActions {...base} tab="borrowed" reviewStatus="borrowed" movementType="on_duty_borrowed" onExtend={onExtend} />)
    await u.click(actionsBtn())
    await u.click(await screen.findByRole('menuitem', { name: 'Extend return date…' }))
    expect(onExtend).toHaveBeenCalledTimes(1)
  })

  it('a main button with an href renders a link (New Guards "Report waiting for review")', () => {
    // Catches: the New Guards main button not reaching the filed report.
    render(<MovementRowActions {...base} tab="new-guards" primary={{ label: 'Report waiting for review', href: '/dashboard/admin/deployment/guard-movement/p1' }} />)
    expect(screen.getByRole('link', { name: 'Report waiting for review' })).toHaveAttribute('href', '/dashboard/admin/deployment/guard-movement/p1')
  })
})

describe('MovementRowActions — Records "Change status…"', () => {
  it('opens the existing status widget in a dialog; Back to Pending still asks first and calls nothing when dismissed', async () => {
    // Catches: a Records undo that skips the widget's confirmation (the guard's applied status would revert unasked).
    const u = user()
    render(<MovementRowActions {...base} />)
    await u.click(actionsBtn())
    await u.click(await screen.findByRole('menuitem', { name: 'Change status…' }))
    const dlg = await screen.findByRole('dialog', { name: /Change status — Juan Dela Cruz/ })
    await u.click(within(dlg).getByRole('button', { name: 'Back to Pending' }))
    // the widget's own confirmation (nested dialog), not a one-click revert
    const confirm = await screen.findByRole('dialog', { name: /Move to/ })
    expect(confirm).toBeInTheDocument()
    await u.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(resubmitMovement).not.toHaveBeenCalled()
  })

  it('a return-to-duty row shows the training advisory in the dialog (not for other types or dead rows)', async () => {
    // Catches: approving a return to duty from Records without ever seeing the guard's training gap (the Details panel hides it there).
    const u = user()
    const open = async () => {
      await u.click(actionsBtn())
      await u.click(await screen.findByRole('menuitem', { name: 'Change status…' }))
      return screen.findByRole('dialog', { name: /Change status/ })
    }
    const rbtd = { ...base, movementType: 'request_back_to_duty', reviewStatus: 'pending' as const, guardId: 'g1' }
    const { unmount } = render(<MovementRowActions {...rbtd} />)
    expect(within(await open()).getByTestId('training-warning')).toHaveTextContent('g1')
    unmount()
    render(<MovementRowActions {...base} guardId="g1" />)
    expect(within(await open()).queryByTestId('training-warning')).toBeNull()
  })

  it('a click inside the dialog never reaches the row behind it', async () => {
    // Catches: a click in the dialog bubbling (React portals/trees) to the row and toggling Details.
    const u = user()
    const rowClick = vi.fn()
    render(<div onClick={rowClick}><MovementRowActions {...base} /></div>)
    await u.click(actionsBtn())
    rowClick.mockClear()
    await u.click(await screen.findByRole('menuitem', { name: 'Change status…' }))
    rowClick.mockClear()
    await u.click(await screen.findByRole('dialog', { name: /Change status/ }))
    expect(rowClick).not.toHaveBeenCalled()
  })
})
