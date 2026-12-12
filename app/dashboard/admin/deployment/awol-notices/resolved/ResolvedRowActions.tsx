'use client'

// app/dashboard/admin/deployment/awol-notices/resolved/ResolvedRowActions.tsx
//
// The "Action ···" menu of a Resolved row. A closed case is read-only for everything EXCEPT post-closure
// delivery outcomes (a 4th "permanent" letter's RR card, or a returned-mail notice, can still arrive after the case closed),
// so this is a strict subset of active/RowActionsMenu.tsx: no Queue re-mail / Stop chasing / Clear / case-level actions.
//
// Same shape as the Active menu: dialogs, the proof file picker and every server call live in ResolvedNoticesClient (one
// instance for the whole list); an item just says which action, for which row and notice.

import { Fragment } from 'react'
import { FileText, Paperclip, Eye, CheckCircle2, MailX, Undo2, Gavel, Link as LinkIcon } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { copyAppLink } from '@/components/CopyLinkButton'
import type { ResolvedRow } from './ResolvedNoticesClient'
import { TAP_MD } from '@/lib/ui/tap-target'

/** What a menu item (or the row's main button) asks the page to do. */
export type RowActionKind =
  | 'markDelivered' | 'return' | 'cancelRemail' | 'upload' | 'viewProof' | 'viewLetter' | 'discipline'
export type OnRowAction = (kind: RowActionKind, row: ResolvedRow, noticeId?: string) => void

export const RESOLVED_BASE_PATH = '/dashboard/admin/deployment/awol-notices/resolved'

const ORDINALS = ['1st', '2nd', '3rd', '4th']

/** The case-level discipline step the menu (and the main button) may offer: filing is a closed-permanent catch-up only, and
 *  only when the link check could be read (a failed check would otherwise offer a second filing for a case that has one). */
export function canFileDiscipline(row: ResolvedRow, canEdit: boolean, disciplineCheckFailed: boolean): boolean {
  return canEdit && row.outcome === 'permanent' && !row.linkedIas && !disciplineCheckFailed
}

export default function ResolvedRowActions({ row, canEdit, onAction, busy = false, disciplineCheckFailed = false }: {
  row: ResolvedRow
  /** Deployment edit right: false keeps only the read items (copy link, view discipline case / proof / letter). */
  canEdit: boolean
  onAction: OnRowAction
  /** A row action is in flight: the items that call the server are disabled (the page would otherwise drop the click). */
  busy?: boolean
  /** The discipline-link read failed: "File discipline case…" is not offered (the case may already have one). */
  disciplineCheckFailed?: boolean
}) {
  // Keeps the menu open under the dialog the page is about to mount.
  const open = (kind: RowActionKind, noticeId?: string) => (e: Event) => {
    e.preventDefault()
    onAction(kind, row, noticeId)
  }
  const run = (kind: RowActionKind, noticeId?: string) => () => onAction(kind, row, noticeId)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" aria-label={`Action ··· for ${row.name}`} className={TAP_MD}>
          Action ···
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuItem onClick={() => copyAppLink(`${RESOLVED_BASE_PATH}?employeeId=${row.employeeId}`, 'Case link')}>
          <LinkIcon className="w-3.5 h-3.5 mr-2" />
          Copy case link
        </DropdownMenuItem>
        {row.linkedIas ? (
          <DropdownMenuItem
            onClick={() => window.open(`/dashboard/admin/discipline-cases?case=${row.linkedIas!.id}`, '_blank', 'noopener')}
          >
            <Gavel className="w-3.5 h-3.5 mr-2" />
            View discipline case
          </DropdownMenuItem>
        ) : canFileDiscipline(row, canEdit, disciplineCheckFailed) ? (
          <DropdownMenuItem onSelect={open('discipline')}>
            <Gavel className="w-3.5 h-3.5 mr-2" />
            File discipline case…
          </DropdownMenuItem>
        ) : null}

        {row.noticeItems.map((notice, idx) => (
          <Fragment key={notice.id}>
            <DropdownMenuSeparator />
            <div className="px-2 py-1 text-xs font-semibold text-muted-foreground select-none">
              {ORDINALS[idx] ?? `Notice ${notice.sequence}`} notice
            </div>

            {canEdit && (
              <>
                <DropdownMenuItem disabled={busy} onSelect={open('markDelivered', notice.id)}>
                  <CheckCircle2 className="w-3.5 h-3.5 mr-2" />
                  Mark delivered…
                </DropdownMenuItem>

                <DropdownMenuItem
                  disabled={busy}
                  onSelect={open('return', notice.id)}
                  className="text-warning-fg focus:text-warning-fg focus:bg-warning-bg"
                >
                  <MailX className="w-3.5 h-3.5 mr-2" />
                  Mark returned…
                </DropdownMenuItem>
              </>
            )}

            {canEdit && notice.returnedResolution === 'remail_queued' && (
              <DropdownMenuItem
                disabled={busy}
                onSelect={open('cancelRemail', notice.id)}
                className="text-destructive focus:text-destructive focus:bg-destructive/10"
              >
                <Undo2 className="w-3.5 h-3.5 mr-2" />
                Cancel queued re-mail…
              </DropdownMenuItem>
            )}

            {canEdit && (
              <DropdownMenuItem disabled={busy} onClick={run('upload', notice.id)}>
                <Paperclip className="w-3.5 h-3.5 mr-2" />
                {notice.proofPath ? 'Replace delivery proof' : 'Upload delivery proof'}
              </DropdownMenuItem>
            )}

            {notice.proofPath && (
              <DropdownMenuItem disabled={busy} onClick={run('viewProof', notice.id)}>
                <Eye className="w-3.5 h-3.5 mr-2" />
                View proof
              </DropdownMenuItem>
            )}

            {notice.pdfPath && (
              <DropdownMenuItem disabled={busy} onClick={run('viewLetter', notice.id)}>
                <FileText className="w-3.5 h-3.5 mr-2" />
                View letter
              </DropdownMenuItem>
            )}
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
