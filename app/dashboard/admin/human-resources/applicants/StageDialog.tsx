'use client'

// app/dashboard/admin/human-resources/applicants/StageDialog.tsx
//
// One status change: asks for what the move needs (a reason, the missing documents, or the site), then saves.
// The database checks the same things again (`applicant_set_stage`).

import { useState } from 'react'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Textarea } from '@/components/ui/textarea'
import { LACKING_KEYS, STAGE_LABELS, type LackingKey, type StageKey } from '@/lib/applicants/types'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { LACKING_LABELS } from './applicants-config'

const SITE_SEARCH = { statusIn: DETACHMENT_ACTIVE_STATUSES }

export function moveLabel(from: StageKey, to: StageKey): string {
  if (from === to) return 'Change missing documents'
  if (to === 'new') return 'Reopen as New'
  if (to === 'endorsed') return 'Endorse to deployment'
  return STAGE_LABELS[to]
}

export default function StageDialog({
  from, to, currentLacking, busy, error, onClose, onSave,
}: {
  from: StageKey
  to: StageKey
  currentLacking: LackingKey[]
  busy: boolean
  error: string | null
  onClose: () => void
  onSave: (input: { reason: string | null; lacking: LackingKey[]; detachmentId: string | null }) => void
}) {
  const [reason, setReason] = useState('')
  const [lacking, setLacking] = useState<LackingKey[]>(from === 'requirement_completion' ? currentLacking : [])
  const [siteId, setSiteId] = useState<string | null>(null)

  const needsReason = to === 'failed' || to === 'backout' || from === 'failed' || from === 'backout' || (from === 'endorsed' && to === 'passed')
  const needsLacking = to === 'requirement_completion'
  const needsSite = to === 'endorsed'
  const ready = (!needsReason || !!reason.trim()) && (!needsLacking || lacking.length > 0) && (!needsSite || !!siteId)

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent
        className={needsSite ? 'overflow-visible' : 'max-h-[90dvh] overflow-y-auto'}
        // while the site list is open, Escape is the list's: the picker closes it, and the dialog stays
        onEscapeKeyDown={(e) => {
          if ((e.target as HTMLElement).closest('[data-site-picker]')?.querySelector('ul')) e.preventDefault()
        }}
      >
        <DialogHeader>
          <DialogTitle>{moveLabel(from, to)}</DialogTitle>
          <DialogDescription>Saving this status also ends today&apos;s place in the line, except when reopening as New.</DialogDescription>
        </DialogHeader>
        {needsReason && (
          <label className="flex flex-col gap-1 text-sm font-medium">
            Reason
            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} className="text-base md:text-sm" />
          </label>
        )}
        {needsLacking && (
          <fieldset className="space-y-1">
            <legend className="mb-1 text-sm font-medium">Missing documents</legend>
            {LACKING_KEYS.map((key) => (
              <label key={key} className={cn('flex items-center gap-2 text-sm', TAP_MD)}>
                {/* tap-ok: the wrapping <label> carries TAP_MD, so the whole row is the target */}
                <input
                  type="checkbox"
                  className="size-4"
                  checked={lacking.includes(key)}
                  onChange={(e) => setLacking((current) => (e.target.checked ? [...current, key] : current.filter((k) => k !== key)))}
                />
                {LACKING_LABELS[key]}
              </label>
            ))}
          </fieldset>
        )}
        {needsSite && (
          <div data-site-picker className="flex flex-col gap-1 text-sm font-medium">
            Site to endorse to
            <DetachmentPicker name="endorsed_site" searchOpts={SITE_SEARCH} onChange={(d) => setSiteId(d?.id ?? null)} />
          </div>
        )}
        {error && (
          <p role="alert" className="text-sm text-danger-fg">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            className={TAP_MD}
            disabled={busy || !ready}
            onClick={() => onSave({ reason: needsReason ? reason.trim() : null, lacking: needsLacking ? lacking : [], detachmentId: siteId })}
          >
            Save status
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
