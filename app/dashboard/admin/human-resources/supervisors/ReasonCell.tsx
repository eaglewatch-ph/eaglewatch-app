'use client'

// The Reason of one change: what was given, what did it, or "Add reason" for a promotion or role change without one.
import { useState, useTransition } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import type { SupervisorChange } from '@/lib/employees/supervisor-changes'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { useSafeRefresh, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addPromotionReason } from './actions'
import { needsReason } from './changes-list'

export default function ReasonCell({ change, canAddReason }: { change: SupervisorChange; canAddReason: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [saved, setSaved] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function save() {
    setError(null)
    startTransition(async () => {
      try {
        const res = await addPromotionReason(change.classificationId!, text)
        if ('error' in res) {
          // What was typed stays; the refresh shows what is stored now.
          setError(res.error)
          await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
          return
        }
        setSaved(text.trim())
        setOpen(false)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'supervisors:add-reason')
        setError(actionFailureText(e, maybeDoneText('Save', 'saved')))
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  const reason = change.reason ?? saved
  const shown = reason
    ? (
      <span className="block break-words">
        {reason}
        {change.reasonAddedAt && <span className="block text-xs text-muted-foreground">added later by {change.reasonAddedByName ?? '—'}</span>}
      </span>
    )
    : <span>{change.cause ?? '—'}</span>

  if (open) {
    return (
      <div className="flex min-w-56 flex-col gap-2">
        {reason && shown}
        <Input
          aria-label={`Reason for ${change.employeeName ?? 'this change'}`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className={cn(TAP_MD, 'text-base md:text-sm')}
        />
        <div className="flex gap-2">
          <Button type="button" size="sm" className={TAP_MD} disabled={pending || !text.trim()} onClick={save}>{pending ? 'Saving…' : 'Save'}</Button>
          <Button type="button" size="sm" variant="ghost" className={TAP_MD} disabled={pending} onClick={() => { setOpen(false); setError(null) }}>Cancel</Button>
        </div>
        {error && <p role="alert" className="text-xs text-danger-fg">{error}</p>}
      </div>
    )
  }
  if (!reason && canAddReason && needsReason(change)) {
    return <Button type="button" size="sm" variant="outline" className={TAP_MD} onClick={() => setOpen(true)}>Add reason</Button>
  }
  return shown
}
