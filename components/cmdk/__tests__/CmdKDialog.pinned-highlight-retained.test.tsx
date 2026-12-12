/**
 * @vitest-environment jsdom
 *
 * Variant: the dialog content stays MOUNTED across close/reopen, as Radix keeps
 * it through the exit animation — a quick reopen keeps the query and results.
 * The Pinned group claims the highlight when it arrives late: on a first open
 * cmdk highlights its first row before getPinnedDetachments resolves, and the
 * group then renders ABOVE that row. CmdKDialog moves the highlight to the
 * first pin — but only if the person has not moved it (keys / mouse) or typed.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

type Site = { id: string; name: string; city: string | null; area: string | null; client_name: string | null }
const site = (id: string, over: Partial<Site> = {}): Site =>
  ({ id, name: `Site ${id}`, city: null, area: null, client_name: null, ...over })

const m = vi.hoisted(() => ({
  get: vi.fn(),
  unpin: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  pathname: '/dashboard',
  router: {} as { push: unknown; refresh: unknown },
}))
m.router = { push: m.push, refresh: m.refresh }
vi.mock('next/navigation', () => ({ useRouter: () => m.router, usePathname: () => m.pathname, useSearchParams: () => new URLSearchParams() }))
vi.mock('@/components/nav/FavouritesProvider', () => ({ useOptionalFavourites: () => null }))
vi.mock('../useCommandActions', () => ({ useCommandActions: () => ({}), useCommandAvailable: () => () => true }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: vi.fn(async () => []) }))
vi.mock('@/lib/detachment-search', () => ({ searchDetachments: vi.fn(async () => []) }))
vi.mock('@/lib/dashboard/actions/my-sites', () => ({ getPinnedDetachments: m.get, unpinDetachment: m.unpin }))
vi.mock('@/components/ui/dialog', () => ({
  // Never unmounts: models a reopen that lands during the exit animation.
  Dialog: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }))

import { CmdKProvider, useCmdK } from '../CmdKProvider'
import { CmdKDialog } from '../CmdKDialog'
import { MobileNavProvider } from '@/components/nav/MobileNavContext'
import { ShortcutsProvider } from '@/components/shortcuts/ShortcutsContext'
import { writeRecent } from '@/lib/cmdk/recents'

// Two rows match "cl", so a highlight can sit on the SECOND result.
const PAGES = [
  { href: '/dashboard/admin/clients', label: 'Clients', sectionKey: null },
  { href: '/dashboard/admin/clients/contracts', label: 'Client contracts', sectionKey: null },
]
const HINT = 'Press Command or Control plus Backspace to unpin.'

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

let ctx: ReturnType<typeof useCmdK>
function Capture() { ctx = useCmdK(); return null }

function ui(entitySearch = true) {
  return (
    <ShortcutsProvider>
      <MobileNavProvider>
        <CmdKProvider userId="u1" entitySearch={entitySearch} pages={PAGES} commands={[]}>
          <Capture />
          <CmdKDialog />
        </CmdKProvider>
      </MobileNavProvider>
    </ShortcutsProvider>
  )
}

const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
beforeAll(() => {
  // use-focus-trap filters on offsetParent; jsdom has no layout.
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc) })

/** What unpinDetachment resolves with: the server's remaining list. */
let serverPins: string[]
let gate: ReturnType<typeof deferred<void>>
beforeEach(() => {
  gate = deferred<void>()
  Element.prototype.scrollIntoView = vi.fn()
  localStorage.clear()
  m.push.mockReset()
  m.refresh.mockReset()
  m.pathname = '/dashboard'
  serverPins = ['d1', 'd2']
  // The pins arrive only when the test releases them.
  m.get.mockReset().mockImplementation(async () => { await gate.promise; return serverPins.map((id) => site(id)) })
  m.unpin.mockReset().mockImplementation(async (id: string) => {
    serverPins = serverPins.filter((p) => p !== id)
    return { ok: true, pinned: serverPins }
  })
})
afterEach(() => { cleanup(); document.body.innerHTML = '' })

async function openPalette(entitySearch = true) {
  render(ui(entitySearch))
  await act(async () => { ctx.setOpen(true) })
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
}

const input = () => document.querySelector<HTMLInputElement>('[cmdk-input]')!
const selectedRow = () => document.querySelector<HTMLElement>('[cmdk-item][data-selected="true"]')
const selectedValue = () => selectedRow()?.getAttribute('data-value') ?? null

const down = () => fireEvent.keyDown(input(), { key: 'ArrowDown' })
const up = () => fireEvent.keyDown(input(), { key: 'ArrowUp' })
const order = () => Array.from(document.querySelectorAll('[cmdk-item]')).map((e) => e.getAttribute('data-value')!)

/** Typing without a pointer (userEvent.type clicks first, which counts as a mouse move). */
const typeOnly = (value: string) => fireEvent.change(input(), { target: { value } })

const pinsArrive = async () => {
  await act(async () => { gate.resolve(); await Promise.resolve(); await Promise.resolve() })
  await waitFor(() => expect(document.querySelector('[data-pin-id="d1"]')).not.toBeNull())
}

describe('quick reopen with a retained query', () => {
  it('does not move the highlight onto a search result when the pins arrive', async () => {
    await openPalette()
    typeOnly('cl')
    await act(async () => { await Promise.resolve() })
    down() // highlight a result in THIS session…
    await act(async () => { ctx.setOpen(false) })
    await act(async () => { ctx.setOpen(true) }) // flags reset; query, results and highlight kept
    expect(input().value).toBe('cl')
    const before = selectedValue()
    expect(before).toBe(order()[1]) // the second result, not the first
    await act(async () => { gate.resolve(); await Promise.resolve(); await Promise.resolve() })
    expect(selectedValue()).toBe(before) // …and it stays there
  })
})
