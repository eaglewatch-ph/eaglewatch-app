// @vitest-environment jsdom
// AddressesClient: the shared edit dialog's onSaved is the ONE repaint (updateGuardMailingAddress revalidates nothing): it closes the dialog and
// refreshes once through the reachability probe; with the server unreachable nothing is refreshed (the dialog is already closed, the toast says so).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { expectNotRefreshed, expectRefreshed, resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/components/CopyLinkButton', () => ({ default: () => null, copyAppLink: vi.fn() }))
// Each opened dialog's own callbacks, kept so a test can fire a LATE answer from a dialog that is already closed (the real one calls
// onOpenChange(false) then onSaved() after its awaited save).
const dialogs = vi.hoisted(() => ({ byGuard: {} as Record<string, { onSaved: () => void; onOpenChange: (v: boolean) => void }> }))
vi.mock('@/components/awol/AddressEditDialog', () => ({
  default: ({ onSaved, onOpenChange, guardName }: { onSaved: () => void; onOpenChange: (v: boolean) => void; guardName: string }) => {
    dialogs.byGuard[guardName] = { onSaved, onOpenChange }
    return <div role="dialog" aria-label={`edit ${guardName}`}><button onClick={onSaved}>stub: saved</button></div>
  },
}))

import AddressesClient, { type AddressReportRow } from '../AddressesClient'

const row: AddressReportRow = {
  caseId: 'c1', employeeId: 'e1', name: 'Juan Dela Cruz', guardCode: 'G-1', detachment: 'Site A', caseState: 'active', sequence: 1,
  street: '1 Main', barangay: 'B', city: 'C', postal: '1000', bounced: false, bounceInfo: null,
}

const rowB: AddressReportRow = { ...row, caseId: 'c2', employeeId: 'e2', name: 'Maria Santos', guardCode: 'G-2' }

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

async function openAndSave() {
  render(<AddressesClient rows={[row]} canEdit />)
  fireEvent.click(screen.getAllByRole('button', { name: 'Edit address for Juan Dela Cruz' })[0])
  fireEvent.click(await screen.findByRole('button', { name: 'stub: saved' }))
}

describe('AddressesClient onSaved', () => {
  it('closes the dialog and refreshes once through the probe', async () => {
    await openAndSave()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await expectRefreshed(refresh, 1)
    expect(ping.pings()).toBeGreaterThan(0)
  })

  it('with the server unreachable: the dialog closes, no router.refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    await openAndSave()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await expectNotRefreshed(refresh)
  })
})

describe('AddressesClient edit dialog close is scoped to the dialog that opened', () => {
  it("a late save from guard A's closed dialog does not close guard B's open dialog", async () => {
    // AddressEditDialog's Cancel stays enabled while saving, so A can be cancelled, B opened, and A's save then answer: an unscoped close
    // (clear whatever is open) discards B's dialog and what the officer has typed in it.
    render(<AddressesClient rows={[row, rowB]} canEdit />)
    // The phone card and the table each carry the button: take one copy per guard.
    const editA = screen.getAllByRole('button', { name: 'Edit address for Juan Dela Cruz' })[0]
    const editB = screen.getAllByRole('button', { name: 'Edit address for Maria Santos' })[0]
    fireEvent.click(editA)
    await screen.findByRole('dialog', { name: 'edit Juan Dela Cruz' })
    const a = dialogs.byGuard['Juan Dela Cruz']
    await act(async () => { a.onOpenChange(false) })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'edit Juan Dela Cruz' })).toBeNull())
    fireEvent.click(editB)
    await screen.findByRole('dialog', { name: 'edit Maria Santos' })
    await act(async () => { a.onOpenChange(false); a.onSaved() }) // A's late answer
    expect(screen.getByRole('dialog', { name: 'edit Maria Santos' })).toBeTruthy()
  })

  it("a late save from guard A's first opening does not close A's reopened dialog", async () => {
    // Same guard, same row object: without a fresh identity per opening, the first opening's late answer matches the reopened dialog too.
    render(<AddressesClient rows={[row]} canEdit />)
    const edit = screen.getAllByRole('button', { name: 'Edit address for Juan Dela Cruz' })[0]
    fireEvent.click(edit)
    await screen.findByRole('dialog', { name: 'edit Juan Dela Cruz' })
    const first = dialogs.byGuard['Juan Dela Cruz']
    await act(async () => { first.onOpenChange(false) })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(edit)
    await screen.findByRole('dialog', { name: 'edit Juan Dela Cruz' })
    await act(async () => { first.onOpenChange(false); first.onSaved() }) // the first opening's late answer
    expect(screen.getByRole('dialog', { name: 'edit Juan Dela Cruz' })).toBeTruthy()
  })
})

describe('AddressesClient Edit address main action', () => {
  it("a row's Edit address opens that row's dialog; a view-only user gets no Edit address button", () => {
    // Catches: the card layout wiring the button to the wrong row, or showing Edit address to a viewer (the server refuses them anyway).
    const { unmount } = render(<AddressesClient rows={[row, rowB]} canEdit />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit address for Maria Santos' })[0])
    expect(screen.getByRole('dialog', { name: 'edit Maria Santos' })).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: 'edit Juan Dela Cruz' })).toBeNull()
    unmount()
    render(<AddressesClient rows={[row, rowB]} canEdit={false} />)
    expect(screen.queryAllByRole('button', { name: /^Edit address/ })).toHaveLength(0)
    expect(screen.getAllByRole('button', { name: 'Action ··· for Juan Dela Cruz' }).length).toBeGreaterThan(0)
  })
})
