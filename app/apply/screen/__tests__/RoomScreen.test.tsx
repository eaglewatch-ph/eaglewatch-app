// The room screen: the key box, the calls, the chime and what it says when it cannot reach the server.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import RoomScreen from '../RoomScreen'
import { chime } from '@/lib/applicants/chime'
import type { ScreenCall, ScreenReply } from '@/lib/applicants/types'

vi.mock('@/lib/applicants/chime', () => ({ chime: vi.fn(), enableSound: vi.fn(() => true), isSoundOn: vi.fn(() => false) }))

const answer = (body: ScreenReply | { ok: true }) => ({ json: async () => body })
const showing = (calling: ScreenCall[]) => answer({ ok: true, day: '2030-01-02', code: '4821', calling, next: [15, 16] })
const badKey = () => answer({ ok: false, error: 'bad_key' })
const call = (calledAt: string): ScreenCall => ({ number: 14, table: 3, calledAt })

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>()

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const nextPoll = (ms = 5_000) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

const open = () => render(<RoomScreen applyAddress="app.test/apply" />)

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  cleanup()
  fetchMock.mockReset()
  vi.mocked(chime).mockClear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('RoomScreen', () => {
  // Catches: the key ending up in an address, which page analytics and error reports record.
  it('sends the typed key in the body and never in an address', async () => {
    fetchMock.mockResolvedValueOnce(badKey())
    fetchMock.mockResolvedValueOnce(answer({ ok: true }))
    fetchMock.mockResolvedValue(showing([]))
    const before = window.location.href
    open()
    await settle()
    // everyone in the room watches the TV while HR types
    expect(screen.getByLabelText(/screen key/i)).toHaveAttribute('type', 'password')
    fireEvent.change(screen.getByLabelText(/screen key/i), { target: { value: 'abcd2345' } })
    fireEvent.click(screen.getByRole('button', { name: 'Open the screen' }))
    await settle()
    expect(screen.getByText('4821')).toBeInTheDocument()
    expect(window.location.href).toBe(before)
    expect(fetchMock.mock.calls.every(([url]) => !url.includes('abcd2345'))).toBe(true)
    expect(JSON.parse(fetchMock.mock.calls[1][1]!.body as string)).toEqual({ key: 'abcd2345' })
  })

  // Catches: the TV sounding for everyone already called when it is switched on, or staying silent on a second call.
  it('chimes for a repeated call but not on the first load', async () => {
    fetchMock.mockResolvedValueOnce(showing([call('2030-01-02T01:00:00Z')]))
    fetchMock.mockResolvedValueOnce(showing([call('2030-01-02T01:00:00Z')]))
    fetchMock.mockResolvedValue(showing([call('2030-01-02T01:05:00Z')]))
    open()
    await settle()
    expect(screen.getByText('014')).toBeInTheDocument()
    await nextPoll()
    expect(chime).not.toHaveBeenCalled()
    await nextPoll()
    await nextPoll()
    expect(chime).toHaveBeenCalledTimes(1)
  })

  // Catches: a TV with an ended key hammering the route, and clearing the new key's cookie with a late answer.
  it('stops polling and asks for the key when the key has ended', async () => {
    fetchMock.mockResolvedValueOnce(showing([]))
    fetchMock.mockResolvedValue(badKey())
    open()
    await settle()
    await nextPoll()
    expect(screen.getByRole('alert')).toHaveTextContent('This screen key has ended')
    expect(screen.getByLabelText(/screen key/i)).toBeInTheDocument()
    await nextPoll(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  // Catches: a frozen screen passing for a live one.
  it('warns that the numbers may be old when the server stops answering', async () => {
    fetchMock.mockResolvedValueOnce(showing([call('2030-01-02T01:00:00Z')]))
    fetchMock.mockResolvedValue(answer({ ok: false, error: 'try_again' }))
    open()
    await settle()
    await nextPoll()
    await nextPoll()
    await nextPoll()
    expect(screen.getByRole('status')).toHaveTextContent('Connection lost, numbers may be old')
    expect(screen.getByText('014')).toBeInTheDocument()
  })
})
