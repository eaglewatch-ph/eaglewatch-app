'use client'

// The officer lines of one order: a tick and the date the paper came back from each, saved together.
import { useState } from 'react'
import { PhtDate } from '@/components/datetime/PhtDate'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { StatusChip } from '@/components/ui/status-chip'
import { savePromotionSignatures } from '@/app/dashboard/admin/materials/promotion-order/actions'
import type { SignatureLine } from '@/lib/promotion-order/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useRecordWrite } from '@/lib/ui/use-record-write'
import { cn } from '@/lib/utils'

interface Props {
  orderId: string
  version: number
  /** Today in Manila, from the server: the latest date that can be given. */
  today: string
  slots: SignatureLine[]
  canEdit: boolean
}

export function OfficerTicks({ orderId, version, today, slots, canEdit }: Props) {
  const { write, pending, error } = useRecordWrite()
  /** Only the lines touched since the last save; `base` is what the line held when its edit began. */
  const [edits, setEdits] = useState<Record<number, { ticked: boolean; date: string; base: string | null }>>({})
  /** Lines saved as something else while being edited, by slot number. */
  const [overtaken, setOvertaken] = useState<number[]>([])
  /** What the last save answered, shown until the page has it too. */
  const [saved, setSaved] = useState<{ version: number; dates: Record<number, string | null> } | null>(null)
  const answered = saved && saved.version > version ? saved : null

  const rows = slots.map((slot) => {
    const kept = answered ? answered.dates[slot.slotNo] : slot.signedOn
    const edit = edits[slot.slotNo]
    // The line was saved since the edit began: the edit does not count.
    const moved = !!edit && kept !== edit.base
    const live = moved ? undefined : edit
    const { ticked, date } = live ?? { ticked: kept !== null, date: kept ?? '' }
    const value = ticked ? date : null
    return {
      slot, kept, base: live ? live.base : kept, ticked, date, value, moved,
      overtaken: moved && kept !== (edit.ticked ? edit.date : null),
      changed: value !== kept, bad: ticked && (!date || date > today),
    }
  })
  // Such an edit is dropped, so that a later change of the line cannot bring it back. Unless the line was saved as
  // the edit had it, the line says so.
  const dropped = rows.filter((r) => r.moved).map((r) => String(r.slot.slotNo))
  if (dropped.length > 0) {
    setEdits((e) => Object.fromEntries(Object.entries(e).filter(([slotNo]) => !dropped.includes(slotNo))))
    setOvertaken((o) => [...o, ...rows.filter((r) => r.overtaken).map((r) => r.slot.slotNo)])
  }
  const changed = rows.filter((r) => r.changed)
  const bad = changed.some((r) => r.bad)

  function save() {
    write(
      () => savePromotionSignatures({
        orderId, version: answered?.version ?? version, slots: changed.map((r) => ({ slotNo: r.slot.slotNo, signedOn: r.value })),
      }),
      (result) => {
        setSaved({ version: result.data.version, dates: Object.fromEntries(rows.map((r) => [r.slot.slotNo, r.value])) })
        setEdits({})
        setOvertaken([])
      },
    )
  }

  return (
    <div className="space-y-3">
      <ul className="space-y-2">
        {rows.map(({ slot, kept, base, ticked, date }) => {
          const who = slot.name.trim() || 'No name'
          const set = (next: { ticked: boolean; date: string }) => {
            setEdits((e) => ({ ...e, [slot.slotNo]: { ...next, base } }))
            setOvertaken((o) => o.filter((slotNo) => slotNo !== slot.slotNo))
          }
          return (
            <li key={slot.slotNo} className="flex flex-col gap-2 rounded-md border p-3 md:flex-row md:items-center md:justify-between">
              <div className="min-w-0 break-words text-sm">
                <p className="font-semibold">{slot.roleLabel}</p>
                <p className="text-muted-foreground">{slot.title ? `${who}, ${slot.title}` : who}</p>
                {canEdit && overtaken.includes(slot.slotNo) && <p role="alert" className="text-warning-fg">Changed by someone else meanwhile. Check this line.</p>}
              </div>
              {canEdit ? (
                <div className="flex flex-wrap items-center gap-3">
                  <label className={cn('flex items-center gap-2 text-sm', TAP_MD)}>
                    {/* tap-ok: the label around it is the target */}
                    <input
                      type="checkbox"
                      className="size-5 accent-primary"
                      aria-label={`Signed, ${slot.roleLabel}, ${slot.title || who}`}
                      checked={ticked}
                      disabled={pending}
                      onChange={(e) => set({ ticked: e.target.checked, date: date || kept || today })}
                    />
                    Signed
                  </label>
                  {ticked && (
                    <Input
                      type="date"
                      className={cn('w-44', TAP_MD)}
                      aria-label={`Date signed, ${slot.roleLabel}, ${slot.title || who}`}
                      max={today}
                      value={date}
                      disabled={pending}
                      onChange={(e) => set({ ticked: true, date: e.target.value })}
                    />
                  )}
                </div>
              ) : kept ? (
                <p className="text-sm">Signed <PhtDate ymd={kept} /></p>
              ) : (
                <p><StatusChip tone="warning">Still to sign</StatusChip></p>
              )}
            </li>
          )
        })}
      </ul>
      {error && <Alert variant="destructive" role="alert"><AlertDescription>{error}</AlertDescription></Alert>}
      {bad && <p className="text-sm text-danger-fg" role="alert">Give each ticked officer a date, today or earlier.</p>}
      {canEdit && (
        <Button type="button" variant="outline" className={cn('w-full md:w-auto', TAP_MD)} disabled={pending || bad || changed.length === 0} onClick={save}>
          {pending ? 'Saving…' : 'Save signatures'}
        </Button>
      )}
    </div>
  )
}
