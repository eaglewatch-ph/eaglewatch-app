// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { RefreshGate, holdNextRefresh } from '@/__tests__/helpers/refresh-gate'
import { toast } from '@/__tests__/helpers/sonner-mock'

const { issue, refresh, breadcrumb } = vi.hoisted(() => ({ issue: vi.fn(), refresh: vi.fn(), breadcrumb: vi.fn() }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('../discipline-information/actions', () => ({ issueDisciplineRecord: issue }))

import IssueDisciplineForm from '../discipline-information/IssueDisciplineForm'

beforeEach(() => { vi.clearAllMocks(); stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

// Failure it catches: a second Issue click while the refreshed discipline list is still in flight files a duplicate record against the stale list.
// The form stays locked until the refreshed rows land, which holds only when the refresh runs inside the form's own transition.
describe('IssueDisciplineForm keeps the form locked until the refreshed list lands', () => {
  it('an ok issue', async () => {
    issue.mockResolvedValue({ ok: true })
    const gate = holdNextRefresh(refresh)
    const { container } = render(<RefreshGate><IssueDisciplineForm employeeId="emp-1" /></RefreshGate>)
    const submit = () => container.querySelector('button[type="submit"]') as HTMLButtonElement
    fireEvent.click(submit())
    await gate.started()
    expect(issue).toHaveBeenCalledTimes(1)
    expect(submit()).toBeDisabled()
    await gate.release()
    await waitFor(() => expect(submit()).toBeEnabled())
  })
})

// Failure it catches: the connection drops after the server committed the record, the action REJECTS, and with no catch the rejection reaches the route
// error boundary instead of a retryable form (the user reloads and files a duplicate). Also: an ok issue gave no confirmation, so a failed probe right
// after it read as "the issue failed" (#2349).
describe('IssueDisciplineForm rejected and successful issue', () => {
  it('a rejected issue shows fixed text, leaves a breadcrumb, refreshes once and keeps the typed form retryable', async () => {
    issue.mockRejectedValue(new Error('fetch failed: secret detail'))
    const { container } = render(<IssueDisciplineForm employeeId="emp-1" />)
    const submit = () => container.querySelector('button[type="submit"]') as HTMLButtonElement
    fireEvent.change(container.querySelector('textarea[name="notes"]') as HTMLTextAreaElement, { target: { value: 'late three times' } })
    fireEvent.click(submit())
    await screen.findByText(/Issue failed — check your connection and try again\./)
    expect(screen.queryByText(/secret detail/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'discipline:issue')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(submit()).toBeEnabled())
    expect((container.querySelector('textarea[name="notes"]') as HTMLTextAreaElement).value).toBe('late three times')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('an ok issue confirms with a success toast', async () => {
    issue.mockResolvedValue({ ok: true })
    const { container } = render(<IssueDisciplineForm employeeId="emp-1" />)
    fireEvent.click(container.querySelector('button[type="submit"]') as HTMLButtonElement)
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Discipline record issued.'))
  })

  // Failure caught: a rejected issue + failed probe leaves a connection toast and an owed refresh; a retry that reaches the server and returns a
  // validation error proves it is reachable, but without noteServerReached the toast stays and the stale list is never refreshed (the record may have
  // committed on the lost first attempt).
  it('a returned error after an unreachable rejection settles the connection toast and runs the owed refresh', async () => {
    const ping = stubPing({ reachable: false })
    issue.mockRejectedValueOnce(new Error('lost'))
    const { container } = render(<IssueDisciplineForm employeeId="emp-1" />)
    const submit = () => container.querySelector('button[type="submit"]') as HTMLButtonElement
    fireEvent.click(submit())
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    toast.dismiss.mockClear()
    issue.mockResolvedValueOnce({ ok: false, error: 'Notes are required.' })
    fireEvent.click(submit())
    await screen.findByText('Notes are required.')
    expect(toast.dismiss).toHaveBeenCalled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})
