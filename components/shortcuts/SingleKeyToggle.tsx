'use client'

// components/shortcuts/SingleKeyToggle.tsx
//
// The "Single-key shortcuts" On/Off switch. One component, two homes: the foot
// of the keyboard-shortcut help screen and Settings → Display. A real checkbox
// (role="switch") inside a <label>, so it is keyboard operable and announced
// with its name and state. Saves on change through useSetSingleKeyShortcuts.

import { useSetSingleKeyShortcuts, useSingleKeyShortcutsEnabled } from './SingleKeyShortcuts'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function SingleKeyToggle({ className = '' }: { className?: string }) {
  const enabled = useSingleKeyShortcutsEnabled()
  const setEnabled = useSetSingleKeyShortcuts()
  return (
    <label className={`inline-flex items-center gap-2 cursor-pointer select-none ${TAP_MD} ${className}`}>
      <input
        type="checkbox"
        role="switch"
        checked={enabled}
        onChange={(e) => setEnabled(e.target.checked)}
        className="size-4 accent-blue-600"
      />
      <span>Single-key shortcuts</span>
      <span aria-hidden="true" className={`text-xs font-medium ${enabled ? 'text-emerald-700' : 'text-gray-500'}`}>
        {enabled ? 'On' : 'Off'}
      </span>
    </label>
  )
}
