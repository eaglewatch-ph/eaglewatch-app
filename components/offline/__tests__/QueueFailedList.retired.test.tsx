/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { enqueue, STALE_MS, type QueueItem } from '@/lib/offline/queue'
import { idbClear, idbGet, idbPut, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { setRowFailed } from '@/lib/offline/__tests__/helpers/queue-rows'
import { mockLocalUser } from '@/lib/offline/__tests__/helpers/local-user'
import QueueFailedList from '../QueueFailedList'

// The queue admits only the signed-in owner's items (shared-phone foundation).
vi.mock('@/lib/offline/local-session', async () => (await import('@/lib/offline/__tests__/helpers/local-user')).localSessionModule())

// A retired form can only fail the same way again, so its row offers Discard
// only; any other failed form keeps Retry and Discard.

type NewItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt'>
const item = (id: string, formId: string, label: string): NewItem => ({
  id, formId, userId: 'u1', clientSubmissionId: `cs-${id}`, kind: 'formdata',
  payload: [['type', 'x']], doneUrls: [], pendingPhotos: [], label,
})

beforeEach(async () => {
  mockLocalUser('u1')
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('queue')
})

describe('QueueFailedList — retired forms', () => {
  it('shows Discard but no Retry for a retired form', async () => {
    await enqueue(item('r', 'accessibility-sp', 'Supervisor Accessibility'))
    await setRowFailed('r', 'Supervisor Accessibility was retired')
    render(<QueueFailedList />)
    expect(await screen.findByText('Supervisor Accessibility')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
  })

  it('shows the retired message, not the stored error, for a retired item that failed another way', async () => {
    await enqueue(item('s', 'accessibility-det', 'Supervisor Accessibility'))
    await setRowFailed('s', 'Network — will retry.')
    render(<QueueFailedList />)
    expect(await screen.findByText(/was retired, so this saved form was not filed/)).toBeInTheDocument()
    expect(screen.queryByText('Network — will retry.')).toBeNull()
  })

  it('still shows Retry and Discard for a normal failed form', async () => {
    await enqueue(item('n', 'guard-soundoff', 'Sound-off — Start'))
    await setRowFailed('n', 'boom')
    render(<QueueFailedList />)
    expect(await screen.findByText('Sound-off — Start')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument()
  })
})

// #759: the server dates a sound-off or day-off when it arrives, so one over 14 days old must never be sent late: no
// Retry, and the guard is told what to do instead of a button that does nothing.
describe('QueueFailedList — sound-offs past 14 days', () => {
  const tooOld = /can no longer be sent. Tell the office about it, then tap Discard/

  it('a Retry that aged out while the list was open writes nothing and the button goes', async () => {
    await enqueue(item('o', 'guard-soundoff', 'Sound-off — Start'))
    await setRowFailed('o', 'boom')
    render(<QueueFailedList />)
    const button = await screen.findByRole('button', { name: 'Retry' })
    const stored = await idbGet<QueueItem>('queue', 'o')
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + STALE_MS + 60_000 })
    try {
      fireEvent.click(button)
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull())
      expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument()
      expect(screen.getByText('boom')).toBeInTheDocument()
      expect(screen.getByText(tooOld)).toBeInTheDocument()
      expect(await idbGet<QueueItem>('queue', 'o')).toEqual(stored)
    } finally {
      vi.useRealTimers()
    }
  })

  it('one the 14-day rule failed says so once, with Discard only', async () => {
    await idbPut('queue', { ...item('p', 'sa-soundoff', 'SA Sound-off'), v: 1, status: 'pending', attempts: 1, lastError: 'Network — will retry.', savedAt: Date.now() - STALE_MS - 60_000 })
    render(<QueueFailedList />)
    expect(await screen.findByText(tooOld)).toBeInTheDocument()
    expect(screen.getAllByText(tooOld)).toHaveLength(1)
    expect(screen.queryByText('Network — will retry.')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument()
  })
})
