// components/admin/queue-page/KeyboardShortcutLayer.tsx
//
// Global keyboard layer for queue pages (S3). Bindings:
//   j / k  — navigate to next / previous row in the focused section
//   a      — primary action on focused row (Approve / Acknowledge)
//   f      — flag focused row
//   c      — cancel focused row
//   /      — focus the search input
//
// `?` opens the app-wide shortcut screen (components/shortcuts), where this
// layer lists its keys as "This list" while it is enabled.
//
// "Focused row" is identified by a `data-row-focus="<id>"` attribute that
// QueuePageShell sets on the highlighted row. This component owns the
// keydown listener; transitions still flow through the parent's
// onTransition prop.

'use client'

import { useEffect } from 'react'
import { useShortcutSection } from '@/components/shortcuts/ShortcutsContext'
import { useSingleKeyShortcutsEnabled } from '@/components/shortcuts/SingleKeyShortcuts'
import { isCharacterKey, shouldIgnoreShortcutKey } from '@/lib/shortcuts/single-key'

type Handler = (rowId: string) => void

type Props = {
  enabled: boolean
  rowIds: string[]              // visible, in display order
  focusedRowId: string | null
  onFocusRow: (id: string) => void
  onApprove?: Handler
  onFlag?: Handler
  onCancel?: Handler
  onFocusSearch?: () => void
  onToggleSelect?: (rowId: string) => void
}

export default function KeyboardShortcutLayer({
  enabled, rowIds, focusedRowId, onFocusRow,
  onApprove, onFlag, onCancel, onFocusSearch, onToggleSelect,
}: Props) {
  const singleKey = useSingleKeyShortcutsEnabled()
  useShortcutSection(
    enabled
      ? {
          title: 'This list',
          items: [
            { keys: ['j', 'k'], label: 'Next / previous row' },
            { keys: ['a'], label: 'Approve / acknowledge the highlighted row' },
            { keys: ['f'], label: 'Flag the highlighted row' },
            { keys: ['c'], label: 'Cancel the highlighted row' },
            { keys: ['x'], label: 'Select / deselect the highlighted row (bulk mode)' },
            { keys: ['/'], label: 'Search this list' },
          ],
        }
      : null,
  )

  // Main shortcut listener — fires when enabled and no modal (the shortcut
  // help screen included) is open over the list.
  useEffect(() => {
    if (!enabled) return
    function onKey(e: KeyboardEvent) {
      // Every key here is a character key: off means off (WCAG 2.1.4).
      if (!singleKey && isCharacterKey(e.key)) return
      // Bare keys only (not Cmd+J, Ctrl+F, …), never while typing, never inside an
      // open action menu (status dropdown), never under an open modal — a confirm
      // over the list must not let a/f/c/x/j/k act on the highlighted row.
      // (Does not skip an already-handled key: it never did.)
      if (shouldIgnoreShortcutKey(e, { ignoreDefaultPrevented: false })) return
      if (rowIds.length === 0 && e.key !== '/') return
      const idx = focusedRowId ? rowIds.indexOf(focusedRowId) : -1
      switch (e.key) {
        case 'j': {
          e.preventDefault()
          const next = rowIds[Math.min(rowIds.length - 1, idx + 1)] ?? rowIds[0]
          onFocusRow(next)
          break
        }
        case 'k': {
          e.preventDefault()
          const prev = rowIds[Math.max(0, idx - 1)] ?? rowIds[0]
          onFocusRow(prev)
          break
        }
        case 'a': if (focusedRowId) { e.preventDefault(); onApprove?.(focusedRowId) } break
        case 'f': if (focusedRowId) { e.preventDefault(); onFlag?.(focusedRowId) } break
        case 'c': if (focusedRowId) { e.preventDefault(); onCancel?.(focusedRowId) } break
        case 'x': if (focusedRowId) { e.preventDefault(); onToggleSelect?.(focusedRowId) } break
        case '/': e.preventDefault(); onFocusSearch?.(); break
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [enabled, singleKey, rowIds, focusedRowId, onFocusRow, onApprove, onFlag, onCancel, onFocusSearch, onToggleSelect])

  return null
}
