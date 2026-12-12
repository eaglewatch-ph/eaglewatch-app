/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'

const m = vi.hoisted(() => ({ save: vi.fn(), toastError: vi.fn() }))
vi.mock('@/lib/settings/single-key-shortcuts-actions', () => ({ saveSingleKeyShortcuts: m.save }))
vi.mock('sonner', () => ({ toast: { error: m.toastError } }))

import { ShortcutsProvider, useShortcutSection } from '../ShortcutsContext'
import {
  SingleKeyShortcutsProvider, useSetSingleKeyShortcuts, useSingleKeyShortcutsEnabled,
} from '../SingleKeyShortcuts'
import SingleKeyToggle from '../SingleKeyToggle'
import PageShortcutsChip from '../PageShortcutsChip'
import KeyboardShortcutLayer from '@/components/admin/queue-page/KeyboardShortcutLayer'
import KeyboardSection from '@/app/dashboard/settings/KeyboardSection'

beforeEach(() => { m.save.mockReset().mockResolvedValue({ ok: true }); m.toastError.mockReset() })
afterEach(() => cleanup())

function Page() {
  useShortcutSection({
    title: 'This list',
    items: [
      { keys: ['j', 'k', '↓', '↑'], label: 'Next / previous item' },
      { keys: ['Enter'], label: 'Open the highlighted item' },
      { keys: ['a'], label: 'Acknowledge the highlighted item' },
    ],
  })
  return null
}
function GlobalSearch() {
  useShortcutSection({ title: 'Search', order: 90, scope: 'global', items: [{ keys: ['⌘ K'], label: 'Search pages' }] })
  return null
}
function Probe() {
  const on = useSingleKeyShortcutsEnabled()
  const set = useSetSingleKeyShortcuts()
  return <button onClick={() => set(!on)}>{on ? 'on' : 'off'}</button>
}
const app = (enabled: boolean, ui: React.ReactNode = <Page />) => (
  <SingleKeyShortcutsProvider ownerId="u1" persist initialEnabled={enabled}>
    <ShortcutsProvider>{ui}</ShortcutsProvider>
  </SingleKeyShortcutsProvider>
)
const openHelp = () => { fireEvent.keyDown(window, { key: '?', shiftKey: true }); return screen.getByRole('dialog', { name: 'Keyboard shortcuts' }) }

describe('help screen groups', () => {
  it('splits into "On this page" (page sections, in order) and "Everywhere" (global + Anywhere)', () => {
    render(app(true, <><GlobalSearch /><Page /></>))
    const dialog = openHelp()
    const groups = [...dialog.querySelectorAll('h4')].map((h) => h.textContent)
    expect(groups).toEqual(['On this page', 'Everywhere'])
    const [page, everywhere] = [...dialog.querySelectorAll('h4')].map((h) => h.parentElement!)
    expect(page.textContent).toContain('This list')
    expect(page.textContent).not.toContain('Search pages')
    expect([...everywhere.querySelectorAll('h5')].map((h) => h.textContent)).toEqual(['Search', 'Anywhere'])
  })

  it('shows only "Everywhere" when the page registers nothing', () => {
    render(app(true, <GlobalSearch />))
    const dialog = openHelp()
    expect([...dialog.querySelectorAll('h4')].map((h) => h.textContent)).toEqual(['Everywhere'])
  })

  it('keeps page sections in their order', () => {
    function Late() { useShortcutSection({ title: 'Late', order: 20, items: [{ keys: ['z'], label: 'zed' }] }); return null }
    function Early() { useShortcutSection({ title: 'Early', order: 5, items: [{ keys: ['y'], label: 'why' }] }); return null }
    render(app(true, <><Late /><Page /><Early /></>))
    const page = openHelp().querySelector('h4')!.parentElement!
    expect([...page.querySelectorAll('h5')].map((h) => h.textContent)).toEqual(['Early', 'This list', 'Late'])
  })
})

describe('help screen with single-key shortcuts off', () => {
  it('on: nothing is marked off and no explanation line is shown', () => {
    render(app(true))
    const dialog = openHelp()
    expect(dialog.textContent).not.toContain('(off)')
    expect(dialog.textContent).not.toContain('Single-key shortcuts are off')
  })

  it('off: character-key items are marked (off), arrows / Enter / Esc are not, and a line explains', () => {
    // '?' is a character key, so open help from the (always-live) chip instead.
    render(app(false, <><Page /><PageShortcutsChip /></>))
    fireEvent.click(screen.getByRole('button', { name: 'Keyboard shortcuts for this page' }))
    const dialog = screen.getByRole('dialog', { name: 'Keyboard shortcuts' })
    expect(dialog.textContent).toContain('Single-key shortcuts are off')
    const items = [...dialog.querySelectorAll('li')]
    const li = (label: string) => items.find((i) => i.textContent!.includes(label))!
    expect(li('Acknowledge').textContent).toContain('(off)')
    expect(li('Show this list').textContent).toContain('(off)')
    // Enter and Esc stay live.
    expect(li('Open the highlighted').textContent).not.toContain('(off)')
    expect(li('Close a dialog').textContent).not.toContain('(off)')
    // Mixed item: j / k struck through, ↓ / ↑ live, no whole-item "(off)".
    const mixed = li('Next / previous item')
    expect(mixed.textContent).not.toMatch(/\(off\)\s*$/) // not marked as a whole item
    const kbds = [...mixed.querySelectorAll('kbd')]
    expect(kbds.map((k) => [k.textContent, k.className.includes('line-through')])).toEqual([
      ['j', true], ['k', true], ['↓', false], ['↑', false],
    ])
    expect(mixed.querySelectorAll('.sr-only')).toHaveLength(2)
  })
})

describe('? key', () => {
  it('opens help while single-key shortcuts are on', () => {
    render(app(true))
    expect(openHelp()).toBeTruthy()
  })

  it('does nothing when they are off; the breadcrumb chip still opens help and drops its ? hint', () => {
    render(app(false, <><Page /><PageShortcutsChip /></>))
    fireEvent.keyDown(window, { key: '?', shiftKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()
    const chip = screen.getByRole('button', { name: 'Keyboard shortcuts for this page' })
    expect(chip.hasAttribute('aria-keyshortcuts')).toBe(false)
    fireEvent.click(chip)
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeTruthy()
  })

  it('a second ? closes help again even after the focus trap has moved focus into the dialog', async () => {
    // jsdom has no layout (offsetParent is always null), which hides every element from the
    // focus trap; give it one so the trap picks the first focusable like a browser does.
    const op = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent")
    Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get() { return this.parentElement } })
    try {
    render(app(true))
    openHelp()
    // Let the focus trap's effect run, then press ? where focus really is (not on window).
    await act(async () => {})
    const close = screen.getByRole('button', { name: 'Close' })
    expect(document.activeElement).not.toBe(screen.getByRole('switch', { name: /Single-key shortcuts/ }))
    expect(document.activeElement).toBe(close)
    fireEvent.keyDown(document.activeElement!, { key: '?', shiftKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()
    } finally {
      if (op) Object.defineProperty(HTMLElement.prototype, "offsetParent", op)
      else delete (HTMLElement.prototype as { offsetParent?: unknown }).offsetParent
    }
  })

  it('stops opening help the moment the switch is turned off', () => {
    render(app(true, <><Page /><Probe /></>))
    fireEvent.click(screen.getByRole('button', { name: 'on' }))
    fireEvent.keyDown(window, { key: '?', shiftKey: true })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('the switch', () => {
  it('is a labelled, keyboard-operable switch on the help screen and saves optimistically', async () => {
    render(app(true))
    const dialog = openHelp()
    const sw = screen.getByRole('switch', { name: /Single-key shortcuts/ }) as HTMLInputElement
    expect(dialog.contains(sw)).toBe(true)
    expect(sw.checked).toBe(true)
    fireEvent.click(sw)
    expect(sw.checked).toBe(false)
    expect(m.save).toHaveBeenCalledWith('u1', false)
    expect(dialog.textContent).toContain('Single-key shortcuts are off')
    fireEvent.click(sw)
    expect(m.save).toHaveBeenLastCalledWith('u1', true)
    expect(sw.checked).toBe(true)
  })

  it('rolls back and shows an error toast when the save is refused', async () => {
    m.save.mockResolvedValue({ error: 'Could not save the shortcut setting' })
    render(app(true))
    openHelp()
    const sw = screen.getByRole('switch') as HTMLInputElement
    fireEvent.click(sw)
    expect(sw.checked).toBe(false)
    await waitFor(() => expect(sw.checked).toBe(true))
    expect(m.toastError).toHaveBeenCalledTimes(1)
  })

  it('rolls back too when the action rejects (a deploy moved on under the tab)', async () => {
    m.save.mockRejectedValue(new Error('Failed to find Server Action'))
    render(app(true))
    openHelp()
    const sw = screen.getByRole('switch') as HTMLInputElement
    fireEvent.click(sw)
    await waitFor(() => expect(sw.checked).toBe(true))
    expect(m.toastError).toHaveBeenCalledTimes(1)
  })

  it('a slow earlier failure does not undo a later change', async () => {
    let failFirst!: (v: { error: string }) => void
    m.save.mockImplementationOnce(() => new Promise((r) => { failFirst = r }))
    render(<SingleKeyShortcutsProvider ownerId="u1" persist initialEnabled><Probe /></SingleKeyShortcutsProvider>)
    fireEvent.click(screen.getByRole('button')) // off (pending)
    m.save.mockResolvedValue({ ok: true })
    fireEvent.click(screen.getByRole('button')) // on again
    await act(async () => { failFirst({ error: 'x' }) })
    expect(screen.getByRole('button').textContent).toBe('on')
    expect(m.toastError).not.toHaveBeenCalled()
  })

  it('rolls back to the last CONFIRMED value, never to an unsaved one (off → on → off, both fail)', async () => {
    const fails: Array<(v: { error: string }) => void> = []
    m.save.mockImplementation(() => new Promise((r) => { fails.push(r) }))
    render(<SingleKeyShortcutsProvider ownerId="u1" persist initialEnabled={false}><Probe /></SingleKeyShortcutsProvider>)
    fireEvent.click(screen.getByRole('button')) // on (pending)
    fireEvent.click(screen.getByRole('button')) // off again (pending)
    await act(async () => { fails[0]({ error: 'x' }); fails[1]({ error: 'x' }) })
    expect(screen.getByRole('button').textContent).toBe('off') // the saved value — not the unsaved "on"
  })

  it('a later failure rolls back to the value the server last confirmed', async () => {
    m.save.mockResolvedValueOnce({ ok: true })
    render(<SingleKeyShortcutsProvider ownerId="u1" persist initialEnabled><Probe /></SingleKeyShortcutsProvider>)
    fireEvent.click(screen.getByRole('button')) // off — saved
    await act(async () => { await Promise.resolve() })
    m.save.mockResolvedValueOnce({ error: 'x' })
    fireEvent.click(screen.getByRole('button')) // on — refused
    await waitFor(() => expect(screen.getByRole('button').textContent).toBe('off'))
  })

  it('persist=false (viewing as someone else): the switch still flips in the session, the action is never called, and nothing rolls back', async () => {
    render(<SingleKeyShortcutsProvider ownerId="u1" persist={false} initialEnabled><Probe /></SingleKeyShortcutsProvider>)
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByRole('button').textContent).toBe('off')
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByRole('button').textContent).toBe('on')
    fireEvent.click(screen.getByRole('button'))
    await act(async () => { await Promise.resolve() })
    expect(screen.getByRole('button').textContent).toBe('off')
    expect(m.save).not.toHaveBeenCalled()
    expect(m.toastError).not.toHaveBeenCalled()
  })

  it('outside the provider the keys stay on and a flip saves nothing (there is no owner to save for)', () => {
    render(<Probe />)
    fireEvent.click(screen.getByRole('button'))
    expect(m.save).not.toHaveBeenCalled()
  })

  it('outside the provider the keys stay on', () => {
    render(<Probe />)
    expect(screen.getByRole('button').textContent).toBe('on')
  })
})

describe('Settings → Keyboard', () => {
  it('has the same switch, which saves on change without any Save button', () => {
    render(<ShortcutsProvider><SingleKeyShortcutsProvider ownerId="u1" persist initialEnabled><KeyboardSection /></SingleKeyShortcutsProvider></ShortcutsProvider>)
    expect(screen.getByRole('heading', { name: 'Single-key shortcuts' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /save/i })).toBeNull()
    expect(screen.getByText(/saves as soon as you change it/)).toBeTruthy()
    const sw = screen.getByRole('switch', { name: /Single-key shortcuts/ }) as HTMLInputElement
    expect(sw.checked).toBe(true)
    fireEvent.click(sw)
    expect(m.save).toHaveBeenCalledWith('u1', false)
    expect(sw.checked).toBe(false)
  })

  it('reflects the saved value', () => {
    render(<SingleKeyShortcutsProvider ownerId="u1" persist initialEnabled={false}><SingleKeyToggle /></SingleKeyShortcutsProvider>)
    expect((screen.getByRole('switch') as HTMLInputElement).checked).toBe(false)
  })
})

describe('queue layer under the help screen preference', () => {
  const rows = { rowIds: ['r1', 'r2'], focusedRowId: 'r1' }

  it('j / a / / do nothing when off', () => {
    const onFocusRow = vi.fn(); const onApprove = vi.fn(); const onFocusSearch = vi.fn()
    render(app(false, <KeyboardShortcutLayer enabled {...rows} onFocusRow={onFocusRow} onApprove={onApprove} onFocusSearch={onFocusSearch} />))
    for (const key of ['j', 'k', 'a', '/']) fireEvent.keyDown(window, { key })
    expect(onFocusRow).not.toHaveBeenCalled()
    expect(onApprove).not.toHaveBeenCalled()
    expect(onFocusSearch).not.toHaveBeenCalled()
  })

  it('and act again as soon as the switch is turned back on', () => {
    const onFocusRow = vi.fn()
    render(app(false, <><KeyboardShortcutLayer enabled {...rows} onFocusRow={onFocusRow} /><Probe /></>))
    fireEvent.keyDown(window, { key: 'j' })
    expect(onFocusRow).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'off' }))
    fireEvent.keyDown(window, { key: 'j' })
    expect(onFocusRow).toHaveBeenCalledWith('r2')
  })
})
