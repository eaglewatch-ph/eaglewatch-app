import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup, act } from '@testing-library/react'

// reassignIncidents / bulkUpdateIncidentStatus / bulkReopenIncidents no longer
// revalidatePath — the dashboard's router.refresh() is the ONLY repaint, so it must
// fire exactly once on every path where the action may already have written
// (success, an { error } returned after emails went out / a chunk committed, and a
// rejection after earlier work) and never on a refused-before-write result.
const { bulkStatus, bulkResend, bulkReopen, reassign, preview, refresh, push, replace, toast } = vi.hoisted(() => ({
  bulkStatus: vi.fn(),
  bulkResend: vi.fn(),
  bulkReopen: vi.fn(),
  reassign: vi.fn(),
  preview: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), message: vi.fn(), dismiss: vi.fn() },
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push, replace }),
  usePathname: () => '/dashboard/reports/securityassistant/critical-incident',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', () => ({ toast }))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/actions', () => ({
  bulkUpdateIncidentStatus: bulkStatus,
  bulkReopenIncidents: bulkReopen,
  bulkResendIncidentEmail: bulkResend,
  reassignIncidents: reassign,
  getBulkCiRecipientPreview: preview,
}))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/assign-actions', () => ({
  assignIncident: vi.fn(),
  bulkAssignIncidents: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteIncidents: vi.fn() }))
vi.mock('@/components/reports/IncidentViewSheet', () => ({ default: () => null }))
vi.mock('@/components/reports/CiEmailPreviewDialog', () => ({ default: () => null }))
vi.mock('@/components/reports/AssignOwnerDialog', () => ({ default: () => null }))
vi.mock('@/components/admin/bulk/ReassignDialog', () => ({
  default: (p: { open: boolean; count: number; onConfirm: (r: { detachmentId?: string }) => Promise<void> }) =>
    p.open ? (
      <div role="dialog" aria-label="reassign">
        <span>{`reassign-dialog:${p.count}`}</span>
        <button type="button" onClick={() => { void p.onConfirm({ detachmentId: 'd1' }) }}>confirm-reassign</button>
      </div>
    ) : null,
}))
// Selection buttons stand in for the table's row checkboxes (the real hook + BulkBar run).
vi.mock('../IncidentTable', () => ({
  default: (p: { rows: { id: string }[]; sortStorageKey: string; isSelected?: (id: string) => boolean; onToggle?: (id: string) => void; onTogglePage?: (ids: string[], checked: boolean) => void }) => (
    <div>
      {p.rows.length > 0 && (
        <button type="button" onClick={() => p.onTogglePage?.(p.rows.map((r) => r.id), true)}>{`select-all:${p.sortStorageKey}`}</button>
      )}
      {p.rows.map((r) => <button key={r.id} type="button" aria-pressed={p.isSelected?.(r.id) ?? false} onClick={() => p.onToggle?.(r.id)}>{`select-${r.id}`}</button>)}
    </div>
  ),
}))

import IncidentDashboard from '../IncidentDashboard'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'

const NOW = Date.parse('2026-09-10T00:00:00Z')
const row = (id: string, status: string) => ({
  id, incident_ref: id.toUpperCase(), risk_category: 'green', incident_type: null,
  incident_date: '2026-09-01T02:00:00Z', created_at: '2026-09-01T02:00:00Z', status,
  review_status: 'pending', is_resolved: false, resolved_at: null, sa_id: null, detachments: null,
  security_assistants: null, assigned_to: null, owner: null, submitted_by: 'u1',
})
const RECORDS = [row('i1', 'unresolved'), row('i2', 'unresolved'), row('r1', 'resolved'), row('s1', 'email_sent')]

function renderDashboard(records = RECORDS) {
  const props = {
        allRecords: records, totalIncidentCount: records.length, isElevated: true, isAdmin: true, isSa: false,
        currentSaId: null, currentSaName: null, userId: 'u1', notificationEmails: 'a@x.com',
        assignableUsers: [], today: '2026-09-10', nowMs: NOW,
  } as unknown as React.ComponentProps<typeof IncidentDashboard>
  return render(<RefreshGate><IncidentDashboard {...props} /></RefreshGate>)
}
const ticked = (id: string) => screen.getByRole('button', { name: `select-${id}` }).getAttribute('aria-pressed') === 'true'
const select = (id: string) => fireEvent.click(screen.getByRole('button', { name: `select-${id}` }))

beforeEach(() => {
  stubPing()
  vi.clearAllMocks()
  // jsdom has no matchMedia (useTableView reads it on mount).
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never
  preview.mockResolvedValue({ ok: false, error: 'no lookup in test' })
})

describe('IncidentDashboard reassign (doReassign)', () => {
  async function openReassign() {
    renderDashboard()
    select('i1'); select('i2')
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reassign…' }))
    fireEvent.click(await screen.findByRole('button', { name: 'confirm-reassign' }))
  }

  it('fully applied: success toast, selection cleared, ONE refresh', async () => {
    reassign.mockResolvedValueOnce({ updated: 2, skipped: 0, updatedIds: ['i1', 'i2'] })
    await openReassign()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(reassign).toHaveBeenCalledWith(['i1', 'i2'], { detachmentId: 'd1' })
    expect(toast.success).toHaveBeenCalledWith('Reassigned 2')
    expect(toast.error).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByText(/\d+ selected/)).toBeNull())
  })

  it('refused before any write ({ updated: 0, error }): error toast, selection kept, NO refresh', async () => {
    reassign.mockResolvedValueOnce({ updated: 0, skipped: 2, updatedIds: [], error: 'x' })
    await openReassign()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('x'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('partly applied ({ updated: 1, error }): error toast, no success toast, ONE refresh, updated id leaves the selection', async () => {
    reassign.mockResolvedValueOnce({ updated: 1, skipped: 1, updatedIds: ['i1'], error: 'chunk 2 failed' })
    await openReassign()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('chunk 2 failed')
    expect(toast.success).not.toHaveBeenCalled()
    // i1 was written, i2 was not: only i2 stays selected (and the dialog count follows).
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
    expect(screen.getByText('reassign-dialog:1')).toBeInTheDocument()
  })

  it('every id landed but a later step errored ({ updated: 2, error }): error toast, ONE refresh, the dialog closes (nothing left to retry)', async () => {
    reassign.mockResolvedValueOnce({ updated: 2, skipped: 0, updatedIds: ['i1', 'i2'], error: 'chunk 2 failed' })
    await openReassign()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('chunk 2 failed')
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.queryByText(/reassign-dialog/)).toBeNull()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejection (a chunk may have committed): error toast, selection kept, ONE refresh', async () => {
    reassign.mockRejectedValueOnce(new Error('network'))
    await openReassign()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('Reassign failed — check your connection and try again. Some incidents may already be reassigned.')
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('rejection with the server unreachable (h34): the failure toast shows, no router.refresh, the connection toast shows, selection kept', async () => {
    stubPing({ reachable: false })
    reassign.mockRejectedValueOnce(new Error('network'))
    await openReassign()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Reassign failed — check your connection and try again. Some incidents may already be reassigned.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })
})

describe('IncidentDashboard runBulk (email_sent + resend)', () => {
  async function openEmailSent() {
    renderDashboard()
    select('r1')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Reviewed & Send Email' }))
    return screen.findByRole('button', { name: /^Send 1 email/ })
  }
  async function openResend() {
    renderDashboard()
    select('s1')
    fireEvent.click(screen.getByRole('button', { name: 'Resend email' }))
    return screen.findByRole('button', { name: /^Resend 1 email/ })
  }

  it('email_sent ok: toast, modal closes, exactly ONE refresh', async () => {
    bulkStatus.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 0, skippedNoRecipients: 0 })
    fireEvent.click(await openEmailSent())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).toHaveBeenCalledWith('Reviewed & emailed 1')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('email_sent returns { error } (the recipient defaults may already be saved): error shown in the modal, ONE refresh', async () => {
    bulkStatus.mockResolvedValueOnce({ error: 'status flip failed' })
    fireEvent.click(await openEmailSent())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('status flip failed')).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('email_sent rejects mid-loop: message shown ONCE (in the open modal, no toast), ONE refresh', async () => {
    bulkStatus.mockRejectedValueOnce(new Error('network'))
    fireEvent.click(await openEmailSent())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const msg = 'Review & email failed — check your connection and try again. Some emails may already be sent.'
    expect(await screen.findAllByText(msg)).toHaveLength(1)
    // The modal stays open and holds the message, so a toast would say it a second time.
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Send 1 email/ })).toBeEnabled())
  })

  it('resolved rejects: message shown ONCE (in the open modal, no toast), ONE refresh, no email wording', async () => {
    bulkStatus.mockRejectedValueOnce(new Error('network'))
    renderDashboard()
    select('i1')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Resolved' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Mark Resolved' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const msg = 'Mark resolved failed — check your connection and try again. Some incidents may already be updated.'
    expect(await screen.findAllByText(msg)).toHaveLength(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('resend ok: toast, ONE refresh', async () => {
    bulkResend.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 0 })
    fireEvent.click(await openResend())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).toHaveBeenCalledWith('Resent 1 email')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('resend returns { error } (notification defaults were already saved): error shown, ONE refresh', async () => {
    bulkResend.mockResolvedValueOnce({ error: 'Only reviewed incidents can be resent.' })
    fireEvent.click(await openResend())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('Only reviewed incidents can be resent.')).toBeInTheDocument()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('resend rejects: message shown ONCE (in the open modal, no toast), ONE refresh', async () => {
    bulkResend.mockRejectedValueOnce(new Error('network'))
    fireEvent.click(await openResend())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const msg = 'Resend failed — check your connection and try again. Some emails may already be sent.'
    expect(await screen.findAllByText(msg)).toHaveLength(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: /^Resend 1 email/ })).toBeEnabled())
  })
})

describe('IncidentDashboard doReopen (bulkReopenIncidents: { error } is refused before any write)', () => {
  it('ok: ONE refresh; { error }: none (single update, nothing written)', async () => {
    bulkReopen.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 0 })
    renderDashboard()
    select('s1')
    fireEvent.click(screen.getByRole('button', { name: 'Reopen → Resolved' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).toHaveBeenCalledWith('Reopened 1 → Resolved')

    bulkReopen.mockResolvedValueOnce({ error: 'nope' })
    select('s1')
    fireEvent.click(screen.getByRole('button', { name: 'Reopen → Resolved' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('nope'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejection (the single update may have landed): short error toast, selection kept, ONE refresh, no unhandled rejection', async () => {
    bulkReopen.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    renderDashboard()
    select('s1')
    fireEvent.click(screen.getByRole('button', { name: 'Reopen → Resolved' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('Reopen failed — check your connection and try again.')
    expect(toast.success).not.toHaveBeenCalled()
    // Cannot tell whether it landed, so the selection stays for the admin to retry.
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })
})

describe('IncidentDashboard bulk counts (CiBulkResult)', () => {
  it('review & email with a failed send: one error toast with every count, modal closes, ONE refresh', async () => {
    bulkStatus.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 1, failed: 1, skippedNoRecipients: 1 })
    renderDashboard()
    select('r1')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Reviewed & Send Email' }))
    fireEvent.click(await screen.findByRole('button', { name: /^Send 1 email/ }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith(
      'Reviewed & emailed 1 · 1 skipped (already changed) · 1 skipped (no recipients) · 1 not sent — left in Resolved & Pending Review',
    )
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('B1: a failed send whose rollback did not apply gets its own error line (toast) — never "left in Resolved"', async () => {
    bulkStatus.mockResolvedValueOnce({ ok: true, processed: 0, skipped: 0, failed: 0, skippedNoRecipients: 0, rollbackFailed: 1 })
    renderDashboard()
    select('r1')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Reviewed & Send Email' }))
    fireEvent.click(await screen.findByRole('button', { name: /^Send 1 email/ }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.error).toHaveBeenCalledWith('1 not sent and could not be moved back — check Reviewed & Emailed')
  })

  it('C15: the bulk dialog\'s recipient checklist says the bounce check could not run when the lookup flagged it', async () => {
    const groups = { sa_ops: ['ops@x.co'], client_recipients: [], client_cc: [], client_bcc: [], detachment_email: [] }
    preview.mockResolvedValue({
      ok: true,
      data: { totalChecked: 1, variants: [{ count: 1, detachments: [], siteCount: 0, clientIds: [], groups }], invalid: [], bounced: [], bounceCheckFailed: true },
    })
    renderDashboard()
    select('r1')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Reviewed & Send Email' }))
    const dialog = await screen.findByRole('dialog', { name: 'Review & email 1 incident?' })
    expect(await within(dialog).findByText("Couldn't check for bounced addresses — you can still send.")).toBeInTheDocument()
  })

  it('C15: no note when the lookup succeeded', async () => {
    const groups = { sa_ops: ['ops@x.co'], client_recipients: [], client_cc: [], client_bcc: [], detachment_email: [] }
    preview.mockResolvedValue({
      ok: true,
      data: { totalChecked: 1, variants: [{ count: 1, detachments: [], siteCount: 0, clientIds: [], groups }], invalid: [], bounced: [] },
    })
    renderDashboard()
    select('r1')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Reviewed & Send Email' }))
    const dialog = await screen.findByRole('dialog', { name: 'Review & email 1 incident?' })
    await waitFor(() => expect(within(dialog).getByText(/These emails|This email will go to/)).toBeInTheDocument())
    expect(within(dialog).queryByText("Couldn't check for bounced addresses — you can still send.")).toBeNull()
  })

  it('reopen where someone else moved the rows first: warning toast, ONE refresh', async () => {
    bulkReopen.mockResolvedValueOnce({ ok: true, processed: 0, skipped: 1, failed: 0 })
    renderDashboard()
    select('s1')
    fireEvent.click(screen.getByRole('button', { name: 'Reopen → Resolved' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.warning).toHaveBeenCalledWith('1 skipped (already changed)')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('selecting more than the email cap: the dialog says so, Send is off, no recipient lookup, no action call', async () => {
    const many = Array.from({ length: 51 }, (_, i) => row(`r${i}`, 'resolved'))
    renderDashboard(many)
    fireEvent.click(screen.getByRole('button', { name: 'select-all:eaglewatch.incidents.sort.review.v1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Mark Reviewed & Send Email' }))
    const dialog = await screen.findByRole('dialog', { name: 'Review & email 51 incidents?' })
    expect(within(dialog).getByRole('alert')).toHaveTextContent('You selected 51 incidents. Email at most 50 in one batch — narrow the selection.')
    expect(within(dialog).getByRole('button', { name: 'Send 51 emails' })).toBeDisabled()
    expect(preview).not.toHaveBeenCalled()
    expect(bulkStatus).not.toHaveBeenCalled()
  })

  it('Escape closes the idle dialog without running anything', async () => {
    renderDashboard()
    select('i1')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Resolved' }))
    await screen.findByRole('dialog', { name: 'Mark 1 incident resolved?' })
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(bulkStatus).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

// The bulk status list keeps showing the OLD statuses until the refreshed rows land, so a re-selected row + a second bulk action would act on stale
// data: the bulk lock (bulkPending) must hold until they land, on the settled path and on the recovery refresh after a rejection (the writes may
// have landed). A refresh run outside startBulk releases it as soon as the probe returns.
describe('IncidentDashboard runBulk — the bulk lock outlives the action until the refreshed rows land', () => {
  it('a settled Mark Resolved keeps the bulk button disabled until the rows land', async () => {
    bulkStatus.mockResolvedValueOnce({ updated: 1, skipped: 0, failed: 0 })
    renderDashboard()
    select('i1')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Resolved' }))
    const gate = holdNextRefresh(refresh)
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Mark Resolved' }))
    await gate.started()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    select('i1') // the old rows are still listed: select one again
    expect(screen.getByRole('button', { name: 'Mark Resolved' })).toBeDisabled()
    await gate.release()
    select('i2') // a selection made while the transition was held only settles with the next interaction
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark Resolved' })).toBeEnabled())
  })

  it('a rejected Mark Resolved keeps the open dialog locked until the recovery refresh lands', async () => {
    bulkStatus.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    renderDashboard()
    select('i1')
    fireEvent.click(screen.getByRole('button', { name: 'Mark Resolved' }))
    const dlg = await screen.findByRole('dialog')
    const gate = holdNextRefresh(refresh)
    fireEvent.click(within(dlg).getByRole('button', { name: 'Mark Resolved' }))
    await gate.started()
    expect(within(dlg).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(within(dlg).getByRole('button', { name: 'Cancel' })).toBeEnabled())
  })
})

// After a run only the rows that really FAILED stay ticked (failedIds); skipped rows are cleared. The refresh moves the
// processed rows out of their section, which would reset the selection, so the failed ids are "kept" across that one reset.
describe('IncidentDashboard bulk: only failed rows stay ticked (A1)', () => {
  const ACTIVE3 = [row('i1', 'unresolved'), row('i2', 'unresolved'), row('i3', 'unresolved'), row('r1', 'resolved'), row('s1', 'email_sent')]
  const markResolved = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Mark Resolved' }))
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Mark Resolved' }))
  }
  // The server refresh landing: the same dashboard, new rows.
  const refreshed = (view: ReturnType<typeof renderDashboard>, records: typeof ACTIVE3) => view.rerender(
    <RefreshGate>
      <IncidentDashboard
        {...({
          allRecords: records, totalIncidentCount: records.length, isElevated: true, isAdmin: true, isSa: false,
          currentSaId: null, currentSaName: null, userId: 'u1', notificationEmails: 'a@x.com',
          assignableUsers: [], today: '2026-09-10', nowMs: NOW,
        } as unknown as React.ComponentProps<typeof IncidentDashboard>)}
      />
    </RefreshGate>,
  )
  const reviewAndSend = async (n: number) => {
    fireEvent.click(screen.getByRole('button', { name: 'Mark Reviewed & Send Email' }))
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^Send ${n} email`) }))
  }

  it('resolved: the FAILED row stays ticked, the skipped one is cleared, and a second run sends exactly the failed id', async () => {
    // Catches: a run that clears everything (the admin must re-find the failed row) or keeps skipped rows ticked.
    bulkStatus.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 1, failed: 1, failedIds: ['i3'] })
    const view = renderDashboard(ACTIVE3)
    select('i1'); select('i2'); select('i3')
    await markResolved()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
    // i1 processed, i2 changed by someone else: both leave Active; i3 is still unresolved.
    refreshed(view, [row('i1', 'resolved'), row('i2', 'resolved'), row('i3', 'unresolved'), row('r1', 'resolved'), row('s1', 'email_sent')])
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    bulkStatus.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 0, failedIds: [] })
    await markResolved()
    await waitFor(() => expect(bulkStatus).toHaveBeenCalledTimes(2))
    expect(bulkStatus.mock.calls[1][0]).toEqual(['i3'])
  })

  it('review & email: a failed send whose rollback also failed lands in Reviewed & Email Sent and stays ticked THERE', async () => {
    // Catches: the row moving sections on refresh and losing its tick, so the admin never sees it needs a resend.
    bulkStatus.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 0, rollbackFailed: 1, failedIds: ['r1'] })
    const view = renderDashboard([row('r1', 'resolved'), row('r2', 'resolved')])
    select('r1'); select('r2')
    await reviewAndSend(2)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
    refreshed(view, [row('r1', 'email_sent'), row('r2', 'email_sent')])
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    bulkResend.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 0, failedIds: [] })
    fireEvent.click(screen.getByRole('button', { name: 'Resend email' }))
    fireEvent.click(await screen.findByRole('button', { name: /^Resend 1 email/ }))
    await waitFor(() => expect(bulkResend).toHaveBeenCalledTimes(1))
    expect(bulkResend.mock.calls[0][0]).toEqual(['r1'])
  })

  it('a filter change BEFORE the refresh lands: the failed row, hidden by the filter, is dropped and not re-ticked when the refresh arrives', async () => {
    // Catches: a pending keep re-ticking a failed row the new filter hides (#2917: a still-visible tick now survives a filter change, a hidden one never does).
    bulkStatus.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 1, failedIds: ['i3'] })
    const view = renderDashboard(ACTIVE3)
    select('i1'); select('i3')
    await markResolved()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
    fireEvent.change(screen.getByRole('textbox', { name: 'Search incidents' }), { target: { value: 'i2' } })
    await waitFor(() => expect(screen.queryByText(/\d+ selected/)).toBeNull())
    refreshed(view, [row('i1', 'resolved'), row('i3', 'unresolved'), row('r1', 'resolved'), row('s1', 'email_sent')])
    expect(screen.queryByText(/\d+ selected/)).toBeNull()
  })

  it('Clear in one section BEFORE the refresh lands cancels the keep armed on the other sections: a rollback-failed row is not re-ticked where it lands', async () => {
    // Catches: Clear only dropping its own section's keep, so the row that moves into Reviewed & Email Sent comes back ticked.
    bulkStatus.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 0, rollbackFailed: 1, failedIds: ['r1'] })
    const view = renderDashboard([row('r1', 'resolved'), row('r2', 'resolved')])
    select('r1'); select('r2')
    await reviewAndSend(2)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(screen.queryByText(/\d+ selected/)).toBeNull())
    refreshed(view, [row('r1', 'email_sent'), row('r2', 'email_sent')])
    expect(screen.queryByText(/\d+ selected/)).toBeNull()
  })

  it('toggling a row in another section before the refresh lands also cancels the keep', async () => {
    // Catches: a toggle in a different section leaving the failed row's keep armed.
    bulkStatus.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 0, rollbackFailed: 1, failedIds: ['r1'] })
    const view = renderDashboard([row('r1', 'resolved'), row('r2', 'resolved'), row('i1', 'unresolved')])
    select('r1'); select('r2')
    await reviewAndSend(2)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
    select('i1'); select('i1') // tick and untick an Active row
    refreshed(view, [row('r1', 'email_sent'), row('r2', 'email_sent'), row('i1', 'unresolved')])
    // r1 is NOT re-ticked in Reviewed & Email Sent; only the Resolved section's own tick (r1) is gone with its row set.
    expect(screen.queryByRole('button', { name: 'Resend email' })).toBeNull()
  })

  it('a refresh that leaves the row set unchanged expires the keep: a later filter change clears the ticks', async () => {
    // Catches: a stale keep outliving its refresh and swallowing a LATER, unrelated reset.
    bulkStatus.mockResolvedValueOnce({ ok: true, processed: 0, skipped: 0, failed: 1, failedIds: ['i1'] })
    const view = renderDashboard(ACTIVE3)
    select('i1')
    await markResolved()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
    refreshed(view, ACTIVE3.map((r) => ({ ...r })))
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search incidents' }), { target: { value: 'i2' } })
    await waitFor(() => expect(screen.queryByText(/\d+ selected/)).toBeNull())
  })

  it('resend: failed ids stay ticked, the rest are cleared', async () => {
    // Catches: resend keeping the whole selection (or none) instead of the failed rows.
    bulkResend.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 1, failedIds: ['s2'] })
    renderDashboard([row('s1', 'email_sent'), row('s2', 'email_sent')])
    select('s1'); select('s2')
    fireEvent.click(screen.getByRole('button', { name: 'Resend email' }))
    fireEvent.click(await screen.findByRole('button', { name: /^Resend 2 emails/ }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
  })

  it('resend where every row is still sending: warning toast with the in-flight wording, selection cleared', async () => {
    // Catches: skipped (still sending) rows staying ticked, or being worded as failures.
    bulkResend.mockResolvedValueOnce({ ok: true, processed: 0, skipped: 0, failed: 0, skippedNoRecipients: 0, skippedInFlight: 2, failedIds: [] })
    renderDashboard([row('s1', 'email_sent'), row('s2', 'email_sent')])
    select('s1'); select('s2')
    fireEvent.click(screen.getByRole('button', { name: 'Resend email' }))
    fireEvent.click(await screen.findByRole('button', { name: /^Resend 2 emails/ }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.warning).toHaveBeenCalledWith('2 skipped (an email is still being sent)')
    await waitFor(() => expect(screen.queryByText(/\d+ selected/)).toBeNull())
  })

  it('reopen: failed ids stay ticked, the rest are cleared', async () => {
    // Catches: reopen still clearing every row, so a failed reopen has to be re-selected by hand.
    bulkReopen.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 1, failedIds: ['s2'] })
    renderDashboard([row('s1', 'email_sent'), row('s2', 'email_sent')])
    select('s1'); select('s2')
    fireEvent.click(screen.getByRole('button', { name: 'Reopen → Resolved' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
  })

  it('resend with one failed and one skipped-because-changed row: the failed row stays ticked when the refresh moves the skipped one out', async () => {
    // Catches: resend arming no keep, so the changed row leaving Reviewed & Email Sent resets the section and drops the failed row's tick.
    bulkResend.mockResolvedValueOnce({ ok: true, processed: 0, skipped: 1, failed: 1, failedIds: ['s1'] })
    const view = renderDashboard([row('s1', 'email_sent'), row('s2', 'email_sent')])
    select('s1'); select('s2')
    fireEvent.click(screen.getByRole('button', { name: 'Resend email' }))
    fireEvent.click(await screen.findByRole('button', { name: /^Resend 2 emails/ }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
    // s2 was reopened by another admin: it leaves Reviewed & Email Sent, s1 stays.
    refreshed(view, [row('s1', 'email_sent'), row('s2', 'resolved')])
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })

  it('reopen: a filter change while the server call is in flight is not undone by a late failure (no hidden row stays selected)', async () => {
    // Catches: the late failedIds re-ticking a row the new filter hides, so the bar shows "1 selected" for an invisible incident.
    let finish!: (v: unknown) => void
    bulkReopen.mockReturnValueOnce(new Promise((r) => { finish = r }))
    renderDashboard([row('s1', 'email_sent'), row('s2', 'email_sent')])
    select('s1'); select('s2')
    fireEvent.click(screen.getByRole('button', { name: 'Reopen → Resolved' }))
    await waitFor(() => expect(bulkReopen).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search incidents' }), { target: { value: 's1' } })
    // s2 is hidden and dropped; s1 is still visible, so its tick survives the filter change (#2917).
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
    await act(async () => { finish({ ok: true, processed: 1, skipped: 0, failed: 1, failedIds: ['s2'] }) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    expect(ticked('s1')).toBe(true)
  })

  it('reopen: a row the user ticked during the in-flight call stays ticked when the late result arrives', async () => {
    // Catches: the late result clearing the selection (or re-ticking) after the user already moved on and ticked another row.
    let finish!: (v: unknown) => void
    bulkReopen.mockReturnValueOnce(new Promise((r) => { finish = r }))
    renderDashboard([row('s1', 'email_sent'), row('s2', 'email_sent')])
    select('s1')
    fireEvent.click(screen.getByRole('button', { name: 'Reopen → Resolved' }))
    await waitFor(() => expect(bulkReopen).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search incidents' }), { target: { value: 's2' } })
    await waitFor(() => expect(screen.queryByText(/\d+ selected/)).toBeNull())
    select('s2')
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    await act(async () => { finish({ ok: true, processed: 0, skipped: 0, failed: 1, failedIds: ['s1'] }) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })

  // #2917: the ticks a user makes around a bulk reopen must survive the refresh that moves the reopened rows. Per-row tick state
  // is read from the table mock's aria-pressed (the hook's real isSelected).
  const SENT3 = [row('s1', 'email_sent'), row('s2', 'email_sent'), row('s3', 'email_sent')]

  it('reopen (#2917 a): unticking the run row and ticking another during the await keeps the new tick when the refresh moves the run row out', async () => {
    // Catches: the refresh's membership reset wiping a tick the user made while the reopen was in flight.
    let finish!: (v: unknown) => void
    bulkReopen.mockReturnValueOnce(new Promise((r) => { finish = r }))
    const view = renderDashboard(SENT3)
    select('s1')
    fireEvent.click(screen.getByRole('button', { name: 'Reopen → Resolved' }))
    await waitFor(() => expect(bulkReopen).toHaveBeenCalledTimes(1))
    select('s1'); select('s2') // untick the run row, tick another
    await act(async () => { finish({ ok: true, processed: 1, skipped: 0, failed: 0, failedIds: [] }) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    refreshed(view, [row('s1', 'resolved'), row('s2', 'email_sent'), row('s3', 'email_sent')])
    expect(ticked('s2')).toBe(true)
    expect(ticked('s1')).toBe(false)
    expect(ticked('s3')).toBe(false)
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })

  it('reopen (#2917 b): a rejected call still refreshes, and that refresh keeps the ticks of rows still in the section', async () => {
    // Catches: the catch-path refresh (nothing armed) wiping the whole selection, so the admin cannot retry.
    bulkReopen.mockRejectedValueOnce(new Error('network'))
    const view = renderDashboard(SENT3)
    select('s1'); select('s2')
    fireEvent.click(screen.getByRole('button', { name: 'Reopen → Resolved' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    // The write may have landed: s1 moved out; s2 is still here.
    refreshed(view, [row('s1', 'resolved'), row('s2', 'email_sent'), row('s3', 'email_sent')])
    expect(ticked('s2')).toBe(true)
    expect(ticked('s1')).toBe(false)
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })

  it('reopen (#2917 c): a tick made after the response but before the refreshed rows land survives, with the failed row', async () => {
    // Catches: that first edit cancelling the failed-ids keep, and the refresh reset then wiping the failed row AND the new tick.
    bulkReopen.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 0, failed: 1, failedIds: ['s1'] })
    const view = renderDashboard(SENT3)
    select('s1'); select('s2')
    fireEvent.click(screen.getByRole('button', { name: 'Reopen → Resolved' }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByText('1 selected')).toBeInTheDocument())
    select('s3') // rows not landed yet
    refreshed(view, [row('s1', 'email_sent'), row('s2', 'resolved'), row('s3', 'email_sent')])
    expect(ticked('s1')).toBe(true)
    expect(ticked('s3')).toBe(true)
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('no failures: the selection is emptied', async () => {
    bulkStatus.mockResolvedValueOnce({ ok: true, processed: 1, skipped: 1, failed: 0, failedIds: [] })
    renderDashboard(ACTIVE3)
    select('i1'); select('i2')
    await markResolved()
    await waitFor(() => expect(screen.queryByText(/\d+ selected/)).toBeNull())
  })
})

afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })
