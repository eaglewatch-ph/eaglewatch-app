'use client'
// The UIR queue's "AI suggestions" filter toggle (3d-2): narrows the Pending section to UIRs that still carry an
// undecided AI suggestion. No number on it (owner Q4): the whole-section count would cost a classification pass per
// render. The caller owns the URL (`ai=1`); this is just the button.
import { TAP_MD } from '@/lib/ui/tap-target'

export default function UirAiFilterChip({ active, onToggle }: { active: boolean; onToggle: (next: boolean) => void }) {
  // A native <button>: Enter and Space both fire click, nothing to wire by hand.
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={() => onToggle(!active)}
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors ${TAP_MD} ${
        active ? 'border-violet-300 bg-violet-100 text-violet-800' : 'border-gray-300 bg-white text-gray-600 hover:bg-gray-50'
      }`}
    >
      AI suggestions
    </button>
  )
}
