// app/dashboard/admin/clients/detachments/map/LensSwitcher.tsx
'use client'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { LensKey } from './lens-registry'

// Tab-style lens picker. Auto-hides when fewer than 2 lenses are accessible
// (so a clients-only admin never sees a one-item switcher).
export function LensSwitcher({ lenses, value, onChange }: {
  lenses: { key: LensKey; label: string }[]
  value: LensKey
  onChange: (k: LensKey) => void
}) {
  if (lenses.length < 2) return null
  return (
    <div role="tablist" aria-label="Map lens" className="inline-flex rounded-lg border border-gray-300 bg-white p-0.5 shadow-sm">
      {lenses.map((l) => (
        <button
          key={l.key} role="tab" aria-selected={value === l.key} type="button"
          onClick={() => onChange(l.key)}
          className={cn(TAP_MD, `px-3 py-1.5 text-sm font-medium rounded-md transition-colors ${value === l.key ? 'bg-gray-900 text-white' : 'text-gray-600 hover:bg-gray-50'}`)}
        >
          {l.label}
        </button>
      ))}
    </div>
  )
}
