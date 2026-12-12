'use client'

// The filter row above the list: status, label and "stops assignment orders only", written to the URL as they change (no Apply button).
// Same select look as the shared FilterRow (SELECT_CLASS); the list has no search or detachment, so it draws only these controls.

import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { SELECT_CLASS } from '@/components/admin/list/FilterRow'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

interface FilterBarProps {
  labels: { id: string; label: string }[]
  initial: {
    status?: string
    label?: string
    blocks?: string
  }
}

const STATUS_OPTIONS: { value: string; label: string }[] = [
  { value: 'open', label: 'Open' },
  { value: 'resolved', label: 'Resolved' },
  { value: 'all', label: 'All' },
]

export default function FilterBar({ labels, initial }: FilterBarProps) {
  const router = useRouter()
  const pathname = usePathname()
  const sp = useSearchParams()

  const status = initial.status ?? 'open'
  const label = initial.label ?? ''
  const blocks = initial.blocks === 'true'

  function pushUrl(next: { status: string; label: string; blocks: boolean }) {
    const params = new URLSearchParams()
    if (next.status && next.status !== 'open') params.set('status', next.status)
    if (next.label) params.set('label', next.label)
    if (next.blocks) params.set('blocks', 'true')
    // preserve employee filter if present
    const emp = sp.get('employee')
    if (emp) params.set('employee', emp)
    const qs = params.toString()
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false })
  }

  const hasFilters = status !== 'open' || !!label || blocks
  const field = 'flex min-w-0 flex-col gap-1'
  const caption = 'text-xs font-medium text-muted-foreground'

  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-end gap-2">
      <label className={cn(field, 'min-w-[160px]')}>
        <span className={caption}>Status</span>
        <select value={status} onChange={(e) => pushUrl({ status: e.target.value, label, blocks })} className={cn(TAP_SELECT_MD, SELECT_CLASS)}>
          {STATUS_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </label>

      <label className={cn(field, 'min-w-[200px]')}>
        <span className={caption}>Label</span>
        <select value={label} onChange={(e) => pushUrl({ status, label: e.target.value, blocks })} className={cn(TAP_SELECT_MD, SELECT_CLASS)}>
          <option value="">All labels</option>
          {labels.map((l) => (
            <option key={l.id} value={l.id}>{l.label}</option>
          ))}
        </select>
      </label>

      <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm')}>
        {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
        <input
          type="checkbox"
          checked={blocks}
          onChange={(e) => pushUrl({ status, label, blocks: e.target.checked })}
          className="size-4 rounded border-input"
        />
        Stops assignment orders only
      </label>

      {hasFilters && (
        <Button type="button" variant="ghost" className={TAP_MD} onClick={() => router.replace(pathname, { scroll: false })}>
          Reset
        </Button>
      )}
    </div>
  )
}
