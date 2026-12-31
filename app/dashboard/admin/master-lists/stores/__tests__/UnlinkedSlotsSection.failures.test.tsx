import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

// Failure feedback on the Unlinked-slots worklist: single Link, Clear and the bulk "Link all" must
// all report a rejected call the same way — inline, in the same neutral wording, never a bare
// unhandled rejection — and stay silent when the rejection is a navigation (redirect).
const loadWorklist = vi.fn()
const linkSlot = vi.fn()
const linkSlotsBulk = vi.fn()
const clearSlot = vi.fn()
const addBreadcrumbLazy = vi.fn()
vi.mock('../../_shared/slot-linking-actions', () => ({
  loadWorklist: (...a: unknown[]) => loadWorklist(...a),
  linkSlot: (...a: unknown[]) => linkSlot(...a),
  linkSlotsBulk: (...a: unknown[]) => linkSlotsBulk(...a),
  linkTempOut: vi.fn(),
  revalidateManpowerPaths: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../../_shared/slot-actions', () => ({ clearSlot: (...a: unknown[]) => clearSlot(...a) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

import UnlinkedSlotsSection from '../UnlinkedSlotsSection'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const evidence = {
  phoneMatch: true, phoneUnique: true, phoneSuspect: false, nameScore: 1, assignedInScope: false,
  dutyDaysInScope: 0, linkedRelieverInGroup: false, linkedSamePhone: false,
}
const strongRow = (n: number) => ({
  kind: 'slot' as const, rowId: `d${n}:1`, detachmentId: `d${n}`, slotNumber: 1, tempOutId: null,
  storeName: `Store ${n}`, clientName: 'McDonalds', typedName: `Typed ${n}`, typedPhone: null as string | null, rawGuardName: `Typed ${n}` as string | null,
  tier: 'strong' as const,
  candidates: [{ employeeId: `e${n}`, fullName: `Guard ${n}`, guardCode: null, status: 'active', linkable: true, evidence, score: 99 }],
})

async function openPanel(rows = [strongRow(1)]) {
  loadWorklist.mockResolvedValue({ ok: true, rows })
  render(<UnlinkedSlotsSection initialCount={rows.length} autoExpand={false} guardOptions={[]} />)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /typed guard name/i })) })
  await screen.findByText(rows[0].storeName)
}

beforeEach(() => { window.confirm = vi.fn(() => true) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('UnlinkedSlotsSection — failure feedback is inline and consistent', () => {
  it('a rejected single Link shows the row error and keeps the row', async () => {
    linkSlot.mockRejectedValueOnce(new Error('boom'))
    await openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    expect(await screen.findByText('Link failed — reload and try again.')).toBeInTheDocument()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'unlinked-slots:link')
    expect(screen.getByText('Store 1')).toBeInTheDocument()
  })

  // Failure caught: the link landed with only the reply lost, and the list keeps offering a slot that is already linked.
  it('a rejected single Link re-reads the list once', async () => {
    linkSlot.mockRejectedValueOnce(new Error('Failed to fetch'))
    await openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Link' })).toBeEnabled())
    expect(loadWorklist).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Link failed — reload and try again.')).toBeInTheDocument()
  })

  // Failure caught: a signed-out rejection re-reads anyway, and the read's own 401 replaces the list with a second error.
  it('a signed-out rejected Link shows the signed-out note and does not re-read', async () => {
    linkSlot.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    await openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
    expect(loadWorklist).toHaveBeenCalledTimes(1)
  })

  // Failure caught: one lost read leaves red text and no way to read again short of Hide / Review.
  it('a lost worklist read offers Retry, and Retry reads again', async () => {
    loadWorklist.mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValueOnce({ ok: true, rows: [strongRow(1)] })
    render(<UnlinkedSlotsSection initialCount={1} autoExpand={false} guardOptions={[]} />)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /typed guard name/i })) })
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Retry' })) })
    expect(await screen.findByText('Store 1')).toBeInTheDocument()
    expect(loadWorklist).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  // Failure caught: the clear landed with the reply lost and the row stays listed; or the same news shows twice.
  it('a rejected Clear shows the row error once and re-reads the list', async () => {
    clearSlot.mockRejectedValueOnce(new Error('boom'))
    await openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Clear slot' }))
    fireEvent.click(await dialogBtn('Clear slot')) // Clear asks first (F6 G)
    expect(await screen.findByText('Clear failed — reload and try again.')).toBeInTheDocument()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'unlinked-slots:clear')
    await waitFor(() => expect(loadWorklist).toHaveBeenCalledTimes(2))
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("Link passes the row's raw identity (a legacy NULL name stays null) as the compare-and-swap expectation", async () => {
    linkSlot.mockResolvedValue({ ok: true })
    await openPanel([{ ...strongRow(1), typedName: '', rawGuardName: null, typedPhone: '09' }])
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    await waitFor(() => expect(linkSlot).toHaveBeenCalledWith('d1', 1, 'e1', { name: null, phone: '09' }))
  })

  it("Link all passes each row's raw identity", async () => {
    linkSlotsBulk.mockResolvedValue({ ok: true, linked: 1, skipped: 0 })
    await openPanel()
    fireEvent.click(screen.getByRole('button', { name: /Link all 1 strong slot matches/ }))
    await waitFor(() => expect(linkSlotsBulk).toHaveBeenCalledWith([
      { detachmentId: 'd1', slotNumber: 1, employeeId: 'e1', expected: { name: 'Typed 1', phone: null } },
    ]))
  })

  it("Clear passes the row's raw identity; a 'stale' answer shows the changed-refresh row error and keeps the row", async () => {
    clearSlot.mockResolvedValueOnce('stale')
    await openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Clear slot' }))
    fireEvent.click(await dialogBtn('Clear slot'))
    expect(await screen.findByText('This slot changed since it was loaded — refresh and try again.')).toBeInTheDocument()
    expect(clearSlot).toHaveBeenCalledWith('d1', 1, {
      revalidate: false, expect: { name: 'Typed 1', phone: null, employeeId: null },
    })
    expect(screen.getByText('Store 1')).toBeInTheDocument()
  })

  it('a rejected bulk "Link all" shows the same inline error, reloads the list, and never leaves an unhandled rejection', async () => {
    linkSlotsBulk.mockRejectedValueOnce(new Error('boom'))
    await openPanel()
    expect(loadWorklist).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: /Link all 1 strong slot matches/ }))
    expect(await screen.findByText('Bulk link failed — reload and try again.')).toBeInTheDocument()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'unlinked-slots:bulk-link')
    // The rejected chunk may have committed: the list is re-read so it shows what is really left.
    expect(loadWorklist).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('button', { name: /Link all 1 strong slot matches/ })).toBeEnabled()
  })

  it('a redirect rejection is silent on all three paths (no message, no breadcrumb)', async () => {
    linkSlot.mockRejectedValueOnce(nextRedirect())
    clearSlot.mockRejectedValueOnce(nextRedirect())
    linkSlotsBulk.mockRejectedValueOnce(nextRedirect())
    await openPanel()
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    await waitFor(() => expect(linkSlot).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Link' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Clear slot' }))
    fireEvent.click(await dialogBtn('Clear slot')) // Clear asks first (F6 G)
    await waitFor(() => expect(clearSlot).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clear slot' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /Link all 1 strong slot matches/ }))
    await waitFor(() => expect(linkSlotsBulk).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: /Link all 1 strong slot matches/ })).toBeEnabled())
    expect(screen.queryByText(/failed — reload/)).toBeNull()
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    expect(loadWorklist).toHaveBeenCalledTimes(1)
  })
})
