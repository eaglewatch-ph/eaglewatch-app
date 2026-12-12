'use client'

// components/shortcuts/ShortcutsContext.tsx
//
// ONE keyboard-shortcut help screen for the whole dashboard, opened with `?`
// (or the account menu's "Keyboard shortcuts" item, the breadcrumb ? chip, or
// Cmd-K). Every surface that binds keys registers a section while it is
// mounted:
//
//   useShortcutSection({ title: 'This list', items: [{ keys: ['j', 'k'], label: 'Next / previous row' }] })
//
// so the screen always lists exactly what works on the page in front of you.
// It replaced the queue shell's own `?` overlay (KeyboardShortcutLayer) — two
// overlays on one key fought each other.
//
// Mounted once in app/dashboard/layout.tsx, around the sidebar and the page.
// Sections live in a store (lib/ui/keyed-registry.ts), not in provider state:
// a page registers while later parts of it are still streaming in, and a new
// context value here would force React to client-render every one of those
// boundaries, leaving the server copy parked as a duplicate.

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { lockBodyScroll } from '@/lib/ui/body-scroll-lock'
import { TAP_MD } from '@/lib/ui/tap-target'
import { isCharacterKey, shouldIgnoreShortcutKey } from '@/lib/shortcuts/single-key'
import { useSingleKeyShortcutsEnabled } from './SingleKeyShortcuts'
import SingleKeyToggle from './SingleKeyToggle'
import { createKeyedRegistry, emptyRegistrySnapshot, type KeyedRegistry } from '@/lib/ui/keyed-registry'

export type ShortcutItem = {
  /** Each entry is one key or chord as printed, e.g. 'j', '⌘K', 'Ctrl+K', 'Alt+J'. */
  keys: string[]
  label: string
}

export type ShortcutSection = {
  title: string
  items: ShortcutItem[]
  /** Lower first; page sections default to 10, "Anywhere" is 100. */
  order?: number
  /** 'global' = present on every page (Cmd-K's "Search"); doesn't make the
   *  page count as "having shortcuts" for the breadcrumb `?` chip. */
  scope?: 'page' | 'global'
}

type Ctx = {
  store: KeyedRegistry<ShortcutSection>
  open: () => void
}

const ShortcutsCtx = createContext<Ctx | null>(null)

const ANYWHERE: ShortcutSection = {
  title: 'Anywhere',
  order: 100,
  items: [
    { keys: ['?'], label: 'Show this list' },
    { keys: ['Esc'], label: 'Close a dialog, drawer or this list' },
  ],
}

export function ShortcutsProvider({ children }: { children: React.ReactNode }) {
  const [store] = useState(() => createKeyedRegistry<ShortcutSection>())
  const [helpOpen, setHelpOpen] = useState(false)
  const singleKey = useSingleKeyShortcutsEnabled()

  const open = useCallback(() => setHelpOpen(true), [])
  // Never changes: opening the help screen re-renders this provider, but not
  // a single consumer below it.
  const value = useMemo<Ctx>(() => ({ store, open }), [store, open])

  useEffect(() => {
    // '?' is a character key: with single-key shortcuts off it does nothing (help
    // stays reachable from the account menu, the breadcrumb chip and Cmd-K).
    if (!singleKey) return
    function onKey(e: KeyboardEvent) {
      if (e.key !== '?') return
      // '?' needs Shift on most layouts, so Shift is allowed; the other modifiers aren't.
      // Not the modal/menu checks: the help screen is itself an aria-modal dialog
      // and '?' closes it again. The dialog-content check below covers the palette.
      if (shouldIgnoreShortcutKey(e, { ignoreModals: false, ignoreMenus: false })) return
      // The palette (or any Radix dialog) owns its keys: `?` with focus on its close
      // button must not open help underneath it.
      if ((e.target as Element | null)?.closest?.('[data-slot="dialog-content"]')) return
      e.preventDefault()
      setHelpOpen((v) => !v)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [singleKey])

  return (
    <ShortcutsCtx.Provider value={value}>
      {children}
      {helpOpen && <ShortcutsHelp store={store} onClose={() => setHelpOpen(false)} />}
    </ShortcutsCtx.Provider>
  )
}

/** Lists `section` on the help screen while the caller is mounted. Pass null
 *  to list nothing (e.g. while the keys are disabled). */
export function useShortcutSection(section: ShortcutSection | null) {
  const ctx = useContext(ShortcutsCtx)
  const key = useId()
  const serial = section ? JSON.stringify(section) : null
  const set = ctx?.store.set
  useEffect(() => {
    if (!set || !serial) return
    set(key, JSON.parse(serial) as ShortcutSection)
    return () => set(key, null)
  }, [set, key, serial])
}

/** Opens the help screen (account menu item, ? chip, Cmd-K). No-op outside the provider. */
export function useOpenShortcutsHelp(): () => void {
  const ctx = useContext(ShortcutsCtx)
  return ctx?.open ?? noop
}

/** True while the page in front of you has registered at least one section of
 *  its own. Global sections (Cmd-K's "Search", on every admin page) don't
 *  count. Drives the breadcrumb `?` chip. */
export function useHasPageShortcuts(): boolean {
  const store = useContext(ShortcutsCtx)?.store
  // A boolean snapshot: the chip re-renders only when the answer flips.
  return useSyncExternalStore(
    store?.subscribe ?? noopSubscribe,
    () => (store ? hasPageSection(store.getSnapshot()) : false),
    () => false,
  )
}

function hasPageSection(sections: Readonly<Record<string, ShortcutSection>>): boolean {
  return Object.values(sections).some((s) => (s.scope ?? 'page') === 'page')
}

function noop() {}

// Printed glyphs that are a single character but name a non-character key
// (arrows, Enter, Backspace, modifiers) — these keep working with single-key
// shortcuts off.
const NON_CHARACTER_GLYPHS = '←↑→↓↵⌫⇥⎋⌘⌥⇧'

/** Is this printed key label (as in ShortcutItem.keys) a bare character key —
 *  one the "Single-key shortcuts" switch turns off? */
function isCharacterLabel(label: string): boolean {
  return isCharacterKey(label) && !NON_CHARACTER_GLYPHS.includes(label)
}

function noopSubscribe() {
  return () => {}
}

function ShortcutsHelp({ store, onClose }: { store: KeyedRegistry<ShortcutSection>; onClose: () => void }) {
  const sections = useSyncExternalStore(store.subscribe, store.getSnapshot, emptyRegistrySnapshot<ShortcutSection>)
  const dialogRef = useRef<HTMLDivElement>(null)
  const singleKey = useSingleKeyShortcutsEnabled()
  const closeRef = useRef<HTMLButtonElement>(null)
  useFocusTrap(true, dialogRef)
  // Focus Close, not the first focusable (the switch is a field, so it would swallow the second
  // `?` that should close this). Declared after the trap so the trap has already recorded the
  // opener it restores focus to — an autoFocus would run first and hide it.
  useEffect(() => { closeRef.current?.focus() }, [])

  // Escape to close + body scroll lock — same as the overlay this replaced
  // (and FlagWithReasonDialog).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
    }
    const release = lockBodyScroll()
    document.addEventListener('keydown', onKey)
    return () => {
      release()
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  const byOrder = (a: ShortcutSection, b: ShortcutSection) => (a.order ?? 10) - (b.order ?? 10)
  const all = Object.values(sections)
  // Two groups: what the page in front of you binds, and what works everywhere.
  const onThisPage = all.filter((s) => (s.scope ?? 'page') === 'page').sort(byOrder)
  const everywhere = [...all.filter((s) => s.scope === 'global'), ANYWHERE].sort(byOrder)
  const groups = [
    { id: 'page', title: 'On this page', list: onThisPage },
    { id: 'everywhere', title: 'Everywhere', list: everywhere },
  ].filter((g) => g.list.length > 0)

  return (
    <div
      // tap-ok: full-screen dismiss backdrop. `inset-0` is already the whole
      // viewport — nothing to grow. (Keyboard help; reached with `?` or the
      // desktop-only account-menu item or ? chip.)
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="keyboard-shortcut-help-title"
        className="bg-white rounded-lg shadow-xl max-w-md w-full max-h-[85dvh] overflow-y-auto p-5 text-sm"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="keyboard-shortcut-help-title" className="font-semibold mb-3">Keyboard shortcuts</h3>
        {!singleKey && (
          <p className="mb-3 rounded bg-amber-50 border border-amber-200 px-2 py-1.5 text-xs text-amber-900">
            Single-key shortcuts are off, so the letter and symbol keys marked (off) do nothing. Arrow keys,
            Enter, Esc and shortcuts that hold Ctrl, ⌘ or Alt still work.
          </p>
        )}
        <div className="space-y-5">
          {groups.map((group) => (
            <div key={group.id}>
              <h4 className="text-sm font-semibold text-gray-900 mb-2 pb-1 border-b border-gray-200">{group.title}</h4>
              <div className="space-y-4">
                {group.list.map((section) => (
                  <section key={section.title}>
                    <h5 className="text-xs font-semibold uppercase tracking-wide text-gray-500 mb-1">{section.title}</h5>
                    <ul className="space-y-1 text-gray-700">
                      {section.items.map((item) => {
                        const offKeys = singleKey ? [] : item.keys.filter(isCharacterLabel)
                        const itemOff = offKeys.length > 0 && offKeys.length === item.keys.length
                        return (
                          <li key={item.label} className={itemOff ? 'text-gray-400' : undefined}>
                            {item.keys.map((k, i) => {
                              const keyOff = offKeys.includes(k)
                              return (
                                <span key={k}>
                                  {i > 0 && ' / '}
                                  <kbd className={`font-mono bg-gray-100 px-1 rounded${keyOff ? ' line-through text-gray-400' : ''}`}>{k}</kbd>
                                  {keyOff && !itemOff && <span className="sr-only"> (off)</span>}
                                </span>
                              )
                            })}{' '}
                            — {item.label}
                            {itemOff && ' (off)'}
                          </li>
                        )
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            </div>
          ))}
        </div>
        <div className="mt-4 flex items-center justify-between gap-3 border-t border-gray-200 pt-3">
          <SingleKeyToggle />
          <button type="button" ref={closeRef} onClick={onClose} className={`inline-flex items-center px-2 -mr-2 text-xs text-blue-600 hover:underline ${TAP_MD}`}>Close</button>
        </div>
      </div>
    </div>
  )
}
