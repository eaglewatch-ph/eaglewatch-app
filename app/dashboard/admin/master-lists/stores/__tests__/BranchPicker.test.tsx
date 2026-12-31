import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

const h = vi.hoisted(() => ({ reassign: vi.fn(), refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh }) }))
vi.mock('@/lib/store-groups/actions', () => ({ reassignStoreGroupBranch: (i: unknown) => h.reassign(i) }))

import BranchPicker from '../BranchPicker'
import { ACTION_FAILED_MESSAGE } from '@/components/store-groups/action-failure'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const stores = [{ id: 'n1', name: 'PS New' }, { id: 'd', name: 'PS Old' }]
// The refresh after a swap is a probed useSafeRefresh (h34): the server answers the ping, then router.refresh() runs.
beforeEach(() => { h.reassign.mockReset(); h.refresh.mockReset(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
const renderIt = () => render(<BranchPicker detachmentId="d" branchName="PS Old" allStores={stores} />)

describe('BranchPicker', () => {
  it('lists only active replacement branches: a terminated store is not offered (the reassign RPC would refuse it)', () => {
    render(<BranchPicker detachmentId="d" branchName="PS Old" allStores={[
      { id: 'op', name: 'PS Operational', status: 'operational' },
      { id: 'sp', name: 'PS Single Post', status: 'single_post' },
      { id: 'tm', name: 'PS Terminated', status: 'terminated' },
      { id: 'd', name: 'PS Old', status: 'terminated' },
    ]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    expect(screen.getByRole('button', { name: 'PS Operational' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'PS Single Post' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'PS Terminated' })).toBeNull()
    // The branch being replaced is never offered, whatever its status (as before).
    expect(screen.queryByRole('button', { name: 'PS Old' })).toBeNull()
  })
  it('trigger exposes aria-expanded; Escape closes', () => {
    renderIt()
    const t = screen.getByRole('button', { name: 'Change' })
    expect(t.getAttribute('aria-expanded')).toBe('false')
    expect(t.getAttribute('aria-haspopup')).toBe('dialog')
    fireEvent.click(t)
    expect(t.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(t.getAttribute('aria-expanded')).toBe('false')
  })
  it('the picker opens outside the table it sits in (nothing can cut it); Escape gives the focus back', async () => {
    const { container } = renderIt()
    const trigger = screen.getByRole('button', { name: 'Change' })
    trigger.focus()
    fireEvent.click(trigger)
    expect(container.contains(screen.getByRole('dialog', { name: 'Change store' }))).toBe(false)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(trigger).toHaveFocus())
  })
  it('swap calls the reassign RPC action, then refreshes', async () => {
    h.reassign.mockResolvedValue({ ok: true, data: { storeGroup: 1, name: null } })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.click(screen.getByRole('button', { name: 'PS New' }))
    await waitFor(() => expect(h.reassign).toHaveBeenCalledWith({ oldId: 'd', newId: 'n1' }))
    await waitFor(() => expect(h.refresh).toHaveBeenCalled())
  })
  it('a refusal and a rejected action both show inline and re-enable the options in the same render', async () => {
    h.reassign.mockResolvedValueOnce({ error: 'This group changed — refresh the page and try again.' })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.click(screen.getByRole('button', { name: 'PS New' }))
    const option = () => screen.getByRole('button', { name: 'PS New' }) as HTMLButtonElement
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('refresh'))
    // No waitFor: the error and the release commit together (`pending`, not
    // isPending — with isPending the options stayed disabled a beat longer).
    expect(option().disabled).toBe(false)
    h.reassign.mockRejectedValueOnce(new Error('Forbidden'))
    fireEvent.click(option())
    await waitFor(() => expect(h.reassign).toHaveBeenCalledTimes(2))
    // Exact text: the refusal above also contains "try again", so a substring
    // match would pass on the stale message before the rejection settles.
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(ACTION_FAILED_MESSAGE))
    expect(option().disabled).toBe(false)
    // The rejected swap may have landed (lost response): one re-read. The refusal above asked for none.
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(h.refresh).toHaveBeenCalledTimes(1)
  })
  it('a signed-out rejection says to sign in and does not re-read (a session-less GET would leave the page)', async () => {
    h.reassign.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.click(screen.getByRole('button', { name: 'PS New' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(SIGNED_OUT_NOTE))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
  })
  it('every option is disabled while a swap is pending (double-click safe)', async () => {
    let resolve!: (v: unknown) => void
    h.reassign.mockReturnValue(new Promise((r) => { resolve = r }))
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Change' }))
    fireEvent.click(screen.getByRole('button', { name: 'PS New' }))
    await waitFor(() => expect((screen.getByRole('button', { name: 'PS New' }) as HTMLButtonElement).disabled).toBe(true))
    fireEvent.click(screen.getByRole('button', { name: 'PS New' }))
    expect(h.reassign).toHaveBeenCalledTimes(1)
    resolve({ ok: true, data: { storeGroup: 1, name: null } })
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
  })
})
