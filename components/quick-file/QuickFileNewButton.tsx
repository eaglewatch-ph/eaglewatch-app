'use client'
import { Plus } from 'lucide-react'
import { useQuickFile } from './use-quick-file'
import type { QuickFileKind } from './types'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

// lockKind pins the modal to `kind` (hides the Movement⇄Request toggle) for an admin who may file requests but not
// movements (no Deployment edit), so they are never offered the form the server refuses.
// Admin-only convenience "+ New" button. Scope is fixed to the admin universe
// because this button carries no scope data — supervisor surfaces need a
// detachment-scoped guard list, so they call useQuickFile().open(...) inline
// (e.g. the roster) rather than reusing this component.
export default function QuickFileNewButton({
  kind, audience = 'admin', label, className, lockKind,
}: { kind: QuickFileKind; audience?: 'admin'; label: string; className?: string; lockKind?: boolean }) {
  const quickFile = useQuickFile()
  return (
    <button type="button"
      onClick={() => quickFile.open({ kind, lockKind, audience, scope: { mode: 'admin' } })}
      className={className ?? `inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white shadow-sm hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 ${TAP_ALWAYS}`}>
      <Plus className="h-4 w-4" aria-hidden="true" />{label}
    </button>
  )
}
