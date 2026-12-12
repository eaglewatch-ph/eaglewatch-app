// LazyDialog: the Suspense/error shell that stands in for a dialog whose chunk is
// still loading (or failed to load). The loader is a hand-controlled deferred so
// every phase — before resolve, after Escape, after reject — is observable.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Component, useEffect, useState, type ReactNode } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { LazyDialog } from '@/components/ui/lazy-dialog'
import ChunkErrorReloader from '@/components/ChunkErrorReloader'
import { CHUNK_RELOAD_KEY } from '@/lib/chunk-error'
import { hasActiveFocusTrap } from '@/lib/use-focus-trap'

const focusSpy = vi.hoisted(() => ({ fn: null as unknown }))
vi.mock('@/lib/ui/focus-fallback', async (orig) => {
  const actual = await orig<typeof import('@/lib/ui/focus-fallback')>()
  const spy = vi.fn(actual.focusFirstAvailable)
  focusSpy.fn = spy
  return { ...actual, focusFirstAvailable: spy }
})
const focusFirstAvailableSpy = () => focusSpy.fn as unknown as ReturnType<typeof vi.fn>

const captureExceptionLazy = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ captureExceptionLazy }))

// jsdom has no layout: offsetParent is always null (use-focus-trap's visibility
// filter) and getClientRects is always empty (focus-fallback's). Stub both, the
// way the existing focus tests do.
const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')

type InnerProps = { open: boolean; label: string; onClose: () => void; restore: () => void }
let innerMounts = 0

function Inner({ open, label, onClose, restore }: InnerProps) {
  useEffect(() => { innerMounts += 1 }, [])
  if (!open) return null
  return (
    <div role="alertdialog" data-state="open" aria-label="inner dialog">
      <span>inner {label}</span>
      <button onClick={() => { onClose(); restore() }}>Inner close</button>
    </div>
  )
}

type Loader = ReturnType<typeof makeLoader>
/** A loader whose every call hands back a promise you settle by hand. */
function makeLoader(component: typeof Inner = Inner) {
  const calls: Array<{ resolve: () => void; reject: (e: unknown) => void }> = []
  const load = vi.fn(
    () => new Promise<{ default: typeof Inner }>((res, rej) => {
      calls.push({ resolve: () => res({ default: component }), reject: rej })
    }),
  )
  return { load, calls }
}

function Host({
  loader, dismissDisabled = false, ignoreKeyRepeat = false, initialOpen = false, onDismissSpy,
}: { loader: Loader; dismissDisabled?: boolean; ignoreKeyRepeat?: boolean; initialOpen?: boolean; onDismissSpy?: () => void }) {
  const [open, setOpen] = useState(initialOpen)
  const [label, setLabel] = useState('v1')
  return (
    <>
      <button onClick={() => setOpen(true)}>Open</button>
      <button onClick={() => setLabel('v2')}>Bump</button>
      <LazyDialog<InnerProps>
        open={open}
        load={loader.load}
        role="alertdialog"
        label="Test dialog"
        dismissDisabled={dismissDisabled}
        ignoreKeyRepeat={ignoreKeyRepeat}
        onDismiss={() => { onDismissSpy?.(); setOpen(false) }}
        renderProps={({ restoreFocus }) => ({
          open, label, onClose: () => setOpen(false), restore: restoreFocus,
        })}
      />
    </>
  )
}

const opener = () => screen.getByRole('button', { name: 'Open' })
const openIt = () => {
  opener().focus()
  fireEvent.click(opener())
}
const shell = () => screen.getByRole('alertdialog')
const settle = (fn: () => void) => act(async () => { fn() })

function setOnline(value: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value)
}
const chunkError = () => new Error('Failed to load chunk /_next/static/chunks/x.js')

beforeEach(() => {
  innerMounts = 0
  captureExceptionLazy.mockClear()
  focusFirstAvailableSpy().mockClear()
  sessionStorage.clear()
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return document.body } })
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(() => [{}] as unknown as DOMRectList)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc)
  else delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetParent
})

describe('LazyDialog — latch', () => {
  it('renders nothing and never calls the loader while it has never been open', () => {
    const loader = makeLoader()
    const { container } = render(<Host loader={loader} />)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(container.querySelector('[data-slot="dialog-content"]')).toBeNull()
    expect(loader.load).not.toHaveBeenCalled()
  })

  it('works when it mounts already open', async () => {
    const loader = makeLoader()
    render(<Host loader={loader} initialOpen />)
    expect(shell()).toHaveAttribute('aria-busy', 'true')
    await settle(() => loader.calls[0].resolve())
    expect(screen.getByText('inner v1')).toBeInTheDocument()
  })

  it('keeps the inner mounted across close and reopen (loaded once, reopen is instant)', async () => {
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    await settle(() => loader.calls[0].resolve())
    expect(screen.getByText('inner v1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Inner close' }))
    expect(screen.queryByText('inner v1')).toBeNull()

    fireEvent.click(opener())
    // No await: the inner is already mounted, so it shows in the same commit.
    expect(screen.getByText('inner v1')).toBeInTheDocument()
    expect(loader.load).toHaveBeenCalledTimes(1)
    expect(innerMounts).toBe(1)
  })

  it('hands the inner the latest props after a delayed load', async () => {
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    fireEvent.click(screen.getByRole('button', { name: 'Bump' }))
    await settle(() => loader.calls[0].resolve())
    expect(screen.getByText('inner v2')).toBeInTheDocument()
  })
})

describe('LazyDialog — loading shell', () => {
  it('shows a modal-marked shell before the chunk resolves, with focus inside it', () => {
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    const panel = shell()
    expect(panel).toHaveAttribute('aria-busy', 'true')
    expect(panel).toHaveAttribute('data-state', 'open')
    expect(panel).toHaveAttribute('data-slot', 'dialog-content')
    expect(panel).toHaveAttribute('aria-label', 'Test dialog')
    expect(panel).toHaveTextContent('Loading…')
    expect(panel.contains(document.activeElement)).toBe(true)
    // Registered in the focus-trap stack so CmdK / other traps see a modal.
    expect(hasActiveFocusTrap()).toBe(true)
  })

  it('uses the requested role', () => {
    const loader = makeLoader()
    function DialogHost() {
      return <LazyDialog<InnerProps> open load={loader.load} role="dialog" label="File for guard" onDismiss={() => {}}
        renderProps={() => ({ open: true, label: 'x', onClose: () => {}, restore: () => {} })} />
    }
    render(<DialogHost />)
    expect(screen.getByRole('dialog', { name: 'File for guard' })).toHaveAttribute('aria-busy', 'true')
  })

  it('makes a window-level shortcut layer treat it as an open dialog (no j/a while loading)', () => {
    const loader = makeLoader()
    const acted: string[] = []
    // Mirrors KeyboardShortcutLayer: bail while any open alertdialog exists.
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('[role="alertdialog"][data-state="open"]')) return
      acted.push(e.key)
    }
    window.addEventListener('keydown', onKey)
    try {
      render(<Host loader={loader} />)
      fireEvent.keyDown(document.body, { key: 'j' })
      expect(acted).toEqual(['j']) // control: the listener works when nothing is open
      openIt()
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'j' })
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'a' })
      expect(acted).toEqual(['j'])
    } finally {
      window.removeEventListener('keydown', onKey)
    }
  })

  it('keeps Tab / Shift+Tab inside the shell', () => {
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    const panel = shell()
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    // The panel holds focus; Cancel is the only tab stop, so Tab from it wraps to itself.
    cancel.focus()
    const tab = fireEvent.keyDown(cancel, { key: 'Tab' })
    const back = fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true })
    expect(tab).toBe(false) // preventDefault'd: focus cannot walk to the page
    expect(back).toBe(false)
    expect(panel.contains(document.activeElement)).toBe(true)
  })

  it('has a Cancel button for touch and mouse: click dismisses, restores focus, a late resolve mounts closed', async () => {
    const loader = makeLoader()
    const dismissed = vi.fn()
    render(<Host loader={loader} onDismissSpy={dismissed} />)
    openIt()
    expect(shell()).toHaveFocus() // Cancel does not steal the initial focus
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(dismissed).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(opener())
    await settle(() => loader.calls[0].resolve())
    expect(screen.queryByText('inner v1')).toBeNull()
    expect(innerMounts).toBe(1)
  })

  it('disables the shell Cancel while dismissDisabled', () => {
    const loader = makeLoader()
    const dismissed = vi.fn()
    render(<Host loader={loader} dismissDisabled onDismissSpy={dismissed} />)
    openIt()
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(cancel).toBeDisabled()
    fireEvent.click(cancel)
    expect(dismissed).not.toHaveBeenCalled()
  })

  it('sends focus that lands outside the shell back in (a delayed menu close-autofocus must not reach the page)', () => {
    const loader = makeLoader()
    render(<><button>Stray target</button><Host loader={loader} /></>)
    openIt()
    screen.getByRole('button', { name: 'Stray target' }).focus()
    expect(shell().contains(document.activeElement)).toBe(true)
    // ...and to where it was inside, not just the panel.
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    cancel.focus()
    screen.getByRole('button', { name: 'Stray target' }).focus()
    expect(document.activeElement).toBe(cancel)
  })

  it('does not fight a focus that lands once the shell is replaced by the dialog', async () => {
    const loader = makeLoader()
    render(<><button>Stray target</button><Host loader={loader} /></>)
    openIt()
    await settle(() => loader.calls[0].resolve())
    screen.getByRole('button', { name: 'Stray target' }).focus()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Stray target' }))
  })

  it('Escape during load dismisses, removes the shell at once, returns focus, and a late resolve mounts the inner closed', async () => {
    const loader = makeLoader()
    const dismissed = vi.fn()
    render(<Host loader={loader} onDismissSpy={dismissed} />)
    openIt()
    const evt = fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(evt).toBe(false) // preventDefault'd, like Radix, so defaultPrevented guards hold
    expect(dismissed).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(opener())

    await settle(() => loader.calls[0].resolve())
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.queryByText('inner v1')).toBeNull()
    expect(innerMounts).toBe(1) // mounted (closed), not a pop-up
    expect(dismissed).toHaveBeenCalledTimes(1)
  })

  it('does not dismiss on Escape while dismissDisabled', () => {
    const loader = makeLoader()
    const dismissed = vi.fn()
    render(<Host loader={loader} dismissDisabled onDismissSpy={dismissed} />)
    openIt()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(dismissed).not.toHaveBeenCalled()
    expect(shell()).toHaveAttribute('aria-busy', 'true')
  })

  it('stops listening for Escape once the shell is gone', async () => {
    const loader = makeLoader()
    const dismissed = vi.fn()
    render(<Host loader={loader} onDismissSpy={dismissed} />)
    openIt()
    await settle(() => loader.calls[0].resolve())
    // Inner is showing now; an Escape must not reach the shell's handler.
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(dismissed).not.toHaveBeenCalled()
    expect(hasActiveFocusTrap()).toBe(false)
  })

  it('exposes restoreFocus to the inner (focus returns to the opener)', async () => {
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    await settle(() => loader.calls[0].resolve())
    const innerClose = screen.getByRole('button', { name: 'Inner close' })
    innerClose.focus()
    fireEvent.click(innerClose)
    expect(document.activeElement).toBe(opener())
  })
})

describe('LazyDialog — load failure', () => {
  it('ignoreKeyRepeat: the error frame ignores a held (repeat) Escape; a fresh Escape dismisses it; without the prop a repeat dismisses', async () => {
    setOnline(true)
    const onDismiss = vi.fn()
    const loader = makeLoader()
    const { unmount } = render(<Host loader={loader} ignoreKeyRepeat onDismissSpy={onDismiss} />)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', repeat: true })
    expect(onDismiss).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(onDismiss).toHaveBeenCalledTimes(1)
    unmount()

    const onDismiss2 = vi.fn()
    const loader2 = makeLoader()
    render(<Host loader={loader2} onDismissSpy={onDismiss2} />)
    openIt()
    await settle(() => loader2.calls[0].reject(chunkError()))
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', repeat: true })
    expect(onDismiss2).toHaveBeenCalledTimes(1)
  })

  it('R6-B1 ignoreKeyRepeat: a held Enter / Space on the error frame Reload page and Cancel is default-prevented; a fresh one is not; without the prop nothing is prevented', async () => {
    setOnline(true)
    const loader = makeLoader()
    const { unmount } = render(<Host loader={loader} ignoreKeyRepeat />)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    for (const name of ['Reload page', 'Cancel']) {
      const btn = screen.getByRole('button', { name })
      // fireEvent returns false when the keydown was default-prevented (so a browser would not click the button).
      expect(fireEvent.keyDown(btn, { key: 'Enter', repeat: true })).toBe(false)
      expect(fireEvent.keyDown(btn, { key: ' ', repeat: true })).toBe(false)
      expect(fireEvent.keyDown(btn, { key: 'Enter' })).toBe(true)
      expect(fireEvent.keyDown(btn, { key: 'ArrowDown', repeat: true })).toBe(true)
    }
    unmount()

    const loader2 = makeLoader()
    render(<Host loader={loader2} />)
    openIt()
    await settle(() => loader2.calls[0].reject(chunkError()))
    expect(fireEvent.keyDown(screen.getByRole('button', { name: 'Reload page' }), { key: 'Enter', repeat: true })).toBe(true)
  })

  it('R6-B1 ignoreKeyRepeat: a held Enter / Space on the loading shell Cancel is default-prevented; a fresh one is not', async () => {
    const loader = makeLoader()
    render(<Host loader={loader} ignoreKeyRepeat />)
    openIt()
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    expect(fireEvent.keyDown(cancel, { key: 'Enter', repeat: true })).toBe(false)
    expect(fireEvent.keyDown(cancel, { key: ' ', repeat: true })).toBe(false)
    expect(fireEvent.keyDown(cancel, { key: 'Enter' })).toBe(true)
  })

  it('online, no recent reload: offers a user-initiated Reload (no automatic reload)', async () => {
    setOnline(true)
    const loader = makeLoader()
    render(<><ChunkErrorReloader /><Host loader={loader} /></>)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    expect(screen.getByText('A new version of the app is available.')).toBeInTheDocument()
    const reload = screen.getByRole('button', { name: 'Reload page' })
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    expect(document.activeElement).toBe(reload)
    // Nothing reloaded behind the user's back: the global ChunkErrorReloader
    // would have stamped this key before reloading.
    expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBeNull()
    expect(captureExceptionLazy).toHaveBeenCalledWith(
      expect.any(Error), expect.objectContaining({ level: 'info', tags: { chunk_recovery: 'reload' } }),
    )
  })

  it('Reload stamps the loop guard before reloading the page', async () => {
    setOnline(true)
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    try {
      const loader = makeLoader()
      render(<Host loader={loader} />)
      openIt()
      await settle(() => loader.calls[0].reject(chunkError()))
      fireEvent.click(screen.getByRole('button', { name: 'Reload page' }))
      expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).not.toBeNull()
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('online but a reload just happened: connection message with Reload page, no automatic reload', async () => {
    setOnline(true)
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    expect(screen.getByText("Couldn't load this. Check your connection, then reload the page.")).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reload page' }))
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(captureExceptionLazy).toHaveBeenCalledWith(
      expect.any(Error), expect.objectContaining({ level: 'info', tags: { chunk_recovery: 'connection' } }),
    )
    expect(loader.load).toHaveBeenCalledTimes(1)
  })

  it('a non-chunk failure reports as an error and offers Reload page', async () => {
    setOnline(true)
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    const boom = new Error('boom')
    await settle(() => loader.calls[0].reject(boom))
    expect(screen.getByText(/Couldn't load this/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    expect(captureExceptionLazy).toHaveBeenCalledWith(boom)
  })

  it('offline: only Cancel; the online event swaps in Reload page and does not reload by itself', async () => {
    setOnline(false)
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    try {
      const loader = makeLoader()
      render(<Host loader={loader} />)
      openIt()
      await settle(() => loader.calls[0].reject(chunkError()))
      expect(screen.getByText("You're offline. Reconnect, then reload the page to open this.")).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Reload page' })).toBeNull()

      await settle(() => { window.dispatchEvent(new Event('online')) })
      expect(screen.getByText("You're back online. Reload the page to open this.")).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
      expect(reload).not.toHaveBeenCalled()
      expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBeNull()
      expect(loader.load).toHaveBeenCalledTimes(1)

      fireEvent.click(screen.getByRole('button', { name: 'Reload page' }))
      expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).not.toBeNull()
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('offline failure, Cancel, reconnect while closed: reopening offers Reload page (not a stale offline notice)', async () => {
    setOnline(false)
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    expect(screen.queryByRole('button', { name: 'Reload page' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    setOnline(true) // the connection returns while the dialog is closed (no event is seen)
    openIt()
    expect(screen.getByText("You're back online. Reload the page to open this.")).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    expect(loader.load).toHaveBeenCalledTimes(1)
  })

  it('offline -> online -> offline while visible: Reload page appears, then goes away again', async () => {
    setOnline(false)
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    await settle(() => { window.dispatchEvent(new Event('online')) })
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    await settle(() => { window.dispatchEvent(new Event('offline')) })
    expect(screen.queryByRole('button', { name: 'Reload page' })).toBeNull()
    expect(screen.getByText("You're offline. Reconnect, then reload the page to open this.")).toBeInTheDocument()
  })

  it('connected while visible, then close and reopen: still Reload page', async () => {
    setOnline(false)
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    setOnline(true)
    await settle(() => { window.dispatchEvent(new Event('online')) })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    openIt()
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
  })

  it('online failure, then the connection drops while visible: offline notice with Cancel only; back online restores its own message and Reload page', async () => {
    setOnline(true)
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    expect(screen.getByText('A new version of the app is available.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload page' })).toHaveFocus()

    setOnline(false)
    await settle(() => { window.dispatchEvent(new Event('offline')) })
    expect(screen.getByText("You're offline. Reconnect, then reload the page to open this.")).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reload page' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus() // not stranded on <body>

    setOnline(true)
    await settle(() => { window.dispatchEvent(new Event('online')) })
    expect(screen.getByText('A new version of the app is available.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
  })

  it('online failure, Cancel, connection lost while closed: reopening shows the offline notice, Cancel only', async () => {
    setOnline(true)
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now())) // 'connection' action
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    setOnline(false)
    openIt()
    expect(screen.getByText("You're offline. Reconnect, then reload the page to open this.")).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Reload page' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
  })

  it('Tab cycles inside the error UI', async () => {
    setOnline(true)
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    const reloadBtn = screen.getByRole('button', { name: 'Reload page' })
    const cancel = screen.getByRole('button', { name: 'Cancel' })
    // DOM order is Cancel, Reload page (the primary action is focused first).
    expect(document.activeElement).toBe(reloadBtn)
    fireEvent.keyDown(reloadBtn, { key: 'Tab' })
    expect(document.activeElement).toBe(cancel)
    fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(reloadBtn)
  })

  it('Cancel dismisses the error UI and returns focus; reopening shows it again at once, without loading', async () => {
    setOnline(true)
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
    const loader = makeLoader()
    const dismissed = vi.fn()
    render(<Host loader={loader} onDismissSpy={dismissed} />)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(dismissed).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(document.activeElement).toBe(opener())

    openIt()
    // Same commit as the click: no shell, no new load.
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    expect(screen.queryByText('Loading…')).toBeNull()
    expect(loader.load).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(dismissed).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('a failure that lands while closed shows the error frame on the next open, without loading', async () => {
    setOnline(true)
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await settle(() => loader.calls[0].reject(chunkError()))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    openIt()
    expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
    expect(loader.load).toHaveBeenCalledTimes(1)
  })

  it('a late reject or online event after Cancel opens nothing and loads nothing', async () => {
    setOnline(false)
    const loader = makeLoader()
    const dismissed = vi.fn()
    render(<Host loader={loader} onDismissSpy={dismissed} />)
    openIt()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await settle(() => loader.calls[0].reject(chunkError()))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await settle(() => { window.dispatchEvent(new Event('online')) })
    expect(loader.load).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    // Still reported (it is a real connectivity signal), just never shown.
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
  })

  it('never lets the failure reach an outer error boundary', async () => {
    class Outer extends Component<{ children: ReactNode }, { crashed: boolean }> {
      state = { crashed: false }
      static getDerivedStateFromError() { return { crashed: true } }
      render() { return this.state.crashed ? <p>outer crashed</p> : this.props.children }
    }
    function Sibling() {
      const [text, setText] = useState('')
      return <input aria-label="sibling" value={text} onChange={(e) => setText(e.target.value)} />
    }
    setOnline(true)
    const loader = makeLoader()
    render(<Outer><Sibling /><Host loader={loader} /></Outer>)
    fireEvent.change(screen.getByLabelText('sibling'), { target: { value: 'typed' } })
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    expect(screen.queryByText('outer crashed')).toBeNull()
    expect(screen.getByLabelText('sibling')).toHaveValue('typed')
    expect(screen.getByRole('button', { name: /Reload page/ })).toBeInTheDocument()
  })
})

describe('LazyDialog — placement, ownership and focus', () => {
  it('portals the shell to <body> with pointer-events:auto (an outer Radix modal sets none on body)', () => {
    const loader = makeLoader()
    const { container } = render(<Host loader={loader} />)
    openIt()
    expect(container.contains(shell())).toBe(false)
    const root = shell().parentElement!
    expect(root.parentElement).toBe(document.body)
    expect(root.style.pointerEvents).toBe('auto')
  })

  it('a caller inside <tbody> gets no DOM-nesting warning (shell and error UI are portalled)', async () => {
    setOnline(true)
    const errors = vi.mocked(console.error)
    errors.mockClear()
    const loader = makeLoader()
    render(
      <table>
        <tbody>
          <LazyDialog<InnerProps> open load={loader.load} role="alertdialog" label="In a table" onDismiss={() => {}}
            renderProps={() => ({ open: true, label: 'x', onClose: () => {}, restore: () => {} })} />
        </tbody>
      </table>,
    )
    expect(shell()).toBeInTheDocument()
    await settle(() => loader.calls[0].reject(chunkError()))
    expect(screen.getByRole('button', { name: /Reload page/ })).toBeInTheDocument()
    const nesting = errors.mock.calls.filter((c) => /cannot be a child|validateDOMNesting|hydration/i.test(String(c[0]) + String(c[1] ?? '')))
    expect(nesting).toEqual([])
  })

  it('Escape listener is attached once per shell, not on every parent re-render', () => {
    const loader = makeLoader()
    const add = vi.spyOn(window, 'addEventListener')
    render(<Host loader={loader} />)
    openIt()
    for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole('button', { name: 'Bump' }))
    const escapeListeners = add.mock.calls.filter((c) => c[0] === 'keydown' && c[2] === true)
    expect(escapeListeners).toHaveLength(1)
  })

  it('focus goes shell -> error UI without a commit showing neither, ending on the primary action', async () => {
    setOnline(true)
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    // Watch the DOM for any moment the page has no dialog frame at all.
    const seen: boolean[] = []
    const observer = new MutationObserver(() => seen.push(!!screen.queryByRole('alertdialog')))
    observer.observe(document.body, { childList: true, subtree: true })
    await settle(() => loader.calls[0].reject(chunkError()))
    await Promise.resolve() // let the observer's microtask run
    observer.disconnect()
    expect(seen.includes(false)).toBe(false)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reload page' }))
  })

  it('records the menu trigger, not the menu item, as the opener', () => {
    const loader = makeLoader()
    function MenuHost() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button aria-haspopup="menu" aria-expanded="true" aria-controls="menu-1">Menu trigger</button>
          {/* Radix unmounts the menu (and the chosen item) when an item is selected. */}
          {!open && (
            <div role="menu" id="menu-1">
              <button role="menuitem" onClick={() => setOpen(true)}>Delete item</button>
            </div>
          )}
          <LazyDialog<InnerProps> open={open} load={loader.load} role="alertdialog" label="From a menu"
            onDismiss={() => setOpen(false)}
            renderProps={() => ({ open, label: 'x', onClose: () => setOpen(false), restore: () => {} })} />
        </>
      )
    }
    render(<MenuHost />)
    const item = screen.getByRole('menuitem', { name: 'Delete item' })
    item.focus()
    fireEvent.click(item)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    const trigger = screen.getByRole('button', { name: 'Menu trigger' })
    expect(focusFirstAvailableSpy()).toHaveBeenLastCalledWith([trigger])
    expect(document.activeElement).toBe(trigger)
  })

  it('returnFocusTo overrides the captured opener for shell Escape', () => {
    const loader = makeLoader()
    function Owner() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button onClick={() => setOpen(true)}>Open</button>
          <button>Owner target</button>
          <LazyDialog<InnerProps> open={open} load={loader.load} role="dialog" label="Owned"
            onDismiss={() => setOpen(false)}
            returnFocusTo={() => screen.getByRole('button', { name: 'Owner target' })}
            renderProps={() => ({ open, label: 'x', onClose: () => setOpen(false), restore: () => {} })} />
        </>
      )
    }
    render(<Owner />)
    opener().focus()
    fireEvent.click(opener())
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    // (The shell's focus trap then puts focus back on the element that opened it; the
    // owner's target is what restoreFocus asks for.)
    expect(focusFirstAvailableSpy()).toHaveBeenCalledWith([screen.getByRole('button', { name: 'Owner target' })])
  })

  it('a shell closed by its owner (not Escape/Cancel) still returns focus to the opener', () => {
    const loader = makeLoader()
    function Owner() {
      const [open, setOpen] = useState(false)
      return (
        <>
          <button onClick={() => setOpen(true)}>Open</button>
          <button onClick={() => setOpen(false)}>Force close</button>
          <LazyDialog<InnerProps> open={open} load={loader.load} role="dialog" label="Owned"
            onDismiss={() => setOpen(false)}
            renderProps={() => ({ open, label: 'x', onClose: () => setOpen(false), restore: () => {} })} />
        </>
      )
    }
    render(<Owner />)
    opener().focus()
    fireEvent.click(opener())
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Force close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(opener())
  })

  it('a shell replaced by a dialog that autofocuses a field leaves focus on that field', async () => {
    function FieldInner({ open }: InnerProps) {
      return open ? <div role="alertdialog" data-state="open" aria-label="field dialog"><input aria-label="First field" autoFocus /></div> : null
    }
    const loader = makeLoader(FieldInner)
    render(<Host loader={loader} />)
    openIt()
    await settle(() => loader.calls[0].resolve())
    expect(screen.getByLabelText('First field')).toHaveFocus()
  })

  it('Escape on the shell asks focus-fallback to restore the opener', () => {
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(focusFirstAvailableSpy()).toHaveBeenCalledWith([opener()])
  })

  it('Cancel on the error UI asks focus-fallback to restore the opener', async () => {
    setOnline(true)
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
    const loader = makeLoader()
    render(<Host loader={loader} />)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    focusFirstAvailableSpy().mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(focusFirstAvailableSpy()).toHaveBeenCalledWith([opener()])
  })

  it('only owns LOAD failures: an inner that throws while rendering reaches the outer boundary', async () => {
    function Bomb(): never { throw new Error('inner render boom') }
    class Outer extends Component<{ children: ReactNode }, { crashed: boolean }> {
      state = { crashed: false }
      static getDerivedStateFromError() { return { crashed: true } }
      render() { return this.state.crashed ? <p>outer crashed</p> : this.props.children }
    }
    setOnline(true)
    const loader = makeLoader(Bomb as unknown as typeof Inner)
    render(<Outer><Host loader={loader} /></Outer>)
    openIt()
    await settle(() => loader.calls[0].resolve())
    expect(screen.getByText('outer crashed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Reload page/ })).toBeNull()
    expect(captureExceptionLazy).not.toHaveBeenCalled()
  })

  it('a load failure alone triggers no global reload (React.lazy consumes the rejection)', async () => {
    setOnline(true)
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    const unhandled = vi.fn()
    window.addEventListener('unhandledrejection', unhandled)
    try {
      const loader = makeLoader()
      render(<><ChunkErrorReloader /><Host loader={loader} /></>)
      openIt()
      await settle(() => loader.calls[0].reject(chunkError()))
      await settle(() => { /* flush microtasks / any deferred rejection event */ })
      expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
      expect(unhandled).not.toHaveBeenCalled()
      expect(reload).not.toHaveBeenCalled()
      expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBeNull()
    } finally {
      window.removeEventListener('unhandledrejection', unhandled)
      vi.unstubAllGlobals()
    }
  })

  // DOCUMENTS current behaviour, not a goal: ChunkErrorReloader is global and
  // reloads on ANY window-level chunk error, including one raised while this
  // dialog's own error UI is showing. A real dialog failure never reaches it (see
  // above), so this only happens when some OTHER chunk fails at the same time.
  it('a separate global chunk error event still triggers ChunkErrorReloader (it does not defer to the dialog)', async () => {
    setOnline(true)
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    try {
      const loader = makeLoader()
      render(<><ChunkErrorReloader /><Host loader={loader} /></>)
      openIt()
      await settle(() => loader.calls[0].reject(chunkError()))
      expect(screen.getByRole('button', { name: 'Reload page' })).toBeInTheDocument()
      await settle(() => {
        window.dispatchEvent(new ErrorEvent('error', { message: 'Failed to load chunk /_next/static/chunks/other.js' }))
      })
      expect(reload).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('LazyDialog — focus return mechanics', () => {
  /** Counts 'focus' events on an element from now on. */
  function countFocus(el: HTMLElement) {
    const fn = vi.fn()
    el.addEventListener('focus', fn)
    return fn
  }

  it('Escape on the shell focuses the opener exactly once (no bounce off the containment)', () => {
    const loader = makeLoader()
    render(<><main id="main-content" tabIndex={-1} /><Host loader={loader} /></>)
    openIt()
    const onOpener = countFocus(opener())
    const onMain = countFocus(document.getElementById('main-content')!)
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(onOpener).toHaveBeenCalledTimes(1)
    expect(onMain).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(opener())
  })

  it('the shell Cancel button focuses the opener exactly once', () => {
    const loader = makeLoader()
    render(<><main id="main-content" tabIndex={-1} /><Host loader={loader} /></>)
    openIt()
    const onOpener = countFocus(opener())
    const onMain = countFocus(document.getElementById('main-content')!)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onOpener).toHaveBeenCalledTimes(1)
    expect(onMain).not.toHaveBeenCalled()
  })

  it('Cancel and Escape on the error frame focus the opener exactly once', async () => {
    setOnline(true)
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
    const loader = makeLoader()
    render(<><main id="main-content" tabIndex={-1} /><Host loader={loader} /></>)
    openIt()
    await settle(() => loader.calls[0].reject(chunkError()))
    let onOpener = countFocus(opener())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onOpener).toHaveBeenCalledTimes(1)

    openIt()
    onOpener = countFocus(opener())
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(onOpener).toHaveBeenCalledTimes(1)
  })

  it('an opener that is hidden by close time falls back to #main-content', () => {
    const loader = makeLoader()
    render(<><main id="main-content" tabIndex={-1} /><Host loader={loader} /></>)
    openIt()
    const hiddenOpener = opener()
    vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
      return (this === hiddenOpener ? [] : [{}]) as unknown as DOMRectList
    })
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(document.activeElement).toBe(document.getElementById('main-content'))
  })

  it('an opener that became disabled by close time falls back to #main-content', () => {
    const loader = makeLoader()
    render(<><main id="main-content" tabIndex={-1} /><Host loader={loader} /></>)
    openIt()
    ;(opener() as HTMLButtonElement).disabled = true
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(document.activeElement).toBe(document.getElementById('main-content'))
  })
})
