// The Manpower duty cells. A Save / Clear whose server-action call rejects must say so and re-read once (h34): the write
// may have landed with only the response lost.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

const h = vi.hoisted(() => ({ save: vi.fn(), refresh: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh }) }))
vi.mock('../duty-actions', () => ({ saveDutyShift: (...a: unknown[]) => h.save(...a) }))
vi.mock('@/app/dashboard/admin/clients/detachments/[id]/idofs/actions', () => ({ matchIdofHours: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => h.breadcrumb(...a) }))

import { DutyDsCell } from '../DutyCells'

beforeEach(() => { h.save.mockReset(); h.refresh.mockReset(); h.breadcrumb.mockReset(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const inRow = (el: React.ReactNode) => <table><tbody><tr>{el}</tr></tbody></table>
const cell = (start: string | null, end: string | null) =>
  inRow(<DutyDsCell detachmentId="d1" shift="ds" start={start} end={end} derivedLabel="—" />)
const openEditor = () => fireEvent.click(screen.getByText('6AM - 6PM'))
const clearButton = () => screen.queryByRole('button', { name: 'Clear' })
const CLEAR_REJECTED = 'Clear failed — check your connection and try again. It may already be cleared.'

describe('duty shift editor: a rejected Clear', () => {
  it('shows the fixed sentence, records it and re-reads once', async () => {
    h.save.mockRejectedValueOnce(new Error('network'))
    render(cell('06:00', '18:00'))
    openEditor()
    fireEvent.click(clearButton()!)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(CLEAR_REJECTED))
    expect(h.save).toHaveBeenCalledWith('d1', 'ds', null, null)
    expect(h.breadcrumb).toHaveBeenCalledWith('action.rejected', 'duty-cells:clear')
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(clearButton()).toBeEnabled())
  })

  it('that did land closes itself once the re-read shows no window, so no retry prompt or old times stay', async () => {
    h.save.mockRejectedValueOnce(new Error('network'))
    const { rerender } = render(cell('06:00', '18:00'))
    openEditor()
    fireEvent.click(clearButton()!)
    await waitFor(() => expect(h.refresh).toHaveBeenCalledTimes(1))
    rerender(cell(null, null))
    await waitFor(() => expect(clearButton()).toBeNull())
  })

  it('a signed-out rejection says to sign in and does not re-read (a session-less GET would leave the page)', async () => {
    h.save.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    render(cell('06:00', '18:00'))
    openEditor()
    fireEvent.click(clearButton()!)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(SIGNED_OUT_NOTE))
    await settleProbes()
    expect(h.refresh).not.toHaveBeenCalled()
  })
})
