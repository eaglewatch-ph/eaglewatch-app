import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

// saveTierVersion no longer revalidatePath; TiersEditor.handleSave is the one repaint.
// The action closes the open version BEFORE inserting the new one, so a returned
// { error } can follow a committed write (W): repaint x1 and show the server error.
// A rejection repaints x1 too, probed (useSafeRefresh: nothing is refreshed while the server is unreachable). Success x1.
const { save, refresh, breadcrumb } = vi.hoisted(() => ({
  save: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({ saveTierVersion: save }))

import TiersEditor from '../TiersEditor'
import { tierTimeline } from '@/lib/allowance/tier-draft'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'

const MSG = 'Save failed — check your connection and try again. The new tier version may already be saved.'
const ROWS = [{ version: 2, effective_from: '2026-01-01', effective_to: null, threshold: 5, amount: 1000, per_guard_addl: 100 }]
const saveBtn = () => screen.getByRole('button', { name: /Save as new version|Saving/ })

function renderEditor() {
  render(<TiersEditor current={ROWS} currentVersion={2} today="2026-10-06" timeline={tierTimeline(ROWS, '2026-10-06')} />)
}
async function clickSave() {
  fireEvent.click(saveBtn())
  fireEvent.click(await dialogBtn('Save new version'))
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
  expect(save).toHaveBeenCalledWith({
    effectiveFrom: '2026-10-06',
    expectedVersion: 2,
    rows: [{ threshold: 5, amount: 1000, per_guard_addl: 100 }],
  })
}
// Wait for the transition to settle (control re-enabled) before asserting a count.
const settled = () => waitFor(() => {
  const button = screen.getByRole('button', { name: 'Save as new version' })
  expect(button).toBeEnabled()
  expect(button).not.toHaveAttribute('aria-disabled')
})

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('TiersEditor — one render per click', () => {
  it('success: saved message + refresh x1', async () => {
    save.mockResolvedValue({ ok: true, data: { version: 3 } })
    renderEditor()
    await clickSave()
    await waitFor(() => expect(screen.getByText('Saved as version 3.')).toBeInTheDocument())
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error } after the old version was closed (W): server error shown + refresh x1', async () => {
    save.mockResolvedValue({ error: 'Failed to insert: duplicate key' })
    renderEditor()
    await clickSave()
    await waitFor(() => expect(screen.getByText('Failed to insert: duplicate key')).toBeInTheDocument())
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/Saved as version/)).not.toBeInTheDocument()
  })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, control re-enabled', async () => {
    save.mockRejectedValue(new Error('socket hang up'))
    renderEditor()
    await clickSave()
    await waitFor(() => expect(screen.getByText(MSG)).toBeInTheDocument())
    expect(document.body.textContent).not.toContain('socket hang up')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'allowance-tiers:save-tiers')
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejects with the server unreachable: no refresh (no hard reload), unsaved-edits toast, failure text stays, control re-enabled', async () => {
    ping.setReachable(false)
    save.mockRejectedValue(new Error('socket hang up'))
    renderEditor()
    await clickSave()
    await waitFor(() => expect(screen.getByText(MSG)).toBeInTheDocument())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(MSG)).toBeInTheDocument()
  })
})
