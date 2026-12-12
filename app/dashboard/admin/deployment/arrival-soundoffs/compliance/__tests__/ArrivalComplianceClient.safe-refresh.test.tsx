// @vitest-environment jsdom
// h34: filing an escalation (EscalateArrivalModal onFiled) repaints through useSafeRefresh, never a bare router.refresh():
// ok -> one refresh through the ping probe; server unreachable -> no router.refresh.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'

const refresh = vi.hoisted(() => vi.fn())

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }) }))
vi.mock('../EscalateArrivalModal', () => ({
  default: ({ onFiled }: { onFiled: () => void }) => <button onClick={onFiled}>stub: filed</button>,
}))

import ArrivalComplianceClient from '../ArrivalComplianceClient'

const CHRONIC = {
  guardId: 'g1', guardName: 'Juan Cruz', guardCode: 'G-1', detachmentId: 'd1', detachmentName: 'Post A', missedCount: 5, lateCount: 0,
  lastMissedLabel: 'Oct 1', recentMissedLabels: [], windowDays: 30, missed: [], late: [],
}

function mount(canEdit = true) {
  render(<ArrivalComplianceClient windowDays={30} missedThreshold={3} chronicRows={[CHRONIC]} detRows={[]} recentRows={[]} canEdit={canEdit} />)
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => { refresh.mockReset(); vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

async function openModal() {
  fireEvent.click(screen.getAllByRole('button', { name: /file discipline case/i })[0])
  return screen.findByText('stub: filed')
}

describe('ArrivalComplianceClient escalation filed', () => {
  it('refreshes once through the probe', async () => {
    mount()
    fireEvent.click(await openModal())
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(ping.pings()).toBe(1)
  })

  it('with the server unreachable: no router.refresh, the offline toast shows', async () => {
    ping.setReachable(false)
    mount()
    fireEvent.click(await openModal())
    await waitFor(() => expect(ping.pings()).toBe(1))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
  })
})

// Failure caught: a view-only admin saw the button, filled the form, and only then got "Not authorized to file discipline cases."
// (the server action requires Deployment EDIT). Allow + deny.
describe('ArrivalComplianceClient File discipline case gate', () => {
  it('an editor sees File discipline case on a Late too often row', () => {
    mount(true)
    expect(screen.getAllByRole('button', { name: /file discipline case for Juan Cruz/i }).length).toBeGreaterThan(0)
  })

  it('a view-only admin does not see it, but still sees the guard', () => {
    mount(false)
    expect(screen.queryByRole('button', { name: /file discipline case/i })).toBeNull()
    expect(screen.getAllByText('Juan Cruz').length).toBeGreaterThan(0)
  })
})
