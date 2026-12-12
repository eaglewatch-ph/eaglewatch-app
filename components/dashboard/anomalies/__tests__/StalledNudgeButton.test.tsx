/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { NUDGE_OVER_CAP_REASON } from '@/app/dashboard/admin/discipline-cases/lib/nudge-cap'

const nudgeAllStalledCases = vi.fn()
const safeRefresh = vi.fn()
vi.mock('@/app/dashboard/admin/discipline-cases/nudge-actions', () => ({
  nudgeAllStalledCases: (...a: unknown[]) => nudgeAllStalledCases(...a),
}))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => safeRefresh }))

import { StalledNudgeButton } from '../StalledNudgeButton'

const click = () => fireEvent.click(screen.getByRole('button', { name: /Nudge the discipline team/ }))
beforeEach(() => nudgeAllStalledCases.mockReset())
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('StalledNudgeButton result wording', () => {
  it('a clean send says how many', async () => {
    nudgeAllStalledCases.mockResolvedValue({ ok: true, nudged: ['a', 'b'], skipped: [] })
    render(<StalledNudgeButton count={2} />)
    click()
    expect(await screen.findByText('Nudged 2 cases')).toBeTruthy()
    expect(safeRefresh).toHaveBeenCalled()
  })

  it('ids cut at the cap are named "not sent", never folded into a plain "Nudged 200"', async () => {
    nudgeAllStalledCases.mockResolvedValue({
      ok: true,
      nudged: Array.from({ length: 200 }, (_, i) => `i${i}`),
      skipped: Array.from({ length: 50 }, (_, i) => ({ iasId: `c${i}`, reason: NUDGE_OVER_CAP_REASON })),
    })
    render(<StalledNudgeButton count={250} />)
    click()
    expect(await screen.findByText('Nudged 200 cases — 50 not sent (at most 200 cases are nudged at a time)')).toBeTruthy()
  })

  it('ordinary skips are reported too', async () => {
    nudgeAllStalledCases.mockResolvedValue({ ok: true, nudged: ['a'], skipped: [{ iasId: 'b', reason: 'Already nudged in the last 12h.' }] })
    render(<StalledNudgeButton count={2} />)
    click()
    expect(await screen.findByText('Nudged 1 case — 1 skipped (not stalled / on cooldown / already actioned)')).toBeTruthy()
  })

  it('a refused action shows its error', async () => {
    nudgeAllStalledCases.mockResolvedValue({ ok: false, error: 'Nudges are disabled' })
    render(<StalledNudgeButton count={2} />)
    click()
    await waitFor(() => expect(screen.getByText('Nudges are disabled')).toBeTruthy())
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  it('a rejected action shows fixed wording (never the exception text), leaves the button usable, and a retry works', async () => {
    nudgeAllStalledCases.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    render(<StalledNudgeButton count={2} />)
    click()
    expect(await screen.findByText('Nudge failed — check your connection and try again.')).toBeTruthy()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull() // rule S: never the exception's own text
    expect(safeRefresh).not.toHaveBeenCalled()
    await waitFor(() => expect((screen.getByRole('button', { name: /Nudge the discipline team/ }) as HTMLButtonElement).disabled).toBe(false))
    nudgeAllStalledCases.mockResolvedValueOnce({ ok: true, nudged: ['a', 'b'], skipped: [] })
    click()
    expect(await screen.findByText('Nudged 2 cases')).toBeTruthy()
    expect(screen.queryByText(/Nudge failed/)).toBeNull()
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no message', async () => {
    nudgeAllStalledCases.mockRejectedValueOnce(nextRedirect())
    render(<StalledNudgeButton count={2} />)
    click()
    await waitFor(() => expect(nudgeAllStalledCases).toHaveBeenCalledTimes(1))
    await waitFor(() => expect((screen.getByRole('button', { name: /Nudge the discipline team/ }) as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByText(/Nudge failed/)).toBeNull()
  })
})
