import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import { dialogBtn, nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))
const mergeSplitSaDuty = vi.fn()
vi.mock('../../actions', () => ({ mergeSplitSaDuty: (...a: unknown[]) => mergeSplitSaDuty(...a) }))
const push = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh }) }))

import MergeDutyButton from '../MergeDutyButton'

const openDialog = () => {
  render(<MergeDutyButton startId="s1" summary="Ann: two duties" />)
  fireEvent.click(screen.getByRole('button', { name: 'Merge with previous duty' }))
}

beforeEach(() => { stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

describe('MergeDutyButton failures', () => {
  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb and refreshes once', async () => {
    mergeSplitSaDuty.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDialog()
    fireEvent.click(await dialogBtn('Merge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'Merge failed — check your connection and try again. It may already be merged.'))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'sa-soundoff:merge-duty')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(push).not.toHaveBeenCalled()
  })

  it('a rejected call with the server unreachable does not refresh: the connection toast shows and the fixed sentence stays', async () => {
    stubPing({ reachable: false })
    mergeSplitSaDuty.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    openDialog()
    fireEvent.click(await dialogBtn('Merge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'Merge failed — check your connection and try again. It may already be merged.'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('a signed-out rejection shows the signed-out note and does not re-read (a signed-out refresh would redirect to /login)', async () => {
    mergeSplitSaDuty.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    openDialog()
    fireEvent.click(await dialogBtn('Merge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SIGNED_OUT_NOTE))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    mergeSplitSaDuty.mockRejectedValueOnce('boom')
    openDialog()
    fireEvent.click(await dialogBtn('Merge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'Merge failed — check your connection and try again. It may already be merged.'))
  })

  it('a NEXT_REDIRECT rejection is quiet: no toast, no breadcrumb, no refresh', async () => {
    mergeSplitSaDuty.mockRejectedValueOnce(nextRedirect())
    openDialog()
    fireEvent.click(await dialogBtn('Merge'))
    await waitFor(() => expect(mergeSplitSaDuty).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a returned { error } is shown as is, with no breadcrumb or refresh', async () => {
    mergeSplitSaDuty.mockResolvedValueOnce({ error: 'Not allowed.' })
    openDialog()
    fireEvent.click(await dialogBtn('Merge'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed.'))
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
