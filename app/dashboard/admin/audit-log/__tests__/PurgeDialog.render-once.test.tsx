import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'

// purgeAuditLogOlderThan no longer revalidatePath; PurgeDialog.run is the one repaint.
// The single delete commits or errors, so a returned { ok:false } wrote nothing (x0);
// a rejection can follow a committed delete (x1). Success x1.
const { purge, refresh, breadcrumb } = vi.hoisted(() => ({
  purge: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../purge-actions', () => ({ purgeAuditLogOlderThan: purge }))

import { dialog } from '@/__tests__/helpers/confirm-dialog'
import PurgeDialog from '../PurgeDialog'

const MSG = 'Purge failed — check your connection and try again. The rows may already be deleted.'
// The panel's Delete… button opens the in-app dialog; its Delete button runs the purge.
const panelBtn = () => screen.getByRole('button', { name: /Delete…|Deleting/ })

function openAndFill() {
  render(<PurgeDialog />)
  fireEvent.click(screen.getByRole('button', { name: 'Purge old rows…' }))
  const input = document.querySelector('input[type="date"]') as HTMLInputElement
  fireEvent.change(input, { target: { value: '2026-01-01' } })
}
async function clickConfirm() {
  fireEvent.click(panelBtn())
  fireEvent.click(within(await dialog()).getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(purge).toHaveBeenCalledTimes(1))
  expect(purge).toHaveBeenCalledWith('2026-01-01')
  expect(confirm).not.toHaveBeenCalled()
}
// Wait for the transition to settle (control re-enabled) before asserting a count.
const settled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Delete…' })).toBeEnabled())

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('confirm', vi.fn(() => true))
  stubPing()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('PurgeDialog — one render per click', () => {
  it('success: ok message + refresh x1', async () => {
    purge.mockResolvedValue({ ok: true, deleted: 3 })
    openAndFill()
    await clickConfirm()
    await waitFor(() => expect(screen.getByText('Deleted 3 rows.')).toBeInTheDocument())
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { ok:false } (nothing deleted): error message, refresh x0', async () => {
    purge.mockResolvedValue({ ok: false, error: 'Forbidden — Super Admin only' })
    openAndFill()
    await clickConfirm()
    await waitFor(() => expect(screen.getByText('Forbidden — Super Admin only')).toBeInTheDocument())
    await settled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, control re-enabled', async () => {
    purge.mockRejectedValue(new Error('socket hang up'))
    openAndFill()
    await clickConfirm()
    await waitFor(() => expect(screen.getByText(MSG)).toBeInTheDocument())
    expect(document.body.textContent).not.toContain('socket hang up')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'audit-log:purge')
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})
