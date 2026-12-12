/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { idbClear, idbPut, _resetOfflineDBForTests, openOfflineDB } from '@/lib/offline/idb'
import { listQueue, type QueueItem } from '@/lib/offline/queue'
import { mockLocalUser } from '@/lib/offline/__tests__/helpers/local-user'
import QueueFailedList from '../QueueFailedList'
import QueueNotedList from '../QueueNotedList'
import QueuePendingBadge from '../QueuePendingBadge'
import QueuePendingList from '../QueuePendingList'

vi.mock('@/lib/offline/local-session', async () => (await import('@/lib/offline/__tests__/helpers/local-user')).localSessionModule())

// Fable F2: the hub opens for anyone, signed out included. A's item labels and error text must not
// show under B, B must not be able to discard A's report, and the badge counts B's own items only.

const row = (id: string, userId: string, status: QueueItem['status'], over: Partial<QueueItem> = {}): QueueItem => ({
  id, v: 1, formId: 'guard-uir', userId, clientSubmissionId: `cs-${id}`, kind: 'formdata',
  payload: [['a', 'b']], doneUrls: [], pendingPhotos: [], status, attempts: 0, savedAt: 1_000,
  label: `LABEL-${id}`, ...over,
})
const countLine = (n: number) =>
  n === 1
    ? '1 report from another account is waiting on this phone. It sends when that person signs in.'
    : `${n} reports from another account are waiting on this phone. They send when that person signs in.`
const failedLine = (n: number) =>
  n === 1
    ? '1 report from another account could not be sent. That person can retry it after signing in.'
    : `${n} reports from another account could not be sent. That person can retry them after signing in.`

beforeEach(async () => {
  mockLocalUser('A')
  _resetOfflineDBForTests()
  await openOfflineDB()
  await idbClear('queue')
})

describe('queue lists: owner filter (F2)', () => {
  it("A's failed item under cookie B: label and lastError absent, no Discard/Retry, count line shown, item still in IDB", async () => {
    await idbPut('queue', row('a1', 'A', 'failed', { lastError: 'SECRET-ERROR-TEXT' }))
    mockLocalUser('B')
    render(<QueueFailedList />)
    expect(await screen.findByText(failedLine(1))).toBeInTheDocument()
    expect(screen.queryByText('LABEL-a1')).toBeNull()
    expect(screen.queryByText('SECRET-ERROR-TEXT')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect((await listQueue()).map((r) => r.id)).toEqual(['a1'])
  })

  it('under the owning cookie the same item shows its label, error and buttons, and Discard removes it', async () => {
    await idbPut('queue', row('a1', 'A', 'failed', { lastError: 'boom' }))
    render(<QueueFailedList />)
    expect(await screen.findByText('LABEL-a1')).toBeInTheDocument()
    expect(screen.getByText('boom')).toBeInTheDocument()
    expect(screen.queryByText(failedLine(1))).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
    await waitFor(async () => expect(await listQueue()).toEqual([]))
  })

  it('mixed queue under B: B\'s rows show, A\'s collapse to one counted line (pending list)', async () => {
    await idbPut('queue', row('a1', 'A', 'pending'))
    await idbPut('queue', row('a2', 'A', 'sending'))
    await idbPut('queue', row('b1', 'B', 'pending'))
    mockLocalUser('B')
    render(<QueuePendingList />)
    expect(await screen.findByText('LABEL-b1')).toBeInTheDocument()
    expect(screen.getByText(countLine(2))).toBeInTheDocument()
    expect(screen.queryByText('LABEL-a1')).toBeNull()
    expect(screen.queryByText('LABEL-a2')).toBeNull()
  })

  it('signed-out: count line only', async () => {
    await idbPut('queue', row('a1', 'A', 'pending'))
    mockLocalUser({ kind: 'signed-out' })
    render(<QueuePendingList />)
    expect(await screen.findByText(countLine(1))).toBeInTheDocument()
    expect(screen.queryByText('LABEL-a1')).toBeNull()
  })

  it('unknown: count line only, and nothing at all for an empty queue', async () => {
    await idbPut('queue', row('a1', 'A', 'pending'))
    mockLocalUser({ kind: 'unknown' })
    const { container, unmount } = render(<QueuePendingList />)
    expect(await screen.findByText(countLine(1))).toBeInTheDocument()
    unmount()
    await idbClear('queue')
    const empty = render(<QueuePendingList />)
    await act(async () => {})
    expect(empty.container).toBeEmptyDOMElement()
    void container
  })

  it("noted list: another account's note shows no label, note text or Dismiss; item stays", async () => {
    await idbPut('queue', row('a1', 'A', 'noted', { note: 'SECRET-NOTE' }))
    mockLocalUser('B')
    render(<QueueNotedList />)
    await act(async () => {})
    expect(screen.queryByText('LABEL-a1')).toBeNull()
    expect(screen.queryByText('SECRET-NOTE')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull()
    expect(await listQueue()).toHaveLength(1)
  })

  it('renders nothing before the first cookie read settles (no flash of the count line for own items)', async () => {
    await idbPut('queue', row('a1', 'A', 'pending'))
    const { container } = render(<QueuePendingList />)
    expect(container).toBeEmptyDOMElement()
    expect(await screen.findByText('LABEL-a1')).toBeInTheDocument()
    expect(screen.queryByText(countLine(1))).toBeNull()
  })
})

describe('badge', () => {
  it("badge counts only the admitted user's items", async () => {
    await idbPut('queue', row('a1', 'A', 'pending'))
    await idbPut('queue', row('a2', 'A', 'pending'))
    await idbPut('queue', row('b1', 'B', 'pending'))
    mockLocalUser('B')
    render(<QueuePendingBadge />)
    expect(await screen.findByText('1 waiting to send')).toBeInTheDocument()
  })

  it('shows nothing for a signed-out phone even with items waiting', async () => {
    await idbPut('queue', row('a1', 'A', 'pending'))
    mockLocalUser({ kind: 'signed-out' })
    const { container } = render(<QueuePendingBadge />)
    await act(async () => {})
    expect(container).toBeEmptyDOMElement()
  })
})
