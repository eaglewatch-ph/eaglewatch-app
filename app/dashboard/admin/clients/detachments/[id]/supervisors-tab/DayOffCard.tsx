'use client'

// The detachment's supervisor day-off, saved on its own.

import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import type { SupervisorDayOff } from '@/types/master-lists'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { saveSupervisorDayOff } from './mutations'
import { useRecordWrite } from '@/lib/ui/use-record-write'

const DAYS: { value: SupervisorDayOff; label: string }[] = [
  { value: 'standard', label: 'Standard (rotating)' },
  { value: 'monday', label: 'Mon' },
  { value: 'tuesday', label: 'Tue' },
  { value: 'wednesday', label: 'Wed' },
  { value: 'thursday', label: 'Thu' },
  { value: 'friday', label: 'Fri' },
  { value: 'saturday', label: 'Sat' },
  { value: 'sunday', label: 'Sun' },
]

export default function DayOffCard({ detachmentId, dayOff, canEdit }: { detachmentId: string; dayOff: SupervisorDayOff[] | null; canEdit: boolean }) {
  /** Null = not being changed. */
  const [picked, setPicked] = useState<SupervisorDayOff[] | null>(null)
  const { write, pending, error, setError } = useRecordWrite()
  const shown = DAYS.filter((d) => dayOff?.includes(d.value)).map((d) => d.label).join(', ') || 'Not set'

  function save(e: React.FormEvent) {
    e.preventDefault()
    write(() => saveSupervisorDayOff(detachmentId, picked!), () => setPicked(null))
  }

  return (
    <Panel title="Supervisor day-off">
      {picked === null ? (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <span>{shown}</span>
          {canEdit && (
            <Button type="button" variant="link" className={TAP_MD} onClick={() => { setError(null); setPicked(dayOff ?? []) }}>Change</Button>
          )}
        </p>
      ) : (
        <form onSubmit={save} className="space-y-2">
          <div className="flex flex-wrap gap-2" role="group" aria-label="Supervisor day-off">
            {DAYS.map((d) => (
              <label key={d.value} className={cn(TAP_MD, 'inline-flex min-w-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-full border px-3 text-sm has-[:checked]:bg-info-bg')}>
                {/* tap-ok: the wrapping label (TAP_MD) is the real tap target */}
                <input type="checkbox" checked={picked.includes(d.value)}
                  onChange={(e) => setPicked(e.target.checked ? [...picked, d.value] : picked.filter((v) => v !== d.value))} />
                {d.label}
              </label>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">Pick one or more. Empty = unset.</p>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={pending} className={TAP_MD}>{pending ? 'Saving…' : 'Save'}</Button>
            <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => setPicked(null)}>Cancel</Button>
          </div>
          {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
        </form>
      )}
    </Panel>
  )
}
