// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render } from '@testing-library/react'

const safeRefresh = vi.hoisted(() => vi.fn())
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh }))

import BoardClock from '../BoardClock'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

describe('BoardClock', () => {
  it('tries a refresh that did not reach the server again, until one does', async () => {
    safeRefresh.mockResolvedValueOnce('unreachable').mockResolvedValue('refreshed')
    render(<BoardClock nowMs={0} nextChangeAt={60_000} />)
    await pass(61_000)
    expect(safeRefresh).toHaveBeenCalledTimes(1)
    await pass(10_000)
    expect(safeRefresh).toHaveBeenCalledTimes(2)
    await pass(120_000)
    expect(safeRefresh).toHaveBeenCalledTimes(2)
  })
})
