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
  /** Null = not being changed. `seen` is what was shown when the change began, sent with the save. */
  const [edit, setEdit] = useState<{ seen: SupervisorDayOff[] | null; picked: SupervisorDayOff[] } | null>(null)
  const { write, pending, error, setError } = useRecordWrite()
  const shown = DAYS.filter((d) => dayOff?.includes(d.value)).map((d) => d.label).join(', ') || 'Not set'

  function save(e: React.FormEvent) {
    e.preventDefault()
    write(() => saveSupervisorDayOff(detachmentId, edit!.picked, edit!.seen), () => setEdit(null))
  }

  return (
    <Panel title="Supervisor day-off">
      {edit === null ? (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <span>{shown}</span>
          {canEdit && (
            <Button type="button" variant="link" className={TAP_MD} onClick={() => { setError(null); setEdit({ seen: dayOff, picked: dayOff ?? [] }) }}>Change</Button>
          )}
        </p>
      ) : (
        <form onSubmit={save} className="space-y-2">
          <div className="flex flex-wrap gap-2" role="group" aria-label="Supervisor day-off">
            {DAYS.map((d) => (
              <label key={d.value} className={cn(TAP_MD, 'inline-flex min-w-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-full border px-3 text-sm has-[:checked]:bg-info-bg has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50')}>
                {/* tap-ok: the wrapping label (TAP_MD) is the real tap target */}
                {/* Locked while a save runs: its answer closes the edit. */}
                <input type="checkbox" checked={edit.picked.includes(d.value)} disabled={pending}
                  onChange={(e) => setEdit({ ...edit, picked: e.target.checked ? [...edit.picked, d.value] : edit.picked.filter((v) => v !== d.value) })} />
                {d.label}
              </label>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">Pick one or more. Empty = unset.</p>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={pending} className={TAP_MD}>{pending ? 'Saving…' : 'Save'}</Button>
            <Button type="button" variant="outline" size="sm" className={TAP_MD} disabled={pending} onClick={() => setEdit(null)}>Cancel</Button>
          </div>
          {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
        </form>
      )}
    </Panel>
  )
}
