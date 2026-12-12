'use client'

// The "Sub-detachments" tab's panel. Mounted in the detachment page's Sub-detachments tab, OUTSIDE the edit form (the
// form passes it through `subDetachmentsSlot`). Two modes: `pool` (a main or a standalone detachment: who is pooled
// under it, Remove, and a checklist of eligible detachments to add) and `sub` (a read-only list of the other subs in
// this sub's pool). Writes go through the link/unlink server actions, which carry their own gates and audit; the page
// is heavy, so success is a single safe refresh (the actions deliberately don't revalidatePath). Busy state is per
// row, not one transition, so one slow unlink never freezes the other rows or the Add control.

import { useMemo, useState } from 'react'
import Link from 'next/link'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, loadFailedText, maybeDoneText } from '@/lib/ui/failure-text'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { STATUS_LABELS } from '@/lib/detachments/filter'
import type { DetachmentStatus } from '@/types/master-lists'
import { linkSubDetachments, unlinkSubDetachment } from './sub-detachment-actions'
import { MAX_LINK_BATCH } from './sub-detachment-limits'
import type { SubCandidate } from './sub-candidates'
import SubSiteSearch from './SubSiteSearch'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

/** onDuty / incoming: undefined = not loaded (nothing shown), null = the read failed (shown as a dash, never a 0). */
export type SubDetachmentRow = {
  id: string; name: string; status: string; city: string | null
  onDuty?: number | null; incoming?: number | null
}

type Props = {
  mainId: string
  /** pool = a main or a standalone detachment (list + Remove + checklist); sub = the other subs of this one's pool. */
  mode: 'pool' | 'sub'
  subs: SubDetachmentRow[]
  /** Pre-filtered by the server: same company + area, top-level, live, not the main office, no subs of their own. */
  candidates: SubCandidate[]
  candidatesFailed: boolean
  /** The server's read of `subs` failed: say so instead of showing an empty list as "none". */
  subsFailed?: boolean
  /** False for an admin whose classification can't edit Clients: the list stays, Add / Remove go. */
  canEdit: boolean
  mainName?: string | null
  /** The combined roster of this pool's live members; null / absent hides the link. */
  rosterHref?: string | null
  /** Changes on every server render of the page: re-reads anything derived from the main's own state (SubSiteSearch). */
  renderKey?: string
}

type Failure = { id: string; name: string; error: string }

const FILTER_FROM = 10
const CARD = 'rounded-xl border border-gray-200 bg-white p-4 space-y-3'

const statusLabel = (s: string): string => STATUS_LABELS[s as DetachmentStatus] ?? s

function rowBody(s: SubDetachmentRow) {
  return (
    <span className="flex flex-wrap items-center gap-x-2 min-w-0">
      <Link
        href={`/dashboard/admin/clients/detachments/${s.id}`}
        className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-600 hover:underline')}
      >
        {s.name}
      </Link>
      <span className="text-xs text-gray-500">{statusLabel(s.status)}</span>
      {s.city && <span className="text-xs text-gray-500">{s.city}</span>}
      {s.onDuty !== undefined && (
        <span className="text-xs text-gray-600">
          {s.onDuty === null ? 'On duty —' : `On duty ${s.onDuty}${s.incoming ? ` · ${s.incoming} incoming` : ''}`}
        </span>
      )}
    </span>
  )
}

const ON_DUTY_NOTE = 'On-duty counts are for each site only. Coverage is judged for the whole pool, on the main detachment.'
const SUGGESTED_HINT = 'Suggested means its name matches this detachment plus a scope word such as ADHOC - the same hint as Suggested groupings on the list page.'
const hasCounts = (subs: SubDetachmentRow[]) => subs.some((s) => s.onDuty !== undefined)

function RosterLink({ href }: { href: string | null | undefined }) {
  if (!href) return null
  return (
    <Link href={href} className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-blue-600 hover:underline')}>
      Open pooled roster
    </Link>
  )
}

export default function SubDetachmentsPanel({ mainId, mode, subs, candidates, candidatesFailed, subsFailed = false, canEdit, mainName, rosterHref, renderKey }: Props) {
  const safeRefresh = useSafeRefresh()
  const [err, setErr] = useState<string | null>(null)
  // Row being unlinked (captured at click time so the dialog copy survives its close animation) + the dialog's visibility.
  const [target, setTarget] = useState<SubDetachmentRow | null>(null)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [ticked, setTicked] = useState<Set<string>>(() => new Set())
  const [itemErr, setItemErr] = useState<Record<string, string>>({})
  const [summary, setSummary] = useState<string | null>(null)
  // Kept apart from `candidates`: a row that failed because someone linked it elsewhere leaves the candidate list on
  // the very refresh this Add triggers, and its reason must survive that.
  const [failures, setFailures] = useState<Failure[]>([])
  const [adding, setAdding] = useState(false)
  const [filter, setFilter] = useState('')

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase()
    return f ? candidates.filter((c) => `${c.name} ${c.city ?? ''}`.toLowerCase().includes(f)) : candidates
  }, [candidates, filter])
  const candidateIds = useMemo(() => new Set(candidates.map((c) => c.id)), [candidates])
  const visibleIds = useMemo(() => new Set(shown.map((c) => c.id)), [shown])
  // Only ticks that are still offered count (after a refresh the added ones leave the list).
  const selected = candidates.filter((c) => ticked.has(c.id)).map((c) => c.id)

  // The server refuses a bigger batch with a vague error, so stop it here and say why.
  const overCap = selected.length > MAX_LINK_BATCH

  const toggle = (id: string) => setTicked((prev) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })

  // Awaited by the caller's catch, so `busyId` / `adding` (the only locks) hold until the refresh settles.
  const rejected = async (e: unknown, verb: string, done: string, area: string) => {
    addBreadcrumbLazy('action.rejected', area)
    // The call rejected, so the write may have landed and the action never reached its repaint: one refresh (through the reachability probe) shows the truth.
    setErr(actionFailureText(e, maybeDoneText(verb, done)))
    if (!isSignedOutRejection(e)) await safeRefresh()
  }

  const runUnlink = async () => {
    const sub = target
    if (!sub) return
    setErr(null)
    setBusyId(sub.id)
    try {
      const res = await unlinkSubDetachment(sub.id)
      // The server answered: ok repaints below (after a result); a returned error owes the refresh of an earlier rejected call (it may have landed).
      const refreshOwed = noteServerReached()
      if (res.ok) void safeRefresh()
      else { setErr(res.error); if (refreshOwed) await safeRefresh() }
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress
      await rejected(e, 'Unlink', 'unlinked', 'sub-detachments:unlink')
    } finally {
      setBusyId(null)
      setConfirmOpen(false)
    }
  }

  const runAddSelected = async () => {
    if (selected.length === 0 || overCap) return
    setErr(null); setSummary(null); setItemErr({}); setFailures([]); setAdding(true)
    try {
      const res = await linkSubDetachments(mainId, selected)
      const refreshOwed = noteServerReached() // as in runUnlink: every exit below repaints through safeRefresh (after a write, or when one is owed)
      if (!res.ok) { setErr(res.error); if (refreshOwed) await safeRefresh(); return }
      const failed = res.results.filter((r): r is Extract<typeof r, { ok: false }> => !r.ok)
      const added = res.results.length - failed.length
      const nameOf = new Map(candidates.map((c) => [c.id, c.name]))
      setItemErr(Object.fromEntries(failed.map((f) => [f.id, f.error])))
      setFailures(failed.map((f) => ({ id: f.id, name: nameOf.get(f.id) ?? 'A detachment', error: f.error })))
      setTicked(new Set(failed.map((f) => f.id)))
      setSummary(failed.length === 0
        ? `Added ${added}.`
        : `Added ${added} of ${res.results.length} — ${failed.length} couldn’t be added (see below).`)
      if (added > 0) void safeRefresh()
      else if (refreshOwed) await safeRefresh() // nothing was written, so nothing revalidated: the owed refresh still runs
    } catch (e) {
      if (isNextRedirect(e)) return
      await rejected(e, 'Add', 'added', 'sub-detachments:link')
    } finally {
      setAdding(false)
    }
  }

  if (mode === 'sub') {
    return (
      <section className={CARD}>
        <h3 className="text-base font-semibold text-gray-900">Also pooled with {mainName ?? 'the main detachment'}</h3>
        <RosterLink href={rosterHref} />
        {subsFailed
          ? <p className="text-sm text-rose-700">{loadFailedText('the other sub-detachments')}</p>
          : subs.length === 0
          ? <p className="text-sm text-gray-500">No other sub-detachments.</p>
          : <ul className="text-sm divide-y divide-gray-100">{subs.map((s) => <li key={s.id} className="py-1">{rowBody(s)}</li>)}</ul>}
        {!subsFailed && hasCounts(subs) && <p className="text-xs text-gray-500">{ON_DUTY_NOTE}</p>}
      </section>
    )
  }

  return (
    <section className={CARD}>
      <header>
        <h3 className="text-base font-semibold text-gray-900">Sub-detachments</h3>
        <p className="text-xs text-gray-500">Saves immediately.</p>
        <p className="text-sm text-gray-600">
          Sub-detachments are staffed together with this main detachment: their regular guards and relievers are counted as one pool.
        </p>
        <RosterLink href={rosterHref} />
      </header>

      {subsFailed ? (
        <p className="text-sm text-rose-700">{loadFailedText('the sub-detachments')}</p>
      ) : subs.length === 0 ? (
        <p className="text-sm text-gray-500">No sub-detachments yet.</p>
      ) : (
        <ul className="text-sm divide-y divide-gray-100">
          {subs.map((s) => (
            <li key={s.id} className="flex items-center justify-between gap-2 py-1">
              {rowBody(s)}
              {canEdit && (
                <button
                  type="button"
                  aria-label={`Remove ${s.name}`}
                  disabled={busyId === s.id}
                  onClick={() => { setTarget(s); setConfirmOpen(true) }}
                  className={cn(TAP_MD, 'text-xs text-gray-600 hover:text-gray-900 hover:underline disabled:opacity-40')}
                >
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {!subsFailed && hasCounts(subs) && <p className="text-xs text-gray-500">{ON_DUTY_NOTE}</p>}

      {canEdit && (
        <div className="space-y-2 border-t border-gray-100 pt-3">
          <h4 className="text-sm font-medium text-gray-800">Add sub-detachments</h4>
          {candidatesFailed ? (
            <p className="text-sm text-rose-700">{loadFailedText('the detachments you can add')}</p>
          ) : candidates.length === 0 ? (
            <p className="text-sm text-gray-500">No other live detachments of this company in this area can be added.</p>
          ) : (
            <>
              {(candidates.length > FILTER_FROM || filter !== '') && (
                <input
                  type="search"
                  aria-label="Filter detachments"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  placeholder="Filter by name or city"
                  className={cn(TAP_MD, 'w-full rounded-lg border border-gray-300 px-3 text-base md:text-sm')}
                />
              )}
              <ul className="max-h-80 overflow-y-auto divide-y divide-gray-100 rounded-lg border border-gray-200">
                {shown.map((c) => (
                  <li key={c.id} className="px-3">
                    <label className={cn(TAP_MD, 'flex w-full items-center gap-3 text-sm')}>
                      {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
                      <input type="checkbox" checked={ticked.has(c.id)} disabled={adding} onChange={() => toggle(c.id)} />
                      <span className="min-w-0 flex-1">
                        <span className="font-medium text-gray-900">{c.name}</span>
                        {c.suggested && (
                          <span
                            title={SUGGESTED_HINT}
                            className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800 ring-1 ring-amber-200"
                          >Suggested</span>
                        )}
                        <span className="ml-2 text-xs text-gray-500">{[c.city, statusLabel(c.status)].filter(Boolean).join(' · ')}</span>
                      </span>
                    </label>
                    {itemErr[c.id] && <p className="pb-2 text-xs text-rose-700">{itemErr[c.id]}</p>}
                  </li>
                ))}
              </ul>
              {candidates.some((c) => c.suggested) && (
                <p className="text-xs text-gray-500" data-testid="suggested-hint">{SUGGESTED_HINT}</p>
              )}
              <button
                type="button"
                onClick={runAddSelected}
                disabled={selected.length === 0 || overCap || adding}
                aria-describedby={overCap ? 'add-cap-reason' : undefined}
                className={cn(TAP_MD, 'rounded-lg bg-gray-900 px-4 text-sm font-medium text-white disabled:opacity-40')}
              >
                {adding ? 'Adding…' : `Add selected (${selected.length})`}
              </button>
              {overCap && (
                <p id="add-cap-reason" data-testid="add-cap-reason" className="text-xs text-amber-700">
                  Add at most {MAX_LINK_BATCH} at a time - untick {selected.length - MAX_LINK_BATCH} to continue.
                </p>
              )}
            </>
          )}
          {summary && <p role="status" className="text-sm text-gray-700">{summary}</p>}
          {failures.length > 0 && (
            <ul role="list" aria-label="Couldn't add" className="text-xs text-rose-700">
              {failures.map((f) => (
                <li key={f.id}><span className="font-medium">{f.name}</span>: {f.error}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {canEdit && <SubSiteSearch mainId={mainId} candidateIds={candidateIds} visibleIds={visibleIds} renderKey={renderKey} />}

      {err && <p role="alert" className="text-sm text-rose-700">{err}</p>}

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Unlink this sub-detachment?"
        description={`Unlink ${target?.name ?? 'this sub-detachment'}? Its staffing will be counted on its own again from now on. Past days are unchanged.`}
        confirmLabel="Unlink"
        pendingLabel="Unlinking…"
        pending={busyId !== null && busyId === target?.id}
        onConfirm={runUnlink}
      />
    </section>
  )
}
