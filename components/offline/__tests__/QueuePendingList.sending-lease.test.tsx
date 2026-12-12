/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { enqueue, SENDING_LEASE_MS, type QueueItem } from '@/lib/offline/queue'
import { idbClear, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { setRowAttempted, setRowSending } from '@/lib/offline/__tests__/helpers/queue-rows'
import { mockLocalUser } from '@/lib/offline/__tests__/helpers/local-user'
import QueuePendingList from '../QueuePendingList'

vi.mock('@/lib/offline/local-session', async () => (await import('@/lib/offline/__tests__/helpers/local-user')).localSessionModule())

// A row orphaned in 'sending' (tab closed mid-send) must not spin forever.

type NewItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt'>
const item = (id: string, label: string): NewItem => ({
  id, formId: 'guard-soundoff', userId: 'u1', clientSubmissionId: `cs-${id}`, kind: 'formdata',
  payload: [['type', 'start']], doneUrls: [], pendingPhotos: [], label,
})

beforeEach(async () => {
  mockLocalUser('u1')
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('queue')
})
afterEach(() => { vi.useRealTimers() })

describe('QueuePendingList sending lease', () => {
  it('shows Sending… for a fresh lease and Waiting to send once the lease has expired', async () => {
    const now = Date.now()
    await enqueue(item('fresh', 'Sound-off — Fresh'))
    await setRowSending('fresh', now - 1_000)
    await enqueue(item('stale', 'Sound-off — Orphan'))
    await setRowSending('stale', now - SENDING_LEASE_MS - 1_000)
    render(<QueuePendingList />)
    const fresh = (await screen.findByText('Sound-off — Fresh')).closest('li')!
    const stale = screen.getByText('Sound-off — Orphan').closest('li')!
    expect(fresh).toHaveTextContent('Sending…')
    expect(fresh).not.toHaveTextContent('Waiting to send')
    expect(stale).toHaveTextContent('Waiting to send')
    expect(stale).not.toHaveTextContent('Sending…')
  })

  it('flips a fresh Sending… to Waiting to send when its lease runs out, with no queue change (R1-B1)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await enqueue(item('a', 'Sound-off — Closing'))
    await setRowSending('a', Date.now() - 4 * 60 * 1000)
    render(<QueuePendingList />)
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    const row = () => screen.getByText('Sound-off — Closing').closest('li')!
    expect(row()).toHaveTextContent('Sending…')
    await act(async () => { await vi.advanceTimersByTimeAsync(60 * 1000 + 50) })
    expect(row()).toHaveTextContent('Waiting to send')
    expect(row()).not.toHaveTextContent('Sending…')
  })

  it('a legacy sending row without a lease stamp is judged by its enqueue time', async () => {
    const { idbPut } = await import('@/lib/offline/idb')
    await idbPut('queue', {
      ...item('old', 'Sound-off — Legacy'), v: 1, status: 'sending', attempts: 0,
      savedAt: Date.now() - SENDING_LEASE_MS - 60_000,
    })
    render(<QueuePendingList />)
    const row = (await screen.findByText('Sound-off — Legacy')).closest('li')!
    expect(row).toHaveTextContent('Waiting to send')
  })
})

// A row the server rate-limited sits pending for up to an hour: say why and when (#2636).
describe('QueuePendingList server hold', () => {
  const HELD = 'Too many reports — try again in 20 minutes.'

  it('shows the server reason and the retry time for a pending row held by a future deadline', async () => {
    await enqueue(item('held', 'Sound-off — Held'))
    await setRowAttempted('held', HELD, Date.now() - 60_000, 20 * 60_000)
    render(<QueuePendingList />)
    const row = (await screen.findByText('Sound-off — Held')).closest('li')!
    expect(row).toHaveTextContent('Waiting to send')
    expect(row).toHaveTextContent(HELD)
    expect(row).toHaveTextContent(/Retrying automatically after \d{1,2}:\d{2}/)
  })

  it('shows no reason for a pending row without a deadline or whose deadline has passed', async () => {
    await enqueue(item('plain', 'Sound-off — Plain'))
    await setRowAttempted('plain', 'Network — will retry.', Date.now() - 60_000)
    await enqueue(item('expired', 'Sound-off — Expired'))
    await setRowAttempted('expired', HELD, Date.now() - 30 * 60_000, 20 * 60_000)
    render(<QueuePendingList />)
    const plain = (await screen.findByText('Sound-off — Plain')).closest('li')!
    const expired = screen.getByText('Sound-off — Expired').closest('li')!
    for (const row of [plain, expired]) {
      expect(row).toHaveTextContent('Waiting to send')
      expect(row).not.toHaveTextContent('Retrying automatically')
      expect(row).not.toHaveTextContent(/try again|will retry/)
    }
  })

  it('keeps the reason while the retry backoff outlasts a short server deadline (R1-B1)', async () => {
    await enqueue(item('backoff', 'Sound-off — Backoff'))
    for (let i = 0; i < 6; i++) await setRowAttempted('backoff', HELD, Date.now() - 60_000, 30_000) // 6 attempts: backoff 128 s > 60 s elapsed, though the 30 s deadline is over
    render(<QueuePendingList />)
    const row = (await screen.findByText('Sound-off — Backoff')).closest('li')!
    expect(row).toHaveTextContent(HELD)
  })

  it('shows no reason when the stored attempt time is ahead of a corrected clock (R1-B2)', async () => {
    await enqueue(item('skew', 'Sound-off — Skew'))
    await setRowAttempted('skew', HELD, Date.now() + 60 * 60_000, 20 * 60_000)
    render(<QueuePendingList />)
    const row = (await screen.findByText('Sound-off — Skew')).closest('li')!
    expect(row).toHaveTextContent('Waiting to send')
    expect(row).not.toHaveTextContent('Retrying automatically')
  })

  it('drops the reason on an open list when the hold ends, with no queue change (R1-S1)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    await enqueue(item('open', 'Sound-off — Open'))
    await setRowAttempted('open', HELD, Date.now() - 60_000, 5 * 60_000)
    render(<QueuePendingList />)
    await act(async () => { await vi.advanceTimersByTimeAsync(50) })
    const row = () => screen.getByText('Sound-off — Open').closest('li')!
    expect(row()).toHaveTextContent('Retrying automatically')
    await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60_000 + 60_000) })
    expect(row()).toHaveTextContent('Waiting to send')
    expect(row()).not.toHaveTextContent('Retrying automatically')
  })
})
