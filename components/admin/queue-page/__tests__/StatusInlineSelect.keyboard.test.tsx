/**
 * @vitest-environment jsdom
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import StatusInlineSelect from '../StatusInlineSelect'
import type { StatusTone } from '../tokens'
import { useFocusTrap } from '@/lib/use-focus-trap'

// jsdom has no layout: offsetParent is always null (use-focus-trap's visibility
// filter) and getClientRects is always empty (focus-fallback's). Stub both, the
// way the cmdk focus tests do.
const offsetDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetParent')
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })
})
afterAll(() => { if (offsetDesc) Object.defineProperty(HTMLElement.prototype, 'offsetParent', offsetDesc) })
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function () {
    return [{}] as unknown as DOMRectList
  })
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); document.body.innerHTML = '' })

// ── harness ────────────────────────────────────────────────────────────────

type Deferred = { promise: Promise<{ ok: boolean }>; resolve: () => void }
function deferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<{ ok: boolean }>((r) => { resolve = () => r({ ok: true }) })
  return { promise, resolve }
}

/** Trapped reason dialog mirroring FlagWithReasonDialog's contract. */
function TestDialog({ onCancel, onConfirm, openers }: {
  onCancel: () => void
  onConfirm: (reason?: string) => void
  openers: Array<Element | null>
}) {
  const ref = useRef<HTMLDivElement>(null)
  // Layout effects run before useFocusTrap's passive effect, so this sees the
  // same document.activeElement the trap records as the opener.
  useLayoutEffect(() => { openers.push(document.activeElement) }, [openers])
  useFocusTrap(true, ref)
  return (
    <div ref={ref} role="dialog" aria-modal="true">
      <button type="button" onClick={onCancel}>Cancel</button>
      <button type="button" onClick={() => onConfirm('because')}>Confirm</button>
    </div>
  )
}

type Controls = { setAllowed: (t: StatusTone[]) => void; setMounted: (m: boolean) => void }
type HarnessProps = {
  onTransition: () => Promise<{ ok: boolean }>
  controls: Controls
  openers: Array<Element | null>
  withFallback?: boolean
}

function Harness({ onTransition, controls, openers, withFallback = true }: HarnessProps) {
  const [allowed, setAllowed] = useState<StatusTone[]>(['approved', 'flagged', 'cancelled'])
  const [mounted, setMounted] = useState(true)
  const [dialog, setDialog] = useState<{ commit: (reason?: string) => Promise<void> } | null>(null)
  controls.setAllowed = setAllowed
  controls.setMounted = setMounted
  const select = mounted ? (
    <StatusInlineSelect
      rowId="r1"
      current="pending"
      allowedTargets={allowed}
      requiresReason={new Set<StatusTone>(['flagged'])}
      optionalReason={new Set<StatusTone>(['cancelled'])}
      onTransition={onTransition}
      onOpenReasonDialog={(_t, _o, commit) => setDialog({ commit })}
    />
  ) : null
  return (
    <>
      <main id="main-content" tabIndex={-1}>
        <button type="button">unrelated</button>
        {withFallback ? <div data-queue-focus-fallback="" tabIndex={-1}>{select}</div> : select}
        <button type="button">next control</button>
      </main>
      {dialog && (
        <TestDialog
          openers={openers}
          onCancel={() => setDialog(null)}
          onConfirm={(reason) => {
            const commit = dialog.commit
            setDialog(null)
            void commit(reason)
          }}
        />
      )}
    </>
  )
}

function setup(over: Partial<HarnessProps> = {}) {
  const d = deferred()
  const controls = {} as Controls
  const openers: Array<Element | null> = []
  const onTransition = vi.fn(() => d.promise)
  const utils = render(<Harness onTransition={onTransition} controls={controls} openers={openers} {...over} />)
  const trigger = () => document.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement
  const menu = () => screen.queryByRole('menu')
  const items = () => screen.queryAllByRole('menuitem') as HTMLElement[]
  const fallback = () => document.querySelector('[data-queue-focus-fallback]') as HTMLElement | null
  return { d, controls, openers, onTransition, trigger, menu, items, fallback, ...utils }
}

const frame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))
/** Let the transition's continuation + restoreAfterCommit's rAF run. */
async function settle() {
  await act(async () => { await frame() })
  await act(async () => { await frame() })
}
async function openWithEnter(s: ReturnType<typeof setup>) {
  s.trigger().focus()
  await userEvent.keyboard('{Enter}')
}

// ── tests ──────────────────────────────────────────────────────────────────

describe('StatusInlineSelect — keyboard', () => {
  it('1. Enter on the trigger opens the menu on the first item; ArrowUp opens on the last', async () => {
    const s = setup()
    await openWithEnter(s)
    expect(s.menu()).not.toBeNull()
    expect(document.activeElement).toBe(s.items()[0])
    await userEvent.keyboard('{Escape}')
    expect(s.menu()).toBeNull()
    s.trigger().focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(s.menu()).not.toBeNull()
    const list = s.items()
    expect(document.activeElement).toBe(list[list.length - 1])
  })

  it('2. ArrowDown / ArrowUp wrap, Home / End jump', async () => {
    const s = setup()
    await openWithEnter(s)
    const [a, b, c] = s.items()
    await userEvent.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(b)
    await userEvent.keyboard('{ArrowDown}{ArrowDown}')
    expect(document.activeElement).toBe(a) // wrapped
    await userEvent.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(c) // wrapped
    await userEvent.keyboard('{Home}')
    expect(document.activeElement).toBe(a)
    await userEvent.keyboard('{End}')
    expect(document.activeElement).toBe(c)
  })

  it('3. Escape in the menu closes it, refocuses the trigger and is not seen by the document', async () => {
    const s = setup()
    const spy = vi.fn()
    document.addEventListener('keydown', spy)
    await openWithEnter(s)
    spy.mockClear() // the Enter that opened it
    await userEvent.keyboard('{Escape}')
    expect(s.menu()).toBeNull()
    expect(document.activeElement).toBe(s.trigger())
    expect(spy).not.toHaveBeenCalled()
    document.removeEventListener('keydown', spy)
  })

  it('4. Tab in the menu closes it and returns focus to the trigger (not body)', async () => {
    const s = setup()
    await openWithEnter(s)
    await userEvent.tab()
    expect(s.menu()).toBeNull()
    expect(document.activeElement).toBe(s.trigger())
  })

  it('5. items are tabIndex -1 — the menu is not in the Tab sequence', async () => {
    const s = setup()
    await openWithEnter(s)
    for (const item of s.items()) expect(item).toHaveAttribute('tabindex', '-1')
  })

  it('5b. the menu has an accessible name and id; the trigger aria-controls it only while open', async () => {
    const s = setup()
    expect(s.trigger().hasAttribute('aria-controls')).toBe(false)
    await openWithEnter(s)
    const menu = s.menu()!
    expect(menu.getAttribute('aria-label')).toBe('Change status')
    expect(menu.id).not.toBe('')
    expect(s.trigger().getAttribute('aria-controls')).toBe(menu.id)
    expect(screen.getByRole('menu', { name: 'Change status' })).toBe(menu)
    await userEvent.keyboard('{Escape}')
    expect(s.menu()).toBeNull()
    expect(s.trigger().hasAttribute('aria-controls')).toBe(false)
  })

  it('6. a keyboard pick refocuses the trigger while pending; it is aria-disabled, not disabled, and inert', async () => {
    const s = setup()
    await openWithEnter(s)
    await userEvent.keyboard('{Enter}') // first item = approved (no reason)
    expect(s.onTransition).toHaveBeenCalledTimes(1)
    expect(s.menu()).toBeNull()
    expect(document.activeElement).toBe(s.trigger())
    expect(s.trigger()).toHaveAttribute('aria-disabled', 'true')
    expect(s.trigger()).not.toBeDisabled()
    fireEvent.click(s.trigger())
    expect(s.menu()).toBeNull()
    await act(async () => { s.d.resolve() })
    await settle()
  })

  it('7. commit resolves, row still mounted, targets unchanged → trigger focused', async () => {
    const s = setup()
    await openWithEnter(s)
    await userEvent.keyboard('{Enter}')
    await act(async () => { s.d.resolve() })
    await settle()
    expect(document.activeElement).toBe(s.trigger())
    expect(s.trigger()).not.toHaveAttribute('aria-disabled')
  })

  it('8. commit resolves and the status becomes terminal → trigger disabled, focus on the fallback container', async () => {
    const s = setup()
    await openWithEnter(s)
    await userEvent.keyboard('{Enter}')
    await act(async () => { s.controls.setAllowed([]); s.d.resolve() })
    await settle()
    expect(s.trigger()).toBeDisabled()
    expect(document.activeElement).toBe(s.fallback())
  })

  it('9. commit resolves and the row unmounts → fallback container focused; without one, #main-content', async () => {
    const s = setup()
    await openWithEnter(s)
    await userEvent.keyboard('{Enter}')
    await act(async () => { s.controls.setMounted(false); s.d.resolve() })
    await settle()
    expect(document.activeElement).toBe(s.fallback())
    cleanup()

    const s2 = setup({ withFallback: false })
    await openWithEnter(s2)
    await userEvent.keyboard('{Enter}')
    await act(async () => { s2.controls.setMounted(false); s2.d.resolve() })
    await settle()
    expect(document.activeElement).toBe(document.getElementById('main-content'))
  })

  it('10. a reason pick focuses the trigger BEFORE the dialog mounts; Cancel returns focus to it', async () => {
    const s = setup()
    await openWithEnter(s)
    await userEvent.keyboard('{ArrowDown}{Enter}') // flagged → requires a reason
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(s.openers).toEqual([s.trigger()])
    expect(s.onTransition).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(s.trigger())
  })

  it('11. a reason pick → Confirm → after the commit, the trigger is focused', async () => {
    const s = setup()
    await openWithEnter(s)
    await userEvent.keyboard('{ArrowDown}{Enter}')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(s.onTransition).toHaveBeenCalledTimes(1)
    await act(async () => { s.d.resolve() })
    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(s.trigger())
  })

  it('12. the user moves focus elsewhere before the commit settles → focus is NOT pulled back', async () => {
    const s = setup()
    s.trigger().focus()
    fireEvent.click(s.trigger()) // mouse open
    fireEvent.click(s.items()[0]) // mouse pick
    const unrelated = screen.getByRole('button', { name: 'unrelated' })
    unrelated.focus()
    await act(async () => { s.d.resolve() })
    await settle()
    expect(document.activeElement).toBe(unrelated)
  })

  it('13. a pointerdown outside closes the menu', async () => {
    const s = setup()
    await openWithEnter(s)
    expect(s.menu()).not.toBeNull()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'unrelated' }))
    expect(s.menu()).toBeNull()
  })

  it('a pointerdown inside the menu does not close it', async () => {
    const s = setup()
    await openWithEnter(s)
    fireEvent.pointerDown(s.items()[0])
    expect(s.menu()).not.toBeNull()
  })

  it('Escape with focus left on the trigger (mouse-opened) closes the menu and keeps focus there', async () => {
    const s = setup()
    s.trigger().focus()
    fireEvent.click(s.trigger())
    s.trigger().focus() // focus still (or back) on the trigger, not inside the menu
    await userEvent.keyboard('{Escape}')
    expect(s.menu()).toBeNull()
    expect(document.activeElement).toBe(s.trigger())
  })

  it('Tab with focus left on the trigger closes the menu and moves on to the next control (natural tab order)', async () => {
    const s = setup()
    s.trigger().focus()
    fireEvent.click(s.trigger())
    s.trigger().focus()
    expect(s.menu()).not.toBeNull()
    await userEvent.tab()
    expect(s.menu()).toBeNull()
    // Focus moved on by itself: neither trapped on the trigger nor dropped to <body>.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'next control' }))
  })
})
