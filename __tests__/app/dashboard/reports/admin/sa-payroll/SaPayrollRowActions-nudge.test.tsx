// The queue row's Nudge: a server action REJECTS when a deploy invalidates its id or the connection drops. An uncaught
// rejection inside the transition goes to the nearest error boundary and replaces the whole queue page.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }) }))
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/queue-actions', () => ({ nudgeSaAboutDmc: vi.fn() }))

import SaPayrollRowActions from '@/app/dashboard/reports/admin/sa-payroll/SaPayrollRowActions'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { nudgeSaAboutDmc } from '@/app/dashboard/reports/admin/sa-payroll/queue-actions'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const ROW = { id: 'dmc-1', submitted_at: null, queue_status: 'draft' } as never

async function clickNudge() {
  render(<SaPayrollRowActions row={ROW} dispatch={vi.fn()} canReview />)
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'DMC actions' }))
  await user.click(await screen.findByRole('menuitem', { name: /Nudge the SA/ }))
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetSafeRefresh() })

describe('SaPayrollRowActions — Nudge', () => {
  it('a rejected action shows fixed words (never the exception text), leaves a breadcrumb, refreshes once and does not throw', async () => {
    vi.mocked(nudgeSaAboutDmc).mockRejectedValueOnce(new Error('SECRET-stack-text'))
    await clickNudge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    expect(vi.mocked(toast.error).mock.calls[0][0]).toBe('Reminder failed — check your connection and try again. It may already have been sent.')
    expect(JSON.stringify(vi.mocked(toast.error).mock.calls)).not.toContain('SECRET')
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'sa-payroll:queue-nudge')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected action with the server unreachable (h34): the fixed words stay, no router.refresh, the connection toast shows', async () => {
    ping.setReachable(false)
    vi.mocked(nudgeSaAboutDmc).mockRejectedValueOnce(new Error('SECRET-stack-text'))
    await clickNudge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Can't reach the server"), expect.anything()))
    expect(toast.error).toHaveBeenCalledWith('Reminder failed — check your connection and try again. It may already have been sent.', expect.anything())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('an {ok:false} answer is shown as returned, with no breadcrumb and no refresh', async () => {
    vi.mocked(nudgeSaAboutDmc).mockResolvedValueOnce({ ok: false, error: 'Already nudged today — one reminder per day.' })
    await clickNudge()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Already nudged today — one reminder per day.', expect.anything()))
    expect(addBreadcrumbLazy).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })
})
