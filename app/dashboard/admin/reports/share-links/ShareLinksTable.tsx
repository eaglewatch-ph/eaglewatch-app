'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { revokeShareToken, revokeExpiredShareTokens } from './actions'
import { SHARE_KIND_UI, type ShareKind, type ShareLinkRow } from './config'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium' }) : '—'

const STATUS_STYLE: Record<ShareLinkRow['status'], string> = {
  active: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  expired: 'bg-amber-50 text-amber-700 ring-amber-200',
  revoked: 'bg-zinc-100 text-zinc-500 ring-zinc-200',
}

const SHAPE_STYLE: Record<'sp' | 'det', string> = {
  sp: 'bg-blue-50 text-blue-700 ring-blue-200',
  det: 'bg-violet-50 text-violet-700 ring-violet-200',
}

const TH = 'px-3 py-2 text-left font-semibold uppercase tracking-wider text-[11px]'

export default function ShareLinksTable({
  kind, rows, canWrite, showAll,
}: {
  kind: ShareKind
  rows: ShareLinkRow[]
  canWrite: boolean
  showAll: boolean
}) {
  const safeRefresh = useSafeRefresh()
  // One transition per dialog: the revoke-one and revoke-all dialogs each pend on their own;
  // `pending` (either running) disables the row and toolbar triggers.
  const [revoking, startRevoke] = useTransition()
  const [revokingExpired, startRevokeExpired] = useTransition()
  const pending = revoking || revokingExpired
  // The row's target lives in its own state and a separate boolean drives `open`, so the title
  // (which names the link) does not blank while the dialog animates closed.
  const [revokeTarget, setRevokeTarget] = useState<{ token: string; label: string | null } | null>(null)
  const [revokeOpen, setRevokeOpen] = useState(false)
  const [revokeAllOpen, setRevokeAllOpen] = useState(false)
  const ui = SHARE_KIND_UI[kind]
  const expiredCount = rows.filter((r) => r.status === 'expired').length
  const colSpan = ui.showKind ? 9 : 8

  function revoke(token: string, label: string | null) {
    setRevokeTarget({ token, label })
    setRevokeOpen(true)
  }

  function runRevoke() {
    const target = revokeTarget
    if (!target) return
    startRevoke(async () => {
      try {
        const r = await revokeShareToken(kind, target.token)
        // The server answered: a connection-lost toast the user followed is stale. A returned error revalidated nothing, so a refresh owed by an
        // earlier rejected revoke (it may have landed) runs now; the ok path repaints below (bare, after a result).
        const refreshOwed = noteServerReached()
        if (!r.ok) { toast.error(r.error); if (refreshOwed) void safeRefresh(); return }
        // revoked === 0: the link was already revoked (or the token is gone) — nothing changed.
        if (r.data.revoked > 0) toast.success('Link revoked')
        else toast.info('Link was already revoked')
        void safeRefresh()
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'share-links:revoke')
        // The call itself rejected (network drop, deploy): the link may already be revoked. The rows come from
        // props, so one refresh shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Revoke', 'revoked')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setRevokeOpen(false)
      }
    })
  }

  function runRevokeExpired() {
    startRevokeExpired(async () => {
      try {
        const r = await revokeExpiredShareTokens(kind)
        const refreshOwed = noteServerReached() // as in runRevoke: ok repaints below, a returned error repaints only when a refresh was owed
        if (!r.ok) { toast.error(r.error); if (refreshOwed) void safeRefresh(); return }
        // DB-wide for the kind: the completed count can differ from the visible expired rows, or be 0.
        if (r.data.revoked > 0) toast.success(`${r.data.revoked} expired link${r.data.revoked === 1 ? '' : 's'} revoked`)
        else toast.info('No expired links were revoked')
        void safeRefresh()
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'share-links:revoke-expired')
        // As above: the bulk revoke may have landed with only the response lost; refresh once.
        toast.error(actionFailureText(e, maybeDoneText('Revoke', 'revoked')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setRevokeAllOpen(false)
      }
    })
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <Link href={showAll ? `?tab=${kind}` : `?tab=${kind}&show=all`} className={cn('inline-flex items-center text-blue-600 hover:text-blue-700', TAP_MD)}>
          {showAll ? 'Show active only' : 'Show all (incl. expired / revoked)'}
        </Link>
        <span className="text-gray-400">{rows.length} link{rows.length === 1 ? '' : 's'}</span>
        {canWrite && expiredCount > 0 && (
          <Button variant="outline" size="sm" className={cn('ml-auto', TAP_MD)} disabled={pending} onClick={() => setRevokeAllOpen(true)}>
            Revoke all expired
          </Button>
        )}
      </div>

      <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-xs text-gray-600">
            <tr>
              {ui.showKind && <th className={TH}>Kind</th>}
              <th className={TH}>{ui.primaryHeader}</th>
              <th className={TH}>Location</th>
              <th className={TH}>Created by</th>
              <th className={TH}>Created</th>
              <th className={TH}>Expires</th>
              <th className={TH}>Last viewed</th>
              <th className={TH}>Status</th>
              <th className={`${TH} text-right`}>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr><td colSpan={colSpan} className="px-4 py-6 text-center text-gray-400 text-xs">No share links.</td></tr>
            ) : rows.map((r) => {
              const label = r.primaryLabel ?? (r.primaryDateIso ? fmtDate(r.primaryDateIso) : '(no ref)')
              return (
                <tr key={r.token} className="border-t border-gray-100 align-top hover:bg-gray-50">
                  {ui.showKind && (
                    <td className="px-3 py-2">
                      <span className="block font-medium text-gray-900 text-xs">{r.kindLabel ?? '—'}</span>
                      {r.shape && (
                        <span className={`inline-flex rounded-full px-1.5 py-0.5 text-[10px] font-medium ring-1 mt-0.5 ${SHAPE_STYLE[r.shape]}`}>
                          {r.shape === 'sp' ? 'Store' : 'Det'}
                        </span>
                      )}
                    </td>
                  )}
                  <td className="px-3 py-2">
                    {r.primaryHref ? (
                      <Link href={r.primaryHref} className={cn('inline-flex items-center md:inline font-medium text-blue-600 hover:text-blue-700', TAP_MD)}>{label}</Link>
                    ) : (
                      <span className="font-medium text-gray-900">{label}</span>
                    )}
                    {r.primarySubtitle && <p className="text-xs text-gray-500">{r.primarySubtitle}</p>}
                  </td>
                  <td className="px-3 py-2 text-gray-700 text-xs">{r.location ?? '—'}</td>
                  <td className="px-3 py-2 text-gray-700 text-xs">{r.createdBy ?? '—'}</td>
                  <td className="px-3 py-2 text-gray-600 text-xs whitespace-nowrap"><PhtDateTime value={r.createdAt} preset="medium" /></td>
                  <td className="px-3 py-2 text-gray-600 text-xs whitespace-nowrap"><PhtDateTime value={r.expiresAt} preset="medium" /></td>
                  <td className="px-3 py-2 text-gray-600 text-xs whitespace-nowrap">{r.lastSeenAt ? formatPhtDateTime(r.lastSeenAt, 'medium') : 'Not opened'}</td>
                  <td className="px-3 py-2">
                    <span className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ${STATUS_STYLE[r.status]}`}>{r.status}</span>
                  </td>
                  <td className="px-3 py-2 text-right">
                    {canWrite && r.status === 'active' && (
                      <Button variant="destructive" size="sm" className={TAP_MD} disabled={pending} onClick={() => revoke(r.token, r.primaryLabel)}>Revoke</Button>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      <ConfirmActionDialog
        open={revokeOpen}
        onOpenChange={setRevokeOpen}
        title={`Revoke the share link for ${revokeTarget?.label ?? `this ${ui.revokeNoun}`}?`}
        description="The public page goes dead immediately."
        confirmLabel="Revoke"
        pendingLabel="Revoking…"
        pending={revoking}
        onConfirm={runRevoke}
      />
      <ConfirmActionDialog
        open={revokeAllOpen}
        onOpenChange={setRevokeAllOpen}
        title={`Revoke ALL expired ${ui.revokeNoun} share links?`}
        description="This marks every expired link as revoked."
        confirmLabel="Revoke"
        pendingLabel="Revoking…"
        pending={revokingExpired}
        onConfirm={runRevokeExpired}
      />
    </div>
  )
}
