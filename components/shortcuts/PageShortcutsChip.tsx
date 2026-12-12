'use client'

// components/shortcuts/PageShortcutsChip.tsx
//
// A small `?` beside the breadcrumbs, shown only when the page in front of you
// has registered its own shortcut section (useHasPageShortcuts). It replaced
// the always-there "Keyboard shortcuts" button in the old sidebar footer, so
// the hint appears where it's true. Desktop only: shortcuts need a keyboard.

import { TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useHasPageShortcuts, useOpenShortcutsHelp } from './ShortcutsContext'
import { useSingleKeyShortcutsEnabled } from './SingleKeyShortcuts'

export default function PageShortcutsChip() {
  const has = useHasPageShortcuts()
  const open = useOpenShortcutsHelp()
  // '?' is a character key: it only opens help while single-key shortcuts are on.
  const singleKey = useSingleKeyShortcutsEnabled()
  if (!has) return null
  return (
    <button
      type="button"
      onClick={open}
      aria-label="Keyboard shortcuts for this page"
      aria-keyshortcuts={singleKey ? '?' : undefined}
      title={singleKey ? 'Keyboard shortcuts for this page ( ? )' : 'Keyboard shortcuts for this page'}
      className={cn(
        TAP_ICON_MD,
        'hidden md:inline-flex shrink-0 items-center justify-center rounded border border-gray-200 px-1.5 font-mono text-xs text-gray-500 hover:bg-gray-100 hover:text-gray-700',
      )}
    >
      ?
    </button>
  )
}
