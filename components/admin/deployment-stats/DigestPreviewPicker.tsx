'use client'
// components/admin/deployment-stats/DigestPreviewPicker.tsx
// The scope <select> of "Preview next Monday's email". `?preview=` is read by the server page (it builds the digest), so choosing writes
// the URL by navigation, not shallow. The options are only the scopes THIS viewer may preview (the server re-checks; this is not the gate).
import { useId } from 'react'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_SELECT_MD } from '@/lib/ui/tap-target'

export type PreviewScopeOption = { value: string; label: string }

export function DigestPreviewPicker({ options, value }: { options: PreviewScopeOption[]; value: string }) {
  const { writeParams } = useUrlParams()
  const id = useId()
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor={id} className="text-sm text-muted-foreground">Scope</label>
      <select
        id={id}
        value={value}
        onChange={(e) => {
          const next = e.currentTarget.value
          writeParams((sp) => {
            if (next) sp.set('preview', next)
            else sp.delete('preview')
          })
        }}
        className={`rounded-md border border-input bg-background px-2 py-0.5 text-base md:text-sm ${TAP_SELECT_MD}`}
      >
        <option value="">No preview</option>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  )
}
