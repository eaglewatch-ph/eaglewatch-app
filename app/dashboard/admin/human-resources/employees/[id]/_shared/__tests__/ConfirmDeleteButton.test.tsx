import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { SIGNED_OUT_DIGEST, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

import ConfirmDeleteButton from '../ConfirmDeleteButton'

beforeEach(() => { stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('ConfirmDeleteButton', () => {
  // Failure caught: the old inline "Sure?" could be skipped; a stray first click must never delete a record.
  it('does not run the delete until the dialog confirm is pressed', async () => {
    const action = vi.fn().mockResolvedValue({ ok: true })
    render(<ConfirmDeleteButton what="this offense record" action={action} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await dialog()
    expect(action).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
  })

  // Failure caught: a refused delete (permission, DB error) closing the dialog silently, so the user thinks the record is gone.
  it('shows a returned error as a toast, runs the action once and keeps the dialog open', async () => {
    const action = vi.fn().mockResolvedValue({ ok: false, error: 'Not allowed to delete this record.' })
    render(<ConfirmDeleteButton what="this offense record" action={action} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed to delete this record.'))
    expect(action).toHaveBeenCalledTimes(1)
    await dialog()
  })

  // Failure caught: a rejected delete (dropped connection) showing the exception text, leaving Delete stuck disabled, or skipping the one re-read.
  it('on a rejected action shows the fixed retry text, leaves a breadcrumb, re-enables Delete and refreshes once', async () => {
    const action = vi.fn().mockRejectedValue(new Error('secret db detail'))
    render(<ConfirmDeleteButton what="this offense record" action={action} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete failed — check your connection and try again. It may already be deleted.'))
    expect(toast.error).not.toHaveBeenCalledWith(expect.stringContaining('secret db detail'))
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'employee-record:delete')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled())
  })

  // Failure caught: refreshing after a signed-out rejection re-reads a page with no session and wipes what the user typed on the tab.
  it('on a signed-out rejection shows the signed-out note and does not refresh', async () => {
    const action = vi.fn().mockRejectedValue(Object.assign(new Error('Signed out.'), { digest: SIGNED_OUT_DIGEST }))
    render(<ConfirmDeleteButton what="this offense record" action={action} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'employee-record:delete')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
