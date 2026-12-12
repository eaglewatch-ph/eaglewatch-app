import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const revokeShareToken = vi.fn()
const revokeExpiredShareTokens = vi.fn()
vi.mock('../actions', () => ({
  revokeShareToken: (...a: unknown[]) => revokeShareToken(...a),
  revokeExpiredShareTokens: (...a: unknown[]) => revokeExpiredShareTokens(...a),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const REVOKE_REJECTED = 'Revoke failed — check your connection and try again. It may already be revoked.'

import ShareLinksTable from '../ShareLinksTable'
import type { ShareLinkRow } from '../config'

const row = (token: string, label: string | null, status: ShareLinkRow['status'] = 'active'): ShareLinkRow => ({
  token, status, primaryLabel: label, primaryDateIso: null, primaryHref: null, primarySubtitle: null,
  kindLabel: null, shape: null, location: null, createdBy: null,
  createdAt: '2026-10-01T00:00:00Z', expiresAt: '2026-10-08T00:00:00Z', lastSeenAt: null,
})
const ROWS = [row('tok-a', 'UIR-A'), row('tok-b', 'UIR-B'), row('tok-old', 'UIR-OLD', 'expired')]

const renderTable = (rows = ROWS) =>
  render(<ShareLinksTable kind="uir" rows={rows} canWrite showAll={false} />)
const rowRevoke = (label: string) => () =>
  within(screen.getByText(label).closest('tr')!).getByRole('button', { name: 'Revoke' })
const openRevokeFor = (label: string, rows = ROWS) => {
  renderTable(rows)
  fireEvent.click(rowRevoke(label)())
}
const openRevokeAll = () => {
  renderTable()
  fireEvent.click(screen.getByRole('button', { name: 'Revoke all expired' }))
}

beforeEach(() => {
  revokeShareToken.mockResolvedValue({ ok: true, data: { revoked: 1 } })
  revokeExpiredShareTokens.mockResolvedValue({ ok: true, data: { revoked: 3 } })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

// The recovery refresh probes /api/public/ping first (useSafeRefresh): the server answers unless a test flips it.
let ping: ReturnType<typeof stubPing>
beforeEach(() => { ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('ShareLinksTable revoke-one confirmation', () => {
  it('opens an in-app alertdialog naming the link, never window.confirm, and does nothing yet', async () => {
    openRevokeFor('UIR-B')
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Revoke the share link for UIR-B?')
    expect(dlg).toHaveTextContent('The public page goes dead immediately.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(revokeShareToken).not.toHaveBeenCalled()
  })

  it('names "this incident" when the link has no label', async () => {
    openRevokeFor('(no ref)', [row('tok-x', null)])
    expect(await dialog()).toHaveTextContent('Revoke the share link for this incident?')
  })

  it('Cancel runs nothing', async () => {
    openRevokeFor('UIR-B')
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(revokeShareToken).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('Escape closes the dialog and runs nothing', async () => {
    openRevokeFor('UIR-B')
    await dialog()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(revokeShareToken).not.toHaveBeenCalled()
  })

  it('Confirm revokes the clicked row only (not the first row), once, toasts and refreshes', async () => {
    openRevokeFor('UIR-B')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Link revoked'))
    expect(revokeShareToken).toHaveBeenCalledTimes(1)
    expect(revokeShareToken).toHaveBeenCalledWith('uir', 'tok-b')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('revoked === 0 (already revoked) is an info no-op, not a success toast, and still refreshes', async () => {
    revokeShareToken.mockResolvedValue({ ok: true, data: { revoked: 0 } })
    openRevokeFor('UIR-B')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Link was already revoked'))
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    revokeShareToken.mockReturnValue(slow.promise)
    openRevokeFor('UIR-B')
    fireEvent.click(await dialogBtn('Revoke'))
    const pending = await dialogBtn('Revoking…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(revokeShareToken).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    slow.resolve({ ok: true, data: { revoked: 1 } })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Link revoked'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { ok: false } toasts the error, closes, no success, and a retry works', async () => {
    revokeShareToken.mockResolvedValueOnce({ ok: false, error: 'You do not have permission to revoke share links.' })
    openRevokeFor('UIR-B')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('You do not have permission to revoke share links.'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
    await clickWhenEnabled(rowRevoke('UIR-B'))
    await clickWhenEnabled(confirmBtn('Revoke'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Link revoked'))
    expect(revokeShareToken).toHaveBeenCalledTimes(2)
  })

  it('a rejected call toasts the fixed sentence (never the caught text), records it, re-reads once, closes, and a retry works', async () => {
    revokeShareToken.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openRevokeFor('UIR-B')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REVOKE_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Failed to find Server Action'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'share-links:revoke')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(rowRevoke('UIR-B'))
    await clickWhenEnabled(confirmBtn('Revoke'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Link revoked'))
  })

  it('server unreachable (rejects, ping fails): no refresh, connection toast shown, the fixed text stays', async () => {
    ping.setReachable(false)
    revokeShareToken.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openRevokeFor('UIR-B')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REVOKE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    revokeShareToken.mockRejectedValueOnce('boom')
    openRevokeFor('UIR-B')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REVOKE_REJECTED))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast', async () => {
    revokeShareToken.mockRejectedValueOnce(nextRedirect())
    openRevokeFor('UIR-B')
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(revokeShareToken).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})

describe('ShareLinksTable revoke-all-expired confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    openRevokeAll()
    const dlg = await dialog()
    expect(dlg).toHaveTextContent('Revoke ALL expired incident share links?')
    expect(dlg).toHaveTextContent('This marks every expired link as revoked.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(revokeExpiredShareTokens).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing', async () => {
    openRevokeAll()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(revokeExpiredShareTokens).not.toHaveBeenCalled()
  })

  it('Confirm revokes once for the kind and toasts the COMPLETED count, then refreshes', async () => {
    openRevokeAll()
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('3 expired links revoked'))
    expect(revokeExpiredShareTokens).toHaveBeenCalledTimes(1)
    expect(revokeExpiredShareTokens).toHaveBeenCalledWith('uir')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('singular wording for exactly one link', async () => {
    revokeExpiredShareTokens.mockResolvedValue({ ok: true, data: { revoked: 1 } })
    openRevokeAll()
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('1 expired link revoked'))
  })

  it('0 revoked is an info no-op, not a success toast, and still refreshes', async () => {
    revokeExpiredShareTokens.mockResolvedValue({ ok: true, data: { revoked: 0 } })
    openRevokeAll()
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('No expired links were revoked'))
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('stays pending on a slow server: buttons disabled, no second call', async () => {
    const slow = deferred<unknown>()
    revokeExpiredShareTokens.mockReturnValue(slow.promise)
    openRevokeAll()
    fireEvent.click(await dialogBtn('Revoke'))
    const pending = await dialogBtn('Revoking…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(revokeExpiredShareTokens).toHaveBeenCalledTimes(1)
    slow.resolve({ ok: true, data: { revoked: 2 } })
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('2 expired links revoked'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { ok: false } toasts the error, closes, and a retry works', async () => {
    revokeExpiredShareTokens.mockResolvedValueOnce({ ok: false, error: 'update failed' })
    openRevokeAll()
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('update failed'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.success).not.toHaveBeenCalled()
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Revoke all expired' }))
    await clickWhenEnabled(confirmBtn('Revoke'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('3 expired links revoked'))
  })

  it('a rejected call toasts the fixed sentence (never the caught text), records it, re-reads once, closes, and a retry works', async () => {
    revokeExpiredShareTokens.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openRevokeAll()
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(REVOKE_REJECTED))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('Failed to find Server Action'))
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'share-links:revoke-expired')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Revoke all expired' }))
    await clickWhenEnabled(confirmBtn('Revoke'))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('3 expired links revoked'))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast', async () => {
    revokeExpiredShareTokens.mockRejectedValueOnce(nextRedirect())
    openRevokeAll()
    fireEvent.click(await dialogBtn('Revoke'))
    await waitFor(() => expect(revokeExpiredShareTokens).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })
})
