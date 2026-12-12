// QuickFileProvider keeps the open()/close() context eager and fetches the modal
// tree only when something first calls open(). The modal module is mocked with a
// gate (it suspends until released) so the loading shell can be observed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { use } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { deferred } from '@/__tests__/helpers/confirm-dialog'
import type { QuickFileRequestInput } from '../types'

const state = vi.hoisted(() => ({
  // Times the QuickFileModal MODULE was evaluated (= its chunk fetched).
  evaluated: 0,
  gate: null as null | Promise<void>,
}))

vi.mock('../QuickFileModal', () => {
  state.evaluated += 1
  function Modal({ req, userId, onClose }: { req: QuickFileRequestInput | null; userId?: string; onClose: () => void }) {
    if (state.gate) use(state.gate)
    if (!req) return null
    return (
      <div role="dialog" aria-label="Mock quick file">
        <span>modal {req.kind} as {userId ?? 'nobody'}</span>
        <button onClick={onClose}>Mock close</button>
      </div>
    )
  }
  return { default: Modal }
})
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u-1' } } }) } }),
}))

import QuickFileProvider from '../QuickFileProvider'
import { useQuickFile } from '../use-quick-file'

const request: QuickFileRequestInput = { kind: 'movement', audience: 'admin', scope: { mode: 'admin' } }

function Trigger() {
  const { open } = useQuickFile()
  return <button onClick={() => open(request)}>File now</button>
}
const trigger = () => screen.getByRole('button', { name: 'File now' })
const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')

beforeEach(() => {
  state.gate = null
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return document.body } })
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList)
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc)
})

describe('QuickFileProvider (lazy modal)', () => {
  // Keep FIRST: the modal module is evaluated once per file, so this count is only
  // meaningful before any test has opened the modal.
  it('renders children and never fetches the modal while nothing has called open()', async () => {
    render(<QuickFileProvider><Trigger /></QuickFileProvider>)
    await act(async () => { await Promise.resolve() }) // let the eager userId fetch settle
    expect(trigger()).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(state.evaluated).toBe(0)
  })

  it('open() from the closed state shows a modal shell, then the modal with the latest props', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    render(<QuickFileProvider><Trigger /></QuickFileProvider>)
    await act(async () => { await Promise.resolve() })
    trigger().focus()
    fireEvent.click(trigger())

    const shell = screen.getByRole('dialog', { name: 'File for guard' })
    expect(shell).toHaveAttribute('aria-busy', 'true')
    expect(shell.contains(document.activeElement)).toBe(true)

    await act(async () => { gate.resolve() })
    expect(screen.queryByRole('dialog', { name: 'File for guard' })).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Mock quick file' })).toHaveTextContent('modal movement as u-1')
    expect(state.evaluated).toBe(1)
  })

  it('Escape on the shell cancels the request: no modal appears when the chunk lands, focus returns', async () => {
    const gate = deferred<void>()
    state.gate = gate.promise
    render(<QuickFileProvider><Trigger /></QuickFileProvider>)
    await act(async () => { await Promise.resolve() })
    trigger().focus()
    fireEvent.click(trigger())
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(trigger())

    await act(async () => { gate.resolve() })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes through the modal and reopens without a second fetch', async () => {
    render(<QuickFileProvider><Trigger /></QuickFileProvider>)
    await act(async () => { await Promise.resolve() })
    fireEvent.click(trigger())
    fireEvent.click(await screen.findByRole('button', { name: 'Mock close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(trigger())
    expect(screen.getByRole('dialog', { name: 'Mock quick file' })).toBeInTheDocument()
    expect(state.evaluated).toBe(1)
  })
})
