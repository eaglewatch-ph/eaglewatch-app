/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { enqueue, listQueue, type QueueItem } from '@/lib/offline/queue'
import { idbClear, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { setRowFailed, setRowNoted } from '@/lib/offline/__tests__/helpers/queue-rows'
import { mockLocalUser } from '@/lib/offline/__tests__/helpers/local-user'
import QueueNotedList from '../QueueNotedList'
import QueuePendingBadge from '../QueuePendingBadge'
import QueuePendingList from '../QueuePendingList'

vi.mock('@/lib/offline/local-session', async () => (await import('@/lib/offline/__tests__/helpers/local-user')).localSessionModule())

// A replayed day-off that found one already filed used to vanish from the
// queue with no word to the guard. It now stays as a quiet, dismissible note —
// and must never read as "waiting to send".

type NewItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt'>
const item = (id: string, label: string): NewItem => ({
  id, formId: 'guard-soundoff', userId: 'u1', clientSubmissionId: `cs-${id}`, kind: 'formdata',
  payload: [['type', 'day_off']], doneUrls: [], pendingPhotos: [], label,
})
const NOTE = 'Day-off already filed for that day (May 22, 2026) — this copy was not sent again.'

beforeEach(async () => {
  mockLocalUser('u1')
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('queue')
})

describe('QueueNotedList', () => {
  it('shows only noted items, with their note, and Dismiss removes one', async () => {
    await enqueue(item('n', 'Sound-off — Day-Off'))
    await setRowNoted('n', NOTE)
    await enqueue(item('f', 'Sound-off — Start'))
    await setRowFailed('f', 'boom')
    await enqueue(item('p', 'Sound-off — End'))
    render(<QueueNotedList />)
    expect(await screen.findByText(NOTE)).toBeInTheDocument()
    expect(screen.getByText('Already filed')).toBeInTheDocument()
    expect(screen.getByText('Sound-off — Day-Off')).toBeInTheDocument()
    expect(screen.queryByText('Sound-off — Start')).toBeNull()
    expect(screen.queryByText('Sound-off — End')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByText(NOTE)).toBeNull())
    expect((await listQueue()).map((r) => r.id).sort()).toEqual(['f', 'p'])
  })

  it('renders nothing when there is no note', async () => {
    await enqueue(item('p', 'Sound-off — End'))
    const { container } = render(<QueueNotedList />)
    await waitFor(async () => expect((await listQueue()).length).toBe(1))
    expect(container).toBeEmptyDOMElement()
  })

  it('a note is not counted as waiting to send, in the badge or the pending list', async () => {
    await enqueue(item('n', 'Sound-off — Day-Off'))
    await setRowNoted('n', NOTE)
    await enqueue(item('p', 'Sound-off — End'))
    render(<><QueuePendingBadge /><QueuePendingList /></>)
    expect(await screen.findByText('1 waiting to send')).toBeInTheDocument()
    expect(screen.getByText('Sound-off — End')).toBeInTheDocument()
    expect(screen.queryByText('Sound-off — Day-Off')).toBeNull()
  })
})
