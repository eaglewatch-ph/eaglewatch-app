/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'

// The drain reports "already filed" replays through onNote; QueueRunner is
// what turns that into the quiet toast the guard sees at sync time.

const runQueueOnce = vi.fn(async (_deps: { onNote?: (item: unknown, note: string) => void }) => ({ ran: true, recheckAt: null as number | null }))
vi.mock('@/lib/offline/run-queue', () => ({ runQueueOnce: (d: Parameters<typeof runQueueOnce>[0]) => runQueueOnce(d) }))
vi.mock('@/lib/offline/register-handlers', () => ({}))
vi.mock('@/lib/offline/local-session', () => ({ localSessionUser: () => ({ kind: 'user', id: 'u1' }) }))
const toast = vi.fn()
vi.mock('sonner', () => ({ toast: Object.assign((...a: unknown[]) => toast(...a), { success: vi.fn() }) }))

import QueueRunner from '../QueueRunner'

describe('QueueRunner', () => {
  it('shows a neutral toast for each note the drain reports', async () => {
    render(<QueueRunner />)
    await waitFor(() => expect(runQueueOnce).toHaveBeenCalled())
    const deps = runQueueOnce.mock.calls[0][0]
    deps.onNote?.({ id: 'a' }, 'Day-off already filed for that day — this copy was not sent again.')
    expect(toast).toHaveBeenCalledWith('Day-off already filed for that day — this copy was not sent again.', { duration: 6000 })
  })
})
