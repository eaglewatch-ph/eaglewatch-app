'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { keepEarliestDeleteRest, resolveDuplicate, tagAsStartEnd } from './actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import LostPhotoNote, { type PhotoLostReason } from '@/components/reports/LostPhotoNote'
import PhotoThumb from '@/components/PhotoThumb'

type Row = {
  id: string
  submitted_at: string
  type: string
  shift: string | null
  detachment_id: string | null
  photo_url: string | null
  photo_lost_at?: string | null
  photo_lost_reason?: string | null
  latitude: number | null
  longitude: number | null
  /** An admin has edited this copy — "Keep earliest" leaves it for a person. */
  edited?: boolean
}

type Pair = {
  source: 'guard' | 'sa'
  person_id: string
  person_name: string
  detachment_name: string | null
  rows: Row[]
  gap_seconds: number
}

function fmtGap(s: number): string {
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.round(s / 60)}m`
  if (s < 86400) return `${(s / 3600).toFixed(1)}h`
  return `${(s / 86400).toFixed(1)}d`
}

function gapSeconds(rows: Row[]): number {
  if (rows.length < 2) return 0
  return Math.round((Date.parse(rows[rows.length - 1].submitted_at) - Date.parse(rows[0].submitted_at)) / 1000)
}

// What the open confirm dialog is about. Captured at click time (ids and the figures the copy quotes)
// and kept in its own state while a separate boolean drives `open`, so the title does not blank
// while the dialog animates closed.
type ConfirmTarget =
  | { kind: 'delete'; deleteId: string }
  | { kind: 'keep'; keepId: string; keepAt: string; deleteIds: string[]; skipped: number }
  | { kind: 'tag'; earlierId: string; laterId: string; earlierAt: string; laterAt: string; hours: number }

export default function DuplicatePairCard({ pair }: { pair: Pair }) {
  // Copies still active on this card. A delete removes only its own row; the
  // card reads "Resolved" once one copy is left (or after Tag as Start + End),
  // so a 7-copy group no longer collapses after its first delete.
  const [rows, setRows] = useState<Row[]>(pair.rows)
  // The page keys a card on its first row only, so a refresh that drops another copy (a delete whose response was lost) hands the SAME card a
  // smaller pair.rows. Resync when the SET of row ids changes (compared by value: a fresh array of the same ids, e.g. an unrelated re-render, leaves
  // the local removals of the success paths below alone).
  const idsKey = pair.rows.map((r) => r.id).join('|')
  const [seenIdsKey, setSeenIdsKey] = useState(idsKey)
  if (seenIdsKey !== idsKey) {
    setSeenIdsKey(idsKey)
    setRows(pair.rows)
  }
  const [tagged, setTagged] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // tone: green only when everything asked for was moved; amber when nothing or only part was.
  const [note, setNote] = useState<{ text: string; tone: 'ok' | 'warn' } | null>(null)
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const safeRefresh = useSafeRefresh()

  function ask(target: ConfirmTarget) {
    setConfirmTarget(target)
    setConfirmOpen(true)
  }

  function removeRows(ids: string[]) {
    const gone = new Set(ids)
    setRows((prev) => prev.filter((r) => !gone.has(r.id)))
  }

  // After a successful write: re-render the layout so the sidebar and Report
  // Tools tab badge (likelySoundoffDuplicates, a static count read once per
  // load) drop now, the same refresh the Trash and Post Proposals
  // queues use. A resolved group then leaves the list, so its confirmation
  // goes to a toast rather than the card that is about to unmount.
  async function afterWrite(resolved: string | null) {
    if (resolved) toast.success(resolved)
    await safeRefresh() // awaited: the card stays locked until the probe decides (see runTag)
  }
  const resolvedLabel = `Resolved ${pair.person_name} — ${pair.rows[0].type} ${pair.rows[0].shift ?? ''}`.trim()

  function deleteOne(deleteId: string) {
    ask({ kind: 'delete', deleteId })
  }
  async function runDeleteOne(deleteId: string) {
    setPending(true)
    setError(null)
    setNote(null)
    try {
      const res = await resolveDuplicate({ source: pair.source, deleteId })
      // The action returned (ok or a returned error): the server answered. `owed`: an earlier rejected call may have landed.
      const owed = noteServerReached()
      if (!res.ok) {
        const msg = res.error ?? 'Delete failed'
        setError(msg)
        toast.error(msg)
        if (owed) await safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
      } else {
        removeRows([deleteId])
        const left = rows.filter((r) => r.id !== deleteId)
        await afterWrite(left.length <= 1 ? resolvedLabel + (left[0] ? ` · kept ${formatPhtDateTime(left[0].submitted_at, 'medium')}` : '') : null)
      }
    } catch (e) {
      if (isNextRedirect(e)) return
      // Rule S: the call rejected, so the delete may already have landed. Fixed retry copy (never the caught text), a breadcrumb and one refresh.
      addBreadcrumbLazy('action.rejected', 'soundoff-duplicates:delete-one')
      const msg = actionFailureText(e, maybeDoneText('Delete', 'done'))
      setError(msg)
      toast.error(msg)
      if (!isSignedOutRejection(e)) await safeRefresh() // awaited: the card stays locked until the probe decides (see runTag)
    } finally {
      setPending(false)
      setConfirmOpen(false)
    }
  }

  // 3+ copies: keep the earliest, trash the rest in one locked SQL call.
  // Admin-edited copies are skipped there, so they are not offered here.
  const rest = rows.slice(1).filter((r) => !r.edited)
  function keepEarliest() {
    ask({
      kind: 'keep',
      keepId: rows[0].id,
      keepAt: rows[0].submitted_at,
      deleteIds: rest.map((r) => r.id),
      skipped: rows.length - 1 - rest.length,
    })
  }
  async function runKeepEarliest(t: Extract<ConfirmTarget, { kind: 'keep' }>) {
    setPending(true)
    setError(null)
    setNote(null)
    try {
      const res = await keepEarliestDeleteRest({ source: pair.source, keepId: t.keepId, deleteIds: t.deleteIds })
      // The action returned (ok or a returned error): the server answered. `owed`: an earlier rejected call may have landed.
      const owed = noteServerReached()
      if (!res.ok) {
        setError(res.error)
        toast.error(res.error)
        if (owed) await safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
        return
      }
      removeRows(res.deletedIds)
      const gone = new Set(res.deletedIds)
      const remaining = rows.filter((r) => !gone.has(r.id))
      await afterWrite(remaining.length <= 1 ? `${resolvedLabel} · kept ${formatPhtDateTime(t.keepAt, 'medium')}` : null)
      const left = res.skippedEditedIds.length + res.skippedOtherIds.length
      setNote({
        text:
          `Moved ${res.deletedIds.length} to Trash.` +
          (left ? ` ${left} skipped — edited by an admin, changed since this page loaded, or sit in a submitted payroll period.` : ''),
        tone: res.deletedIds.length === 0 || left > 0 ? 'warn' : 'ok',
      })
    } catch (e) {
      if (isNextRedirect(e)) return
      // Rule S: the call rejected, so the delete may already have landed. Fixed retry copy (never the caught text), a breadcrumb and one refresh.
      addBreadcrumbLazy('action.rejected', 'soundoff-duplicates:keep-earliest')
      const msg = actionFailureText(e, maybeDoneText('Delete', 'done'))
      setError(msg)
      toast.error(msg)
      if (!isSignedOutRejection(e)) await safeRefresh() // awaited: the card stays locked until the probe decides (see runTag)
    } finally {
      setPending(false)
      setConfirmOpen(false)
    }
  }

  // The group has 2+ rows sorted by submitted_at. The earliest becomes the
  // start of duty; the latest becomes the end. Hours rendered is derived
  // server-side from the gap (rounded to 0.5h).
  const gap = gapSeconds(rows)
  const earliest = rows[0]
  const latest = rows[rows.length - 1]
  function convertToStartEnd() {
    ask({
      kind: 'tag',
      earlierId: earliest.id,
      laterId: latest.id,
      earlierAt: earliest.submitted_at,
      laterAt: latest.submitted_at,
      hours: Math.round(gap / 3600 * 2) / 2,
    })
  }
  async function runTag(t: Extract<ConfirmTarget, { kind: 'tag' }>) {
    setPending(true)
    setError(null)
    try {
      const res = await tagAsStartEnd({
        source: pair.source,
        earlierId: t.earlierId,
        laterId: t.laterId,
      })
      // The action returned (ok or a returned error): the server answered. `owed`: an earlier rejected call may have landed.
      const owed = noteServerReached()
      if (!res.ok) {
        const msg = res.error ?? 'Tag failed'
        setError(msg)
        toast.error(msg)
        if (owed) await safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
      } else {
        setTagged(true)
        await afterWrite(resolvedLabel)
      }
    } catch (e) {
      if (isNextRedirect(e)) return
      // Rule S: the call rejected, so the retag may already have landed. Fixed retry copy (never the caught text), a breadcrumb and one refresh.
      addBreadcrumbLazy('action.rejected', 'soundoff-duplicates:tag')
      const msg = actionFailureText(e, maybeDoneText('Tag', 'done'))
      setError(msg)
      toast.error(msg)
      if (!isSignedOutRejection(e)) await safeRefresh() // awaited like the returned-error paths: the card stays locked until the probe decides
    } finally {
      setPending(false)
      setConfirmOpen(false)
    }
  }

  // One dialog serves the three prompts; its copy comes from the target captured at click time.
  const dialogCopy = (() => {
    const t = confirmTarget
    if (t?.kind === 'keep') {
      return {
        title: `Keep the earliest copy (${formatPhtDateTime(t.keepAt, 'medium')}) and move the other ${t.deleteIds.length} to Trash?`,
        description:
          (t.skipped ? `${t.skipped} copy edited by an admin will be left for you to decide. ` : '') +
          'Deleted copies can be restored from Trash.',
        confirmLabel: 'Move to Trash', pendingLabel: 'Moving…',
      }
    }
    if (t?.kind === 'tag') {
      return {
        title: 'Tag the earlier sound-off as Start of Duty and the later one as End of Duty?',
        description:
          `Earlier: ${formatPhtDateTime(t.earlierAt, 'medium')}. Later: ${formatPhtDateTime(t.laterAt, 'medium')}. ` +
          `Hours rendered will be set to ${t.hours} hr (the gap between them).`,
        confirmLabel: 'Tag', pendingLabel: 'Tagging…',
      }
    }
    return {
      title: 'Move this sound-off to Trash?',
      description: 'You can restore it from Trash if needed.',
      confirmLabel: 'Move to Trash', pendingLabel: 'Moving…',
    }
  })()
  function runConfirmed() {
    const t = confirmTarget
    if (!t) return
    if (t.kind === 'delete') void runDeleteOne(t.deleteId)
    else if (t.kind === 'keep') void runKeepEarliest(t)
    else void runTag(t)
  }

  if (tagged || rows.length <= 1) {
    return (
      <div role="status" className="bg-green-50 border border-green-200 rounded-lg px-4 py-3 text-sm text-green-800">
        ✓ Resolved {pair.person_name} — {pair.rows[0].type} {pair.rows[0].shift ?? ''}
        {!tagged && rows.length === 1 ? ` · kept ${formatPhtDateTime(rows[0].submitted_at, 'medium')}` : ''}
      </div>
    )
  }

  const isLikelyOk = gap >= 6 * 3600
  // Tag is only right for two Starts (the second meant as the End) — see
  // tagAsStartEnd. Two Ends are usually two different shifts' closes.
  const canTag = rows.length === 2 && rows.every((r) => r.type === 'start')
  const canKeepEarliest = rows.length >= 3

  return (
    <div className="bg-white border border-gray-200 rounded-lg overflow-hidden">
      <div className={`px-4 py-3 border-b ${isLikelyOk ? 'bg-amber-50 border-amber-200' : 'bg-gray-50 border-gray-200'}`}>
        <div className="flex items-baseline justify-between gap-3 flex-wrap">
          <div>
            <p className="font-semibold text-gray-900">{pair.person_name}</p>
            <p className="text-xs text-gray-500 mt-0.5">
              {pair.source === 'guard' ? 'Guard' : 'SA'}
              {pair.detachment_name ? ` · ${pair.detachment_name}` : ''}
              {' · '}
              <span className="font-mono">{rows[0].type}</span>
              {rows[0].shift ? ` (${rows[0].shift})` : ''}
              {rows.length > 2 ? ` · ${rows.length} copies` : ''}
            </p>
          </div>
          <div className="text-right">
            <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${
              isLikelyOk ? 'bg-amber-100 text-amber-800' : 'bg-red-100 text-red-700'
            }`}>
              Gap {fmtGap(gap)}
            </span>
            {isLikelyOk && (
              <p className="text-[10px] text-amber-700 mt-1">
                Likely two real shifts — review carefully
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-gray-100">
        {rows.map((r, i) => (
          <div key={r.id} className="p-4 space-y-2">
            <p className="text-sm font-medium text-gray-800">
              <PhtDateTime value={r.submitted_at} preset="medium" />
              {canKeepEarliest && i === 0 && (
                <span className="ml-2 text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-green-100 text-green-800">Earliest</span>
              )}
              {r.edited && (
                <span className="ml-2 text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800">Edited by an admin</span>
              )}
            </p>
            {r.photo_url && r.photo_lost_at ? (
              <div className="w-full h-48 rounded-md border border-dashed border-gray-200 flex items-center justify-center">
                <LostPhotoNote reason={r.photo_lost_reason as PhotoLostReason} />
              </div>
            ) : r.photo_url ? (
              <PhotoThumb
                src={r.photo_url}
                alt="Sound-off photo"
                // "All same-day pairs" renders ~400 cards; only fetch what scrolls into view.
                loading="lazy"
                decoding="async"
                className="w-full h-48 object-cover rounded-md border border-gray-200"
              />
            ) : (
              <div className="w-full h-48 rounded-md border border-dashed border-gray-200 flex items-center justify-center text-xs text-gray-400">
                No photo
              </div>
            )}
            {r.latitude != null && r.longitude != null && (
              <p className="text-[11px] text-gray-500 font-mono">
                <a
                  href={`https://www.google.com/maps?q=${r.latitude},${r.longitude}`}
                  target="_blank" rel="noopener noreferrer"
                  className={cn(TAP_MD, 'inline-flex items-center md:inline underline hover:text-gray-700')}
                >
                  {r.latitude.toFixed(5)}, {r.longitude.toFixed(5)} ↗
                </a>
              </p>
            )}
            <button
              onClick={() => deleteOne(r.id)}
              disabled={pending}
              className={cn(TAP_MD, 'w-full mt-2 px-3 py-1.5 text-sm font-medium text-red-700 border border-red-200 rounded-md hover:bg-red-50 disabled:opacity-50')}
            >
              Delete this one
            </button>
          </div>
        ))}
      </div>

      {canKeepEarliest && (
        <div className="px-4 py-3 border-t border-gray-100 bg-gray-50/40 flex flex-wrap items-center justify-end gap-2">
          {rest.length === 0 && (
            <span className="text-xs text-gray-500 mr-auto">Every other copy was edited by an admin — delete them one by one if they are repeats.</span>
          )}
          <button
            onClick={keepEarliest}
            disabled={pending || rest.length === 0}
            className={cn(TAP_MD, 'px-3 py-1.5 text-sm font-medium text-white bg-red-600 hover:bg-red-700 rounded-md disabled:opacity-50')}
          >
            Keep earliest, delete the rest{rest.length ? ` (${rest.length})` : ''}
          </button>
        </div>
      )}

      {canTag && (
        <div className="px-4 py-3 border-t border-gray-100 bg-gray-50/40 flex items-center justify-end gap-2">
          <button
            onClick={convertToStartEnd}
            disabled={pending}
            className={cn(TAP_MD, 'px-3 py-1.5 text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md disabled:opacity-50')}
          >
            Tag as Start + End
          </button>
        </div>
      )}

      {note && (
        <div
          role="status"
          className={cn(
            'px-4 py-2 border-t text-xs',
            note.tone === 'ok' ? 'bg-green-50 border-green-200 text-green-800' : 'bg-amber-50 border-amber-200 text-amber-800',
          )}
        >
          {note.text}
        </div>
      )}

      {error && (
        <div role="alert" className="px-4 py-2 bg-red-50 border-t border-red-200 text-xs text-red-700">{error}</div>
      )}

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={dialogCopy.title}
        description={dialogCopy.description}
        confirmLabel={dialogCopy.confirmLabel}
        pendingLabel={dialogCopy.pendingLabel}
        pending={pending}
        onConfirm={runConfirmed}
      />
    </div>
  )
}
