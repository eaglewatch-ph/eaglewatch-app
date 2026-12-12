import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react'

const pinDetachment = vi.fn()
const unpinDetachment = vi.fn()
vi.mock('@/lib/dashboard/actions/my-sites', () => ({
  pinDetachment: (id: string) => pinDetachment(id),
  unpinDetachment: (id: string) => unpinDetachment(id),
}))

import PinDetachmentButton from './PinDetachmentButton'
import { dispatchPinsChanged, onPinsChanged, PINS_CHANGED_EVENT, type PinsChangedDetail } from '@/lib/dashboard/pins-event'

const ID = 'det-1'

beforeEach(() => {
  pinDetachment.mockReset()
  unpinDetachment.mockReset()
})
afterEach(cleanup)

function dispatched() {
  const seen: PinsChangedDetail[] = []
  const off = onPinsChanged((d) => seen.push(d))
  return { seen, off }
}

describe('PinDetachmentButton — reacting to pin events', () => {
  it('flips to Pin when another surface unpins this site', async () => {
    render(<PinDetachmentButton detachmentId={ID} initialPinned />)
    expect(screen.getByRole('button', { name: /unpin this site/i })).toBeTruthy()
    await act(async () => { dispatchPinsChanged({ id: ID, pinned: false }) })
    expect(screen.getByRole('button', { name: /pin this site to my sites/i })).toBeTruthy()
  })

  it('flips to Pinned when another surface pins this site', async () => {
    render(<PinDetachmentButton detachmentId={ID} initialPinned={false} />)
    await act(async () => { dispatchPinsChanged({ id: ID, pinned: true }) })
    expect(screen.getByRole('button', { name: /unpin this site/i })).toBeTruthy()
  })

  it('ignores events for a different site', async () => {
    render(<PinDetachmentButton detachmentId={ID} initialPinned />)
    await act(async () => { dispatchPinsChanged({ id: 'other', pinned: false }) })
    expect(screen.getByRole('button', { name: /unpin this site/i })).toBeTruthy()
  })

  it('removes its window listener on unmount (the very one it added)', () => {
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    const { unmount } = render(<PinDetachmentButton detachmentId={ID} initialPinned />)
    const added = add.mock.calls.filter(([type]) => type === PINS_CHANGED_EVENT)
    expect(added).toHaveLength(1)
    expect(remove.mock.calls.filter(([type]) => type === PINS_CHANGED_EVENT)).toHaveLength(0)
    unmount()
    const removed = remove.mock.calls.filter(([type]) => type === PINS_CHANGED_EVENT)
    expect(removed).toHaveLength(1)
    expect(removed[0][1]).toBe(added[0][1])
    add.mockRestore()
    remove.mockRestore()
  })
})

describe('PinDetachmentButton — dispatching on its own writes', () => {
  it('dispatches { id, pinned: true } after a successful pin', async () => {
    pinDetachment.mockResolvedValue({ ok: true, pinned: [ID] })
    const { seen, off } = dispatched()
    render(<PinDetachmentButton detachmentId={ID} initialPinned={false} />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(seen).toEqual([{ id: ID, pinned: true }]))
    expect(screen.getByRole('button', { name: /unpin this site/i })).toBeTruthy()
    off()
  })

  it('dispatches { id, pinned: false } after a successful unpin', async () => {
    unpinDetachment.mockResolvedValue({ ok: true, pinned: [] })
    const { seen, off } = dispatched()
    render(<PinDetachmentButton detachmentId={ID} initialPinned />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(seen).toEqual([{ id: ID, pinned: false }]))
    expect(screen.getByRole('button', { name: /pin this site to my sites/i })).toBeTruthy()
    off()
  })

  it('does NOT dispatch when the action returns { error }', async () => {
    pinDetachment.mockResolvedValue({ error: 'Failed to pin.' })
    const { seen, off } = dispatched()
    render(<PinDetachmentButton detachmentId={ID} initialPinned={false} />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(pinDetachment).toHaveBeenCalledWith(ID))
    await waitFor(() => expect(screen.getByRole('button').getAttribute('title')).toBe('Failed to pin.'))
    expect(seen).toEqual([])
    expect(screen.getByRole('button', { name: /pin this site to my sites/i })).toBeTruthy()
    off()
  })
})
