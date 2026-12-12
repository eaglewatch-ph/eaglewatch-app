// @vitest-environment jsdom
// The mount request waits for the streamed page to settle (lib/ui/stream-settled.ts),
// but the wait lives OUTSIDE the transition and a ratio the USER picks never waits:
// held inside an async transition it would keep every other router update on the page
// entangled behind it for up to 10 s, and the obsolete default request would still fire.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'

const stream = vi.hoisted(() => ({ wait: null as Promise<void> | null }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => stream.wait ?? Promise.resolve() }))

const getData = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dashboard/actions/lacking-relievers', () => ({ getLackingRelieversData: getData }))
vi.mock('../../CardShell', () => ({
  CardShell: ({ title, children }: { title: string; children: React.ReactNode }) => <section aria-label={title}>{children}</section>,
}))
vi.mock('../../CardExportMenu', () => ({ CardExportMenu: () => null }))

import { LackingRelieversCard } from '../LackingRelieversCard'

const card = (label: string) => ({
  heroNum: '1', severity: 'ok', items: [{ id: label, name: label }], emptyMessage: 'Empty.',
})

let release!: () => void

beforeEach(() => {
  getData.mockReset()
  getData.mockImplementation(async (mode: 'default' | 4 | 6) => ({ ratioMode: mode, card: card(`rows-${mode}`) }))
  stream.wait = new Promise<void>((r) => { release = r })
})
afterEach(() => { cleanup(); stream.wait = null })

describe('<LackingRelieversCard> deferral', () => {
  it('does not send the default request while the stream is held', async () => {
    render(<LackingRelieversCard />)
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    expect(getData).not.toHaveBeenCalled()
    await act(async () => { release() })
    expect(getData.mock.calls).toEqual([['default']])
    expect(screen.getByText('rows-default')).toBeInTheDocument()
  })

  it('a mode the user picks during the held stream dispatches at once, and only that mode', async () => {
    render(<LackingRelieversCard />)
    fireEvent.click(screen.getByRole('tab', { name: /4 regular guards per reliever/ }))
    await act(async () => { await new Promise((r) => setTimeout(r, 10)) })
    // Immediately, without waiting for the stream.
    expect(getData.mock.calls).toEqual([[4]])
    expect(screen.getByText('rows-4')).toBeInTheDocument()
    // The stream settling later must not resurrect the obsolete default request.
    await act(async () => { release() })
    expect(getData.mock.calls).toEqual([[4]])
    expect(screen.getByText('rows-4')).toBeInTheDocument()
  })
})
