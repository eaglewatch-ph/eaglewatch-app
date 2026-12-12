import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

// #2154: the card copies pair.rows into local state. A delete that committed but whose response was lost rejects; the recovery refresh then hands
// the card a pair.rows without that copy under the SAME key (the page keys on the first row only), and the card must drop the copy it still showed.
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
const resolveDuplicate = vi.fn()
vi.mock('../actions', () => ({
  resolveDuplicate: (...a: unknown[]) => resolveDuplicate(...a),
  keepEarliestDeleteRest: vi.fn(),
  tagAsStartEnd: vi.fn(),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))

import DuplicatePairCard from '../DuplicatePairCard'

function row(id: string, minute: number) {
  return {
    id, submitted_at: `2026-05-21T21:${String(minute).padStart(2, '0')}:00Z`, type: 'day_off', shift: null as string | null,
    detachment_id: null, photo_url: null, latitude: null, longitude: null, edited: false,
  }
}
const pair = (rows: ReturnType<typeof row>[]) => ({
  source: 'guard' as const, person_id: 'p', person_name: 'Purace Puzuce', detachment_name: null, rows, gap_seconds: 600,
})
const deleteBtns = () => screen.queryAllByRole('button', { name: 'Delete this one' })

beforeEach(() => { stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

describe('DuplicatePairCard resyncs rows from the server', () => {
  it('rejected delete of c, then a refreshed pair.rows without c: c and its button are gone', async () => {
    resolveDuplicate.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    const { rerender } = render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
    expect(deleteBtns()).toHaveLength(3)
    fireEvent.click(deleteBtns()[2])
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1)) // the recovery refresh ran; c is still shown (the call rejected)
    await waitFor(() => expect(deleteBtns()).toHaveLength(3))
    rerender(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53)])} />)
    expect(deleteBtns()).toHaveLength(2)
  })

  it('a new array with the same ids changes nothing (no resync on identity)', async () => {
    resolveDuplicate.mockResolvedValueOnce({ ok: true })
    const { rerender } = render(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
    fireEvent.click(deleteBtns()[2])
    fireEvent.click(await dialogBtn('Move to Trash'))
    await waitFor(() => expect(deleteBtns()).toHaveLength(2)) // local success path removed c
    // An unrelated re-render hands over a fresh array of the ORIGINAL ids: the set did not change, so the local removal stands.
    rerender(<DuplicatePairCard pair={pair([row('a', 49), row('b', 53), row('c', 57)])} />)
    expect(deleteBtns()).toHaveLength(2)
  })
})
