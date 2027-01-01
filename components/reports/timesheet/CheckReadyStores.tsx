'use client'

// "Check N ready stores": every ready store of the chosen SA, whatever the filters show, as it stood when the box opened. The page's one
// navy button. The stores are checked one by one, and each refusal is named.
import { useState } from 'react'
import { checkStores } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { Button } from '@/components/ui/button'
import type { ListStore } from '@/lib/timesheet/filters'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { PressError, usePress } from './press'

type Asked = { id: string; name: string; print: string; handDays: number; roundedDays: number }
type Refusal = { name: string; error: string }

const stores = (n: number) => `${n} ${n === 1 ? 'store' : 'stores'}`
const days = (n: number) => `${n} ${n === 1 ? 'day' : 'days'}`
/** The two sentences a check answers with when the store moved under the person. */
const MOVED = /changed[^.]* while you were/

function Result({ checked, refused }: { checked: number; refused: Refusal[] }) {
  const moved = refused.filter((r) => MOVED.test(r.error))
  const other = refused.filter((r) => !MOVED.test(r.error))
  return (
    <div role="status" className="space-y-1 break-words text-sm">
      <p>
        {checked} checked
        {moved.length ? `, ${moved.length} changed while you were looking: ${moved.map((r) => r.name).join(', ')}` : ''}
        {other.length ? `, ${other.length} not checked` : ''}.
      </p>
      {other.map((r) => <p key={r.name}>{r.name}: {r.error}</p>)}
    </div>
  )
}

export default function CheckReadyStores({ half, list, onChecked }: {
  half: string
  /** Every store of the chosen SA: no search, no status chip. */
  list: ListStore[]
  /** These stores have to be read again. */
  onChecked: (ids: string[]) => void
}) {
  /** The stores as they stood when the box opened; null while it is shut. */
  const [box, setBox] = useState<Asked[] | null>(null)
  const [sent, setSent] = useState<Asked[]>([])
  const [result, setResult] = useState<{ checked: number; refused: Refusal[] } | null>(null)
  const press = usePress(() => onChecked(sent.map((s) => s.id)))
  const ready = list.flatMap((s): Asked[] => (s.summary?.status === 'ready'
    ? [{ id: s.id, name: s.name, print: s.summary.print, handDays: s.summary.counts.handDays, roundedDays: s.summary.counts.roundedDays }]
    : []))

  const open = () => {
    setResult(null)
    setBox(ready)
    // Here and not at the confirm: the press then reads the same list it sends.
    setSent(ready)
  }
  const confirm = () => {
    const asked = sent
    setBox(null)
    void press.run(
      'check-ready',
      () => checkStores(asked.map(({ id, print }) => ({ id, print })), half),
      (data) => setResult({
        checked: data.results.filter((r) => !r.error).length,
        refused: data.results.flatMap((r) => (r.error ? [{ name: asked.find((s) => s.id === r.id)?.name ?? 'A store', error: r.error }] : [])),
      }),
    )
  }

  if (!ready.length && !box && !result && !press.error && !press.busy) return null
  const n = box?.length ?? 0
  return (
    <div className="space-y-2">
      {(ready.length > 0 || press.busy) && (
        <Button type="button" className={TAP_ALWAYS} disabled={press.busy} onClick={open}>
          {press.busy ? 'Checking…' : `Check ${ready.length} ready ${ready.length === 1 ? 'store' : 'stores'}`}
        </Button>
      )}
      {result && <Result {...result} />}
      <PressError error={press.error} />
      <ConfirmActionDialog
        open={!!box}
        onOpenChange={(next) => { if (!next) setBox(null) }}
        title={`Check ${n} ready ${n === 1 ? 'store' : 'stores'}?`}
        description="Each store is saved as checked, the ones the filters hide included. Look at the days set by hand and rounded first."
        confirmLabel={`Check ${stores(n)}`}
        onConfirm={confirm}
      >
        <ul className="max-h-[45dvh] divide-y overflow-y-auto text-sm">
          {box?.map((s) => (
            <li key={s.id} className="break-words py-2">
              <span className="font-medium">{s.name}</span>
              <span className="block text-muted-foreground">{days(s.handDays)} set by hand · {days(s.roundedDays)} rounded</span>
            </li>
          ))}
        </ul>
      </ConfirmActionDialog>
    </div>
  )
}
