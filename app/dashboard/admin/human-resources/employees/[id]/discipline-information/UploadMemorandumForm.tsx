// app/dashboard/admin/human-resources/employees/[id]/discipline-information/UploadMemorandumForm.tsx
//
// Upload form for employee_memorandums. Mounted when the discipline tab
// is opened with ?memo=1. Mirrors IssueDisciplineForm's shape (client
// component → FormData → server action).

'use client'

import { useState, useTransition } from 'react'
import { uploadMemorandum } from './actions'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { formatTimestampDatePHT } from '@/lib/datetime/pht'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

const fieldCls = cn('mt-0.5 block w-full rounded border border-input px-2 py-1 text-base md:text-sm', TAP_MD)
const selectCls = cn('mt-0.5 block w-full rounded border border-input px-2 py-1 text-base md:text-sm', TAP_SELECT_MD)

type Props = {
  employeeId: string
  /** Existing disciplinary_records for this employee, to populate the
   *  "related discipline" select. */
  disciplinaryRecords: { id: string; outcome: string; issued_at: string }[]
}

export default function UploadMemorandumForm({ employeeId, disciplinaryRecords }: Props) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  return (
    <form
      action={(formData) => {
        setError(null)
        setSuccess(false)
        formData.set('employee_id', employeeId)
        startTransition(async () => {
          const res = await uploadMemorandum(formData)
          if (res.ok) {
            setSuccess(true)
          } else {
            setError(res.error)
          }
        })
      }}
      encType="multipart/form-data"
      className="rounded border border-border bg-card p-4 space-y-3"
    >
      <h3 className="text-sm font-medium text-foreground">Upload memorandum</h3>

      <div className="grid grid-cols-2 gap-3">
        <label className="text-xs text-muted-foreground">
          Memo number *
          <input name="memo_number" required className={fieldCls} />
        </label>
        <label className="text-xs text-muted-foreground">
          Direction *
          <select name="direction" required defaultValue="sent_to_guard"
                  className={selectCls}>
            <option value="sent_to_guard">Sent to guard</option>
            <option value="received_from_guard">Received from guard</option>
          </select>
        </label>
      </div>

      <label className="text-xs text-muted-foreground block">
        Subject *
        <input name="subject" required className={fieldCls} />
      </label>

      <label className="text-xs text-muted-foreground block">
        Body / details
        <textarea name="body" rows={4} className={fieldCls} />
      </label>

      <div className="grid grid-cols-2 gap-3">
        <label className="text-xs text-muted-foreground">
          Issued at *
          <input type="date" name="issued_at" required className={fieldCls} />
        </label>
        <label className="text-xs text-muted-foreground">
          Acknowledged at
          <input type="date" name="acknowledged_at" className={fieldCls} />
        </label>
      </div>

      <label className="text-xs text-muted-foreground block">
        Related disciplinary record
        <select name="related_discipline_id" defaultValue=""
                className={selectCls}>
          <option value="">— None —</option>
          {disciplinaryRecords.map((r) => (
            <option key={r.id} value={r.id}>{r.outcome.replace(/_/g, ' ')} · {formatTimestampDatePHT(r.issued_at)}</option>
          ))}
        </select>
      </label>

      <label className="text-xs text-muted-foreground block">
        Attachment (PDF, JPG, PNG, ≤5 MB)
        <input type="file" name="attachment" accept="application/pdf,image/jpeg,image/png,image/webp"
               className={cn('mt-0.5 block w-full text-sm', TAP_MD)} />
      </label>

      {error && <p className="text-xs text-danger-fg">{error}</p>}
      {success && <p className="text-xs text-success-fg">Memorandum uploaded.</p>}

      <Button type="submit" disabled={pending} className={TAP_MD}>
        {pending ? 'Uploading…' : 'Upload memorandum'}
      </Button>
    </form>
  )
}
