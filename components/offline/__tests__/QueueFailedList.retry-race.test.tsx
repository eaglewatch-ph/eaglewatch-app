/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { enqueue, retryFailed, claimSending, type QueueItem } from '@/lib/offline/queue'
import { idbClear, idbGet, idbPut, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { setRowFailed } from '@/lib/offline/__tests__/helpers/queue-rows'
import { mockLocalUser } from '@/lib/offline/__tests__/helpers/local-user'
import { QUEUE_RETRY_EVENT } from '@/lib/offline/constants'
import QueueFailedList from '../QueueFailedList'

vi.mock('@/lib/offline/local-session', async () => (await import('@/lib/offline/__tests__/helpers/local-user')).localSessionModule())

// Retry is a transaction that applies only while the stored row is still 'failed': a stale list (another
// tab already retried the row and a drain claimed it) must not put a row that is being sent back to pending.
beforeEach(async () => {
  mockLocalUser('u1')
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('queue')
})

const item = { id: 'r', formId: 'f1', userId: 'u1', clientSubmissionId: 'cs-r', kind: 'formdata' as const, payload: [['a', 'b']] as Array<[string, string]>, doneUrls: [], pendingPhotos: [], label: 'Sound-off — Start' }

describe('QueueFailedList — Retry', () => {
  it('returns a failed row to pending and tells the runner', async () => {
    await enqueue(item)
    await setRowFailed('r', 'boom')
    const onRetry = vi.fn()
    window.addEventListener(QUEUE_RETRY_EVENT, onRetry)
    render(<QueueFailedList />)
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(onRetry).toHaveBeenCalled())
    expect(await idbGet<QueueItem>('queue', 'r')).toMatchObject({ status: 'pending', attempts: 1, lastAttemptAt: 0 })
    window.removeEventListener(QUEUE_RETRY_EVENT, onRetry)
  })

  it('a stale Retry click cannot overwrite a row another tab has already retried and claimed', async () => {
    await enqueue(item)
    await setRowFailed('r', 'boom')
    render(<QueueFailedList />)
    const button = await screen.findByRole('button', { name: 'Retry' })
    // meanwhile, elsewhere: retried, then a drain claimed it
    expect(await retryFailed('r')).toBe('applied')
    const claim = await claimSending('r', Date.now())
    expect(claim.kind).toBe('applied')
    fireEvent.click(button)
    await new Promise((r) => setTimeout(r, 50))
    expect(await idbGet<QueueItem>('queue', 'r')).toMatchObject({ status: 'sending', sendToken: (claim as { token: string }).token, attempts: 1 })
  })
})

describe('QueueFailedList — an End the server could not place', () => {
  // Catches: the question not offered (the End can only be discarded), "Yes, file it" not resending it for that Start, or a "no" left
  // with nothing to do (and an SA sent to "your SA").
  it.each([
    ['guard-soundoff', 'If not, ask your SA to file the Start and End for that day, then tap Discard.'],
    ['sa-soundoff', 'If not, tell head office so they can add the Start and End for that day, then tap Discard.'],
  ])('asks it instead of Retry for %s, says what to do if not, and "Yes, file it" sends the End for that Start', async (formId, ifNot) => {
    await enqueue({ ...item, formId })
    const confirmStart = { id: 'st-1', submitted_at: '2026-10-01T00:00:00Z' }
    await idbPut('queue', { ...(await idbGet<QueueItem>('queue', 'r'))!, status: 'failed', lastError: 'boom', confirmStart })
    const onRetry = vi.fn()
    window.addEventListener(QUEUE_RETRY_EVENT, onRetry)
    render(<QueueFailedList />)
    expect(await screen.findByText(/Your duty that started on/)).toHaveTextContent(/Oct 1, 2026.*8:00\s?AM is still open\. Is this its End of Duty\?/)
    expect(screen.getByText(ifNot)).toBeInTheDocument()
    expect(screen.getByText(/saved on this phone/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Yes, file it' }))
    await waitFor(() => expect(onRetry).toHaveBeenCalled())
    expect(await idbGet<QueueItem>('queue', 'r')).toMatchObject({ status: 'pending', payload: [['a', 'b'], ['expected_start_id', 'st-1']] })
    window.removeEventListener(QUEUE_RETRY_EVENT, onRetry)
  })
})
