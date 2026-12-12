import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, Suspense, use, type ReactNode } from 'react'
import { hydrateRoot, type Root } from 'react-dom/client'
import { renderToReadableStream } from 'react-dom/server.browser'
import { ShortcutsProvider, useShortcutSection } from '@/components/shortcuts/ShortcutsContext'
import { BreadcrumbProvider, SetBreadcrumbs } from '@/components/nav/breadcrumbs/BreadcrumbContext'
import { CmdKProvider } from '@/components/cmdk/CmdKProvider'
import { TodayProvider } from '@/lib/datetime/today-context'
import { writeRecent } from '@/lib/cmdk/recents'
import { DashboardRealtimeProvider } from '@/lib/hooks/useDashboardRealtime'

// The admin realtime channel connects straight away, as it does on a fast page.
vi.mock('@/lib/supabase/client', () => {
  const channel = { on: () => channel, subscribe: (cb: (status: string) => void) => { cb('SUBSCRIBED'); return channel } }
  return {
    createClient: () => ({
      auth: { getSession: async () => ({ data: { session: null } }), getUser: async () => ({ data: { user: null } }) },
      realtime: { setAuth: async () => {} },
      channel: () => channel,
      removeChannel: () => {},
    }),
  }
})

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/x',
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}))

// Every provider in app/dashboard/layout.tsx wraps the page, and the page
// streams: the first HTML carries a placeholder (<!--$?--><template id="B:0">)
// for each part still loading on the server. While one is still waiting, a
// context change from a provider above it makes React give up on hydrating it
// and render it on the client — then the server's copy arrives and stays
// parked in <div hidden id="S:0">, so every id in it exists twice (e2e:
// "resolved to 2 elements"). So mounting a layout provider — including what
// it does in its mount effects — must leave a waiting boundary alone.

const never = new Promise<never>(() => {})
function StillStreaming(): ReactNode {
  return use(never)
}

// Host elements around the provider and between it and the boundary, as in
// the real layout. Both matter: a bare provider at the root holds Fizz's
// first flush back, and React leaves a boundary that is the provider's
// DIRECT child alone — the test would pass against the bug.
function page(provider: (children: ReactNode) => ReactNode) {
  return (
    <main>
      {provider(
        <div>
          <Suspense fallback={<p>Loading…</p>}>
            <StillStreaming />
          </Suspense>
        </div>,
      )}
    </main>
  )
}

/** The shell the server flushes first: everything but the waiting boundary. */
async function shellHtml(tree: ReactNode): Promise<string> {
  const stream = await renderToReadableStream(tree, { onError: () => {} })
  const reader = stream.getReader()
  const { value } = await reader.read()
  void reader.cancel() // the boundary never finishes; awaiting this would hang
  return new TextDecoder().decode(value)
}

let root: Root | null = null
beforeEach(() => {
  // Mid-stream: React only waits on a pending boundary while the document is
  // still loading; once it has loaded, nothing more can arrive for it.
  Object.defineProperty(document, 'readyState', { configurable: true, get: () => 'loading' })
})
afterEach(async () => {
  await act(async () => { root?.unmount() })
  root = null
  document.body.innerHTML = ''
  localStorage.clear()
  delete (document as { readyState?: unknown }).readyState
})

async function hydrate(tree: ReactNode): Promise<HTMLElement> {
  const container = document.createElement('div')
  container.innerHTML = await shellHtml(tree)
  document.body.appendChild(container)
  expect(container.querySelector('template[id^="B:"]')).not.toBeNull()
  await act(async () => {
    root = hydrateRoot(container, tree)
  })
  // Let mount effects, their state updates and any microtask follow-ups run.
  await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  return container
}

function ShortcutRegistrant() {
  useShortcutSection({ title: 'This list', items: [{ keys: ['j'], label: 'Next row' }] })
  return null
}

const CRUMBS = [{ label: 'Module' }, { label: 'Lesson' }]

describe('a layout provider mounting leaves a still-streaming boundary to the server', () => {
  it('ShortcutsProvider, with the page registering a section', async () => {
    const c = await hydrate(page((children) => (
      <ShortcutsProvider><ShortcutRegistrant />{children}</ShortcutsProvider>
    )))
    expect(c.querySelector('template[id^="B:"]')).not.toBeNull()
  })

  it('BreadcrumbProvider, with the page setting its crumbs', async () => {
    const c = await hydrate(page((children) => (
      <BreadcrumbProvider><SetBreadcrumbs items={CRUMBS} />{children}</BreadcrumbProvider>
    )))
    expect(c.querySelector('template[id^="B:"]')).not.toBeNull()
  })

  it('CmdKProvider, with recents stored on this device', async () => {
    writeRecent('u1', { kind: 'command', id: 'help.shortcuts', timestamp: 1 })
    const c = await hydrate(page((children) => (
      <CmdKProvider userId="u1" entitySearch={false} pages={[]}
        commands={[{ id: 'help.shortcuts', label: 'Keyboard shortcuts', kind: 'universal' }]}>
        {children}
      </CmdKProvider>
    )))
    expect(c.querySelector('template[id^="B:"]')).not.toBeNull()
  })

  it('DashboardRealtimeProvider, its channel connecting on mount', async () => {
    const c = await hydrate(page((children) => (
      <DashboardRealtimeProvider userId="u1">{children}</DashboardRealtimeProvider>
    )))
    expect(c.querySelector('template[id^="B:"]')).not.toBeNull()
  })

  it('TodayProvider, measuring the clock offset on mount', async () => {
    const c = await hydrate(page((children) => (
      <TodayProvider today="2026-10-08" nowMs={Date.now()}>{children}</TodayProvider>
    )))
    expect(c.querySelector('template[id^="B:"]')).not.toBeNull()
  })
})
