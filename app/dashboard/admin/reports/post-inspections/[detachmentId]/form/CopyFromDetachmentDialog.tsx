'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader,
  DialogTitle, DialogTrigger,
} from '@/components/ui/dialog'
import type { CopySource } from '@/lib/post-inspections/load-form'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { copyInspectionTemplateFrom } from './actions'

export default function CopyFromDetachmentDialog({
  detachmentId, copySources, hasDraftWithQuestions, open: openProp, onOpenChange: onOpenChangeProp,
}: {
  detachmentId: string
  copySources: CopySource[]
  hasDraftWithQuestions: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const safeRefresh = useSafeRefresh()
  const controlled = openProp !== undefined
  const [openState, setOpenState] = useState(false)
  const open = controlled ? openProp : openState
  const setOpen = (o: boolean) => {
    if (controlled) onOpenChangeProp?.(o)
    else setOpenState(o)
  }
  const [source, setSource] = useState<CopySource | null>(null)
  const [pending, startTransition] = useTransition()

  const copy = () => {
    if (!source) return
    startTransition(async () => {
      const res = await copyInspectionTemplateFrom(detachmentId, source.detachment_id, hasDraftWithQuestions)
      if (res?.error) toast.error(res.error)
      else {
        toast.success(`Copied ${source.detachment_name}’s form into a new draft`)
        setOpen(false)
        void safeRefresh()
      }
    })
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setSource(null) }}>
      {!controlled && (
        <DialogTrigger asChild>
          <Button size="sm" variant="outline" className={TAP_MD} disabled={copySources.length === 0}>
            {copySources.length === 0 ? 'No published forms to copy yet' : 'Copy from detachment…'}
          </Button>
        </DialogTrigger>
      )}
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Copy a published form</DialogTitle>
          <DialogDescription>
            {source
              ? `Copies ${source.detachment_name}’s published v${source.version_no} (${source.question_count} questions) into a fresh draft here${hasDraftWithQuestions ? ', replacing the current draft' : ''}. Their form is not affected.`
              : 'Pick the detachment to copy from.'}
          </DialogDescription>
        </DialogHeader>
        {!source ? (
          <div className="max-h-72 divide-y overflow-y-auto rounded-md border">
            {copySources.map((s) => (
              <button
                key={s.template_id}
                type="button"
                className={cn('flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-muted/50', TAP_MD)}
                onClick={() => setSource(s)}
              >
                <span className="truncate font-medium">{s.detachment_name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  v{s.version_no} · {s.question_count} questions
                </span>
              </button>
            ))}
          </div>
        ) : (
          <DialogFooter className="gap-2">
            <Button variant="ghost" className={TAP_MD} disabled={pending} onClick={() => setSource(null)}>Back</Button>
            <Button className={TAP_MD} disabled={pending} onClick={copy}>
              {hasDraftWithQuestions ? 'Replace draft with copy' : 'Copy into new draft'}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}
