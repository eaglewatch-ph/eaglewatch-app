// components/post-proposals/ApplyChangesDialog.tsx — what an admin confirms before
// "Apply changes" makes the editor's changes live: how many, the IDOF to link when
// duty hours change, and whether to turn DAR on. Mounted only while open, so each
// opening starts from the current IDOF with the DAR box off.
'use client'

import { useState } from 'react'
import Link from 'next/link'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { TAP_MD, TAP_SELECT_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { IdofEntry } from '@/types/master-lists'
import { idofOptionLabel, suggestIdofEntryId } from '@/lib/post-proposals/gate'
import { DAR_TICK_TEXT, ENABLE_DAR_NO_POSTS_TEXT } from '@/lib/post-proposals/dar-posts'
import type { ProposalItem } from '@/lib/post-proposals/types'

/** "3 new · 2 changed · 1 deactivated" */
function changeCountText(items: ProposalItem[]): string {
  const counts = [['create', 'new'], ['update', 'changed'], ['reactivate', 'brought back'], ['deactivate', 'deactivated']] as const
  return counts.map(([op, word]) => [items.filter(i => i.op === op).length, word] as const)
    .filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(' · ')
}

export type ApplyChangesDialogProps = {
  items: ProposalItem[]
  /** Duty hours change, so the approval needs a linked IDOF. */
  hoursChanged: boolean
  idofs: IdofEntry[]
  todayStr: string
  /** The IDOF the saved draft already links, if any. */
  linkedIdofId: string | null
  detachmentId: string
  /** The saved draft, when there is one. */
  proposalId: string | null
  /** Unsaved changes would be lost by leaving the page to file an IDOF. */
  unsaved: boolean
  darOn: boolean
  /** Ticking the DAR box would switch DAR on at a site these changes leave with no active post. */
  noPostsIfEnabled: boolean
  onCancel: () => void
  onConfirm: (choice: { idofEntryId: string | null; enableDar: boolean }) => void
}

export function ApplyChangesDialog(props: ApplyChangesDialogProps) {
  const { items, hoursChanged, idofs, todayStr, linkedIdofId, detachmentId, proposalId, unsaved, darOn, noPostsIfEnabled, onCancel, onConfirm } = props
  const [idofEntryId, setIdofEntryId] = useState(() => linkedIdofId ?? suggestIdofEntryId(idofs, todayStr) ?? '')
  const [darTicked, setDarTicked] = useState(false)
  const enableDar = darTicked && !darOn
  const blocked = hoursChanged && !idofEntryId ? 'Duty hours change, so an IDOF has to be linked.'
    : enableDar && noPostsIfEnabled ? ENABLE_DAR_NO_POSTS_TEXT
      : null

  return (
    <Dialog open onOpenChange={open => { if (!open) onCancel() }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Apply changes</DialogTitle>
          <DialogDescription>{changeCountText(items)}. The posts change at once.</DialogDescription>
        </DialogHeader>

        {hoursChanged && (idofs.length > 0 ? (
          <label className="flex flex-col gap-1 text-sm text-foreground">
            IDOF for the new duty hours
            <select
              value={idofEntryId} onChange={e => setIdofEntryId(e.target.value)}
              className={cn(TAP_SELECT_MD, 'w-full rounded border border-input bg-background px-1 text-base md:text-sm')}
            >
              {!idofEntryId && <option value="">Choose an IDOF</option>}
              {idofs.map(e => <option key={e.id} value={e.id}>{idofOptionLabel(e)}</option>)}
            </select>
          </label>
        ) : (
          <div className="space-y-1 text-sm text-foreground">
            <p>No IDOF is on file for this site.</p>
            {unsaved ? <p className="text-muted-foreground">Save your draft first, then open Apply changes again to file an IDOF.</p> : (
              <Link
                href={`/dashboard/admin/clients/detachments/${detachmentId}/idofs/new${proposalId ? `?fromProposal=${proposalId}` : ''}`}
                className={cn(TAP_MD, 'inline-flex items-center font-medium text-link underline')}
              >
                File an IDOF
              </Link>
            )}
          </div>
        ))}

        {!darOn && (
          <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm text-foreground')}>
            <Checkbox className={TAP_SLOP_FIXED_MD} checked={darTicked} onCheckedChange={v => setDarTicked(v === true)} />
            {DAR_TICK_TEXT}
          </label>
        )}

        {blocked && <p className="text-sm text-danger-fg">{blocked}</p>}

        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} onClick={onCancel}>Cancel</Button>
          <Button
            type="button" className={TAP_MD} disabled={blocked !== null}
            onClick={() => onConfirm({ idofEntryId: hoursChanged ? idofEntryId || null : null, enableDar })}
          >
            Apply changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
