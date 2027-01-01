'use client'

// "Supervisor since" in the row: click the date, correct it, Save. One date per person, on every site.

import { useState } from 'react'
import { Pencil } from 'lucide-react'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PhtDate } from '@/components/datetime/PhtDate'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { setSupervisorSince } from './mutations'
import { useRecordWrite } from '@/lib/ui/use-record-write'

interface Props {
  detachmentId: string
  employeeId: string
  name: string
  since: string | null
  /** How many sites the person is on, this one included. */
  sites: number
  today: string
  canEdit: boolean
}

export default function SinceEditor({ detachmentId, employeeId, name, since, sites, today, canEdit }: Props) {
  const [open, setOpen] = useState(false)
  // The value on screen when the editor was opened: what the save compares against.
  const [seen, setSeen] = useState(since)
  const [date, setDate] = useState(since ?? '')
  const { write, pending, error, setError } = useRecordWrite()

  const shown = since ? <PhtDate ymd={since} /> : null
  if (!canEdit) return shown ?? <span className="text-muted-foreground">—</span>

  function change(next: boolean) {
    if (next) {
      setSeen(since)
      // What was typed for a save that did not go through stays.
      if (!error) setDate(since ?? '')
      setError(null)
    }
    setOpen(next)
  }

  function save(e: React.FormEvent) {
    e.preventDefault()
    if (date === (seen ?? '')) { setOpen(false); return }
    write(() => setSupervisorSince(detachmentId, { employeeId, expected: seen, date: date || null }), () => { setError(null); setOpen(false) })
  }

  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={`Supervisor since of ${name}`} className={cn(TAP_MD, 'inline-flex items-center gap-1 rounded text-left underline-offset-2 hover:underline')}>
          {shown ?? 'Add date'}
          <Pencil className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 space-y-2">
        <form onSubmit={save} className="space-y-2">
          <p className="text-sm font-semibold break-words">{name} · Supervisor since</p>
          <Input type="date" aria-label="Supervisor since" value={date} max={today} onChange={(e) => setDate(e.target.value)} className={TAP_MD} />
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={pending} className={TAP_MD}>{pending ? 'Saving…' : 'Save'}</Button>
            <Button type="button" variant="outline" size="sm" onClick={() => setOpen(false)} className={TAP_MD}>Cancel</Button>
          </div>
          {error && <p role="alert" className="text-sm text-danger-fg">{error}</p>}
          <p className="text-xs text-muted-foreground">
            {sites > 1 ? `It is one date per person, so it changes on all ${sites} of their sites.` : 'It is one date per person.'} The tenure updates by itself.
          </p>
        </form>
      </PopoverContent>
    </Popover>
  )
}
