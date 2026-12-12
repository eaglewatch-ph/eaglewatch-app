'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { ACK_BY_NAME_MAX } from '@/lib/idof/confirmed-by-name'
import { markIdofAccountingToday } from './idofs/actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Kind = 'informed' | 'confirmed'
const LABEL: Record<Kind, string> = { informed: 'Sent', confirmed: 'Acknowledged' }

/** "2026-10-30" -> "10-30" (the column is narrow; the title carries the full date). */
function shortDate(d: string): string {
  return d.slice(5)
}

/** The ledger's Accounting cell: each date once set, a one-click "<Kind> today" button while it is blank.
 *  Buttons need edit rights AND a row IDOF owns; report-owned rows (the report is their only writer) and
 *  read-only users see dates only. Changing or clearing a date stays in the edit form. The inner cell is keyed
 *  by the saved dates, so a refreshed row remounts it and drops any local copy; the typed "acknowledged by"
 *  draft lives out here so it survives that remount ("Sent today" refreshes the row before "Acknowledged today"). */
export default function IdofAccountingCell(props: CellProps) {
  const [ackName, setAckName] = useState('')
  const key = `${props.informedAt ?? ''}:${props.informedBy ?? ''}:${props.confirmedAt ?? ''}:${props.confirmedByName ?? ''}`
  return <AccountingCellBody key={key} {...props} ackName={ackName} setAckName={setAckName} />
}

type CellProps = {
  detachmentId: string
  idofId: string
  informedAt: string | null
  /** Display name of whoever sent the line to Accounting; null when unknown (older rows, system stamps). */
  informedBy?: string | null
  confirmedAt: string | null
  /** Free-text name of who at Accounting acknowledged the line; null when not recorded. */
  confirmedByName?: string | null
  canEdit: boolean
  reportOwned: boolean
}

function AccountingCellBody({ detachmentId, idofId, informedAt, informedBy = null, confirmedAt, confirmedByName = null, canEdit, reportOwned, ackName, setAckName }: CellProps & {
  ackName: string
  setAckName: (v: string) => void
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()
  // Authoritative dates returned by the action (also on an error), shown until the page re-renders with the same.
  const [local, setLocal] = useState<{ informed: string | null; confirmed: string | null; informedBy: string | null; confirmedByName: string | null } | null>(null)
  const informed = local ? local.informed : informedAt
  const informedByShown = local ? local.informedBy : informedBy
  const confirmed = local ? local.confirmed : confirmedAt
  const confirmedByShown = local ? local.confirmedByName : confirmedByName
  const editable = canEdit && !reportOwned

  function mark(kind: Kind) {
    const name = kind === 'confirmed' ? ackName.trim() : ''
    startTransition(async () => {
      try {
        const res = name
          ? await markIdofAccountingToday(detachmentId, idofId, kind, name)
          : await markIdofAccountingToday(detachmentId, idofId, kind)
        if (res.informed !== undefined || res.confirmed !== undefined) {
          setLocal({ informed: res.informed ?? null, confirmed: res.confirmed ?? null, informedBy: res.informedBy ?? null, confirmedByName: res.confirmedByName ?? null })
        }
        // The server answered: an ok revalidates the detachment page, a returned error does not, so a refresh owed by an earlier rejected mark
        // (it may have landed) runs after the error. Awaited inside the transition: `pending` locks the buttons until it settles.
        const refreshOwed = noteServerReached()
        if ('error' in res) { toast.error(res.error); if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT }); return }
        if (res.changed.length === 0) toast.info(`${LABEL[kind]} date was already set`)
        else toast.success(`${LABEL[kind]} date saved`)
        if (kind === 'confirmed') setAckName('')
      } catch (err) {
        if (isNextRedirect(err)) return
        addBreadcrumbLazy('action.rejected', 'detachments:idof-accounting-mark')
        // The write may have landed with only the response lost: refresh once so the cell shows the truth.
        toast.error(actionFailureText(err, "Couldn't save the accounting date. Please try again."))
        // Awaited inside the transition (`pending` is the lock); the typed acknowledger name stays on screen, so an unreachable server says so.
        if (!isSignedOutRejection(err)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  function part(kind: Kind, date: string | null) {
    if (date) {
      // The sent date also says who sent it, once known (older rows and system stamps have no name).
      const title = kind === 'informed' && informedByShown
        ? `Sent to Accounting ${date} by ${informedByShown}`
        : kind === 'confirmed' && confirmedByShown
          ? `Acknowledged ${date} by ${confirmedByShown}`
          : `${LABEL[kind]} ${date}`
      return <span title={title}>{LABEL[kind]} {shortDate(date)}</span>
    }
    if (!editable) return <span className="text-gray-400">{LABEL[kind]} —</span>
    const button = (
      <button
        type="button"
        disabled={pending}
        onClick={() => mark(kind)}
        className={cn(TAP_MD, 'px-1.5 py-0.5 bg-white border border-gray-300 text-gray-700 rounded text-[11px] hover:bg-gray-100 disabled:opacity-50 whitespace-nowrap')}
      >
        {LABEL[kind]} today
      </button>
    )
    if (kind !== 'confirmed') return button
    // The acknowledging person is usually not an app user, so the name is typed (optional).
    return (
      <div className="flex flex-col items-start gap-1">
        {button}
        <input
          type="text"
          value={ackName}
          maxLength={ACK_BY_NAME_MAX}
          disabled={pending}
          onChange={(ev) => setAckName(ev.target.value)}
          onKeyDown={(ev) => { if (ev.key === 'Enter') { ev.preventDefault(); mark(kind) } }}
          placeholder="Acknowledged by (optional)"
          aria-label="Acknowledged by (optional)"
          autoComplete="off"
          className={cn(TAP_MD, 'w-36 px-1.5 py-0.5 border border-gray-300 rounded text-[11px] placeholder:text-gray-400 disabled:opacity-50')}
        />
      </div>
    )
  }

  return (
    <div className="flex flex-col items-start gap-1 text-xs leading-tight whitespace-nowrap">
      {part('informed', informed)}
      {part('confirmed', confirmed)}
    </div>
  )
}
