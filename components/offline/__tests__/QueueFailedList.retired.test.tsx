/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { enqueue, type QueueItem } from '@/lib/offline/queue'
import { idbClear, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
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
