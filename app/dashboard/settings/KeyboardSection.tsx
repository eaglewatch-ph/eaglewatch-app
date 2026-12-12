// app/dashboard/settings/KeyboardSection.tsx
'use client'

import SingleKeyToggle from '@/components/shortcuts/SingleKeyToggle'
import { useOpenShortcutsHelp } from '@/components/shortcuts/ShortcutsContext'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import ViewingAsNotice from './ViewingAsNotice'

// No Save button: the toggle saves the moment it changes (its own hook).
export default function KeyboardSection({ viewingAs = false }: {
  /** Viewing as someone else: the switch still flips for this visit but is not saved, so say so. */
  viewingAs?: boolean
}) {
  const openHelp = useOpenShortcutsHelp()
  return (
    <div className="space-y-6">
      {viewingAs && <ViewingAsNotice message="You're viewing as someone else — this switch works for this visit only and isn't saved." />}
      <section>
        <h2 className="text-sm font-semibold text-slate-700 mb-1">Single-key shortcuts</h2>
        <p className="text-xs text-slate-500 mb-2">
          Single-key shortcuts are letter and symbol keys that act on their own, like <kbd className="font-mono">j</kbd> / <kbd className="font-mono">k</kbd> to move
          down a list or <kbd className="font-mono">?</kbd> for the shortcuts list. Turn them off if a stray keypress could do
          harm; arrow keys, Enter, Esc and Ctrl / ⌘ shortcuts keep working. This switch saves as soon as you change
          it.
        </p>
        <SingleKeyToggle className="text-sm text-slate-700" />
      </section>

      {/* Desktop-only, like the account menu's Keyboard shortcuts item: a phone has no keyboard. */}
      <section className="hidden md:block">
        <h2 className="text-sm font-semibold text-slate-700 mb-1">All shortcuts</h2>
        <p className="text-xs text-slate-500 mb-2">See every shortcut that works on the page you are on, and everywhere.</p>
        <button
          type="button"
          onClick={openHelp}
          className={`px-3 py-2 rounded-md border border-slate-300 bg-white text-sm text-slate-700 hover:bg-slate-50 ${TAP_ALWAYS}`}
        >
          Show all shortcuts
        </button>
      </section>
    </div>
  )
}
