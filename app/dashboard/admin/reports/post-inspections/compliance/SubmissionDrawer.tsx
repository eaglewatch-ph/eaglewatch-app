'use client'

// Two-level Sheet: a cell view (list of submissions for assignment × day,
// from fetchCellSubmissions) and a submission view (full detail from
// fetchSubmissionDetail, with a Back button when arrived from a cell).
// Deep-link support: opening with {kind:'submission'} skips straight to the
// detail view and never shows the Back button (no cell context).

import { photoHref } from '@/lib/storage/media-href'
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
  Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle,
} from '@/components/ui/sheet'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import PhotoLightbox from '@/components/PhotoLightbox'
import StaticMap from '@/app/dashboard/reports/securityassistant/soundoff/StaticMap'
import { CINA_CHOICES, YES_NO_CHOICES, groupBySection, type QuestionDraft } from '@/lib/post-inspections/form'
import type { CellSubmissionRow, SubmissionDetail } from '@/lib/post-inspections/load-compliance'
import { SeverityChip, KindChip, StatusPill } from '../findings/FindingBadges'
import { setFindingStatus } from '../findings/actions'
import EscalateFindingModal from '../findings/EscalateFindingModal'
import { fetchCellSubmissions, fetchSubmissionDetail } from './actions'
import AmendDialog from './AmendDialog'
import CellBulkBar from './CellBulkBar'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export type DrawerTarget =
  | { kind: 'cell'; detachmentId: string; assignmentId: string; day: string }
  | { kind: 'submission'; submissionId: string }

const LOAD_FAILED = 'Load failed — check your connection and try again.'
const RESOLVED_AFTER_DROP = 'Resolved — the connection dropped, but the change was saved.'

function displayValue(q: { type: QuestionDraft['type'] }, a: {
  value_text: string | null; value_number: number | null
  value_time: string | null; value_choice: string | null; photo_url: string | null
}): string {
  if (a.value_choice !== null) {
    const c = [...CINA_CHOICES, ...YES_NO_CHOICES].find((x) => x.value === a.value_choice)
    return c?.label ?? a.value_choice
  }
  if (a.value_number !== null) return String(a.value_number)
  if (a.value_time !== null) return a.value_time.slice(0, 5)
  if (a.value_text !== null) return a.value_text
  return '—'
}

export default function SubmissionDrawer({ target, canEdit, onClose, onOpenSubmission, onMutated }: {
  target: DrawerTarget | null
  canEdit: boolean
  onClose: () => void
  onOpenSubmission: (id: string | null) => void
  onMutated?: () => void
}) {
  const [list, setList] = useState<CellSubmissionRow[] | null>(null)
  const [detail, setDetail] = useState<SubmissionDetail | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [amending, setAmending] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // Bumped after a successful amend (or a "Try again" click while showing
  // submission detail) so the cancelled-guarded openId effect re-runs the
  // detail fetch — no separate (unguarded) refetch whose stale response
  // could clobber another submission's detail.
  const [refreshTick, setRefreshTick] = useState(0)
  // Same idea for the cell-level list fetch: bumped by "Try again" while
  // showing the cell list, re-running the target effect without needing a
  // `target` identity change.
  const [retryTick, setRetryTick] = useState(0)
  // Set by a rejected resolve: the next detail reload keeps the on-screen message
  // (and the detail) instead of clearing them — the reload is only there to show
  // whether the write landed.
  const keepErrorOnReloadRef = useRef(false)
  // The finding whose Resolve was rejected: the recovery reload checks whether it actually landed.
  const rejectedFindingIdRef = useRef<string | null>(null)
  // Shown instead of the "Resolve failed" alert when that reload finds the finding resolved.
  const [notice, setNotice] = useState<string | null>(null)
  const [resolving, setResolving] = useState(false)
  const [escalating, setEscalating] = useState<string | null>(null)

  async function resolveFinding(findingId: string) {
    setNotice(null)
    rejectedFindingIdRef.current = null
    setResolving(true)
    try {
      const res = await setFindingStatus({ findingId, status: 'resolved' })
      if ('error' in res) { setError(res.error); return }
      setRefreshTick((t) => t + 1)
      onMutated?.() // keep the parent's open-findings tile / matrix in sync
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'findings-drawer:resolve')
      // Rejected (network drop / deploy / crash) — the status change may have landed.
      // setFindingStatus no longer revalidates, so repaint the parent once AND reload
      // this drawer's own detail (it shows the finding's status) — through the
      // guarded openId effect, which keeps the message while it reloads.
      setError(actionFailureText(e, 'Resolve failed — check your connection and try again.'))
      // Signed out: the write never ran and the parent's refresh would redirect to /login, so arm no reload and repaint nothing.
      if (isSignedOutRejection(e)) return
      rejectedFindingIdRef.current = findingId
      keepErrorOnReloadRef.current = true
      setRefreshTick((t) => t + 1)
      onMutated?.()
    } finally {
      setResolving(false)
    }
  }

  // Load whichever level the target asks for.
  // `cancelled` guards against a stale-response race: if `target` changes
  // before this fetch resolves (e.g. the user opens submission B while
  // A's request is still in flight), the late response must not overwrite
  // state for the now-current target — otherwise AmendDialog could end up
  // amending the wrong submission. Pattern mirrors IncidentViewSheet.
  useEffect(() => {
    let cancelled = false
    setList(null); setDetail(null); setError(null); setNotice(null)
    rejectedFindingIdRef.current = null
    setOpenId(target?.kind === 'submission' ? target.submissionId : null)
    setSelected(new Set())
    if (!target) return () => { cancelled = true }
    if (target.kind === 'cell') {
      fetchCellSubmissions(target).then((r) => {
        if (cancelled) return
        if ('error' in r) setError(r.error); else setList(r.data)
      }).catch((e) => {
        // Rejected (network drop / deploy) — show the existing Try again.
        if (cancelled) return
        addBreadcrumbLazy('action.rejected', 'findings-drawer:load')
        setError(actionFailureText(e, LOAD_FAILED))
      })
    }
    return () => { cancelled = true }
  }, [target, retryTick])

  useEffect(() => {
    let cancelled = false
    const keepError = keepErrorOnReloadRef.current
    keepErrorOnReloadRef.current = false
    if (!keepError) { setDetail(null); setError(null); setNotice(null) }
    if (!openId) return () => { cancelled = true }
    fetchSubmissionDetail({ submissionId: openId }).then((r) => {
      if (cancelled) return
      if ('error' in r) { setError(r.error); return }
      setDetail(r.data)
      // After a rejected Resolve: if the reload shows that finding resolved, the write DID land —
      // swap the failure alert for the owner's notice.
      const rid = rejectedFindingIdRef.current
      if (keepError && rid) {
        rejectedFindingIdRef.current = null
        if (r.data.findings.some((f) => f.id === rid && f.status === 'resolved')) { setError(null); setNotice(RESOLVED_AFTER_DROP) }
      }
    }).catch((e) => {
      if (cancelled) return
      // A quiet recovery reload (after a rejected Resolve) that also rejects keeps the
      // detail and the "Resolve failed" message — the parent was already repainted once.
      if (keepError) return
      addBreadcrumbLazy('action.rejected', 'findings-drawer:load')
      setError(actionFailureText(e, LOAD_FAILED))
    })
    return () => { cancelled = true }
  }, [openId, refreshTick])

  function retry() {
    setError(null)
    setNotice(null)
    rejectedFindingIdRef.current = null
    if (showingDetail) setRefreshTick((t) => t + 1); else setRetryTick((t) => t + 1)
  }

  function toggleSelected(id: string) {
    setSelected((prev) => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next })
  }

  const showingDetail = openId !== null

  return (
    <Sheet open={target !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg">
        <SheetHeader>
          <SheetTitle>
            {showingDetail ? 'Inspection submission' : 'Submissions for this cell'}
          </SheetTitle>
          <SheetDescription>
            {showingDetail
              ? 'Round and date shown are recomputed from the server-pinned filing time.'
              : target?.kind === 'cell' ? target.day : ''}
          </SheetDescription>
        </SheetHeader>

        {notice && <p role="status" className="mt-4 text-sm text-emerald-700">{notice}</p>}

        {error && (
          <div className="mt-4">
            <p role="alert" className="text-sm text-rose-600">{error}</p>
            <button type="button" onClick={retry}
              className={cn('mt-2 rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-gray-50', TAP_MD)}>
              Try again
            </button>
          </div>
        )}

        {/* Level 1: cell submission list */}
        {!showingDetail && target?.kind === 'cell' && (
          list === null ? (error ? null : <DrawerSkeleton />) : list.length === 0 ? (
            <p className="mt-4 text-sm text-gray-500">No submissions in this cell.</p>
          ) : (
            <ul className="mt-4 space-y-2">
              {list.map((s) => (
                <li key={s.id} className="flex items-start gap-2">
                  {/* The `mt-3.5` that aligned the 16px box with the button's first
                      line moves to the LABEL, and only above `md`: below it the 44px
                      box starts at the row top and centres the checkbox at the same
                      22px, so the glyph does not move at either width. */}
                  <label className={cn(TAP_ICON_MD, 'inline-flex shrink-0 items-center justify-center md:mt-3.5')}>
                    {/* tap-ok: native checkbox — the wrapping <label> above is a real 44x44 box and forwards the tap */}
                    <input type="checkbox" className="h-4 w-4 shrink-0" checked={selected.has(s.id)}
                      onChange={() => toggleSelected(s.id)} aria-label="Select submission" />
                  </label>
                  <button type="button"
                    className={cn(`w-full rounded-lg border p-3 text-left hover:bg-gray-50 ${s.voided ? 'opacity-60' : ''}`, TAP_MD)}
                    onClick={() => { setOpenId(s.id); onOpenSubmission(s.id) }}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium">{s.postCode} — {s.postName}</span>
                      <span className="text-xs text-gray-500">
                        {s.roundNo ? `Round ${s.roundNo}` : 'Outside windows'}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-gray-500">
                      <span><PhtDateTime value={s.filedAt} preset="monthDay" /></span>
                      <span>Guard: {s.guardName ?? '—'}</span>
                      <span>By {s.filerName}</span>
                      {s.flaggedCount > 0 && <span className="text-rose-600">{s.flaggedCount} flagged</span>}
                      {s.status === 'amended' && <span className="text-amber-600">Amended</span>}
                      {s.voided && <span className="text-gray-500">Voided</span>}
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )
        )}

        {!showingDetail && target?.kind === 'cell' && canEdit && selected.size > 0 && (
          <CellBulkBar
            selectedIds={[...selected]}
            onClear={() => setSelected(new Set())}
            onDone={() => { setRetryTick((t) => t + 1); onMutated?.() }}
          />
        )}

        {/* Level 2: submission detail */}
        {showingDetail && (detail === null ? (error ? null : <DrawerSkeleton />) : (
          <div className="mt-4 space-y-4">
            {target?.kind === 'cell' && (
              <button type="button" className={cn('text-sm text-blue-600 hover:underline', TAP_MD)}
                onClick={() => { setOpenId(null); setDetail(null); onOpenSubmission(null) }}>
                ← Back to cell
              </button>
            )}

            {/* Meta card */}
            <div className="rounded-lg border p-3 text-sm">
              <div className="flex items-start justify-between gap-2">
                <div className="font-medium">{detail.submission.post_name_snapshot}</div>
                {detail.submission.status === 'amended' && (
                  <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs text-amber-800">Amended</span>
                )}
              </div>
              <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-gray-600">
                <dt>Filed</dt><dd><PhtDateTime value={detail.submission.filed_at} preset="monthDay" /></dd>
                <dt>Effective day · round</dt>
                <dd>
                  {detail.effectiveDate} · {detail.effectiveRound ? `Round ${detail.effectiveRound}` : 'outside windows'}
                  {(detail.effectiveRound !== detail.submission.round_no
                    || detail.effectiveDate !== detail.submission.inspection_date) && (
                    <span className="ml-1 text-amber-600" title="Stored values differed; recomputed from filing time">
                      (recomputed)
                    </span>
                  )}
                </dd>
                <dt>Shift</dt><dd>{detail.submission.shift}</dd>
                <dt>Guard on post</dt><dd>{detail.submission.guard_name_snapshot ?? '—'}</dd>
                <dt>Filed by</dt><dd>{detail.filerName}</dd>
                <dt>Distance from site</dt>
                <dd>{detail.submission.distance_m === null ? 'no GPS' : `${Math.round(detail.submission.distance_m)} m`}</dd>
              </dl>
              {canEdit && (
                <button type="button" onClick={() => setAmending(true)}
                  className={cn('mt-3 rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-gray-50', TAP_MD)}>
                  Amend…
                </button>
              )}
            </div>

            {/* Answers by section */}
            {groupBySection(detail.questions).map((section) => (
              <div key={section.label || 'general'}>
                {section.label && (
                  <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">
                    {section.label}
                  </h3>
                )}
                <div className="divide-y rounded-lg border">
                  {section.items.map(({ q }) => {
                    const a = detail.answers.find((x) => x.question_key === q.question_key)
                    const photoLink = photoHref(a?.photo_url)
                    return (
                      <div key={q.question_key} className="flex items-start justify-between gap-3 p-2.5 text-sm">
                        <span className="text-gray-600">{q.label}</span>
                        <span className="text-right font-medium">
                          {!a ? <span className="text-gray-300">—</span>
                            : q.type === 'photo' && photoLink ? (
                              <PhotoLightbox src={photoLink} alt={q.label}>
                                {/* eslint-disable-next-line @next/next/no-img-element */}
                                <img src={photoLink} alt={q.label}
                                  className="h-16 w-16 rounded object-cover" />
                              </PhotoLightbox>
                            ) : displayValue(q, a)}
                          {a?.flagged && (
                            <span className={`ml-1.5 rounded px-1 py-0.5 text-[10px] ${
                              a.flag_severity === 'serious' ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-700'}`}>
                              {a.flag_severity}
                            </span>
                          )}
                        </span>
                      </div>
                    )
                  })}
                </div>
              </div>
            ))}

            {/* Findings */}
            {detail.findings.length > 0 && (
              <div>
                <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Findings</h3>
                <ul className="space-y-1">
                  {detail.findings.map((f) => (
                    <li key={f.id} className="flex items-start justify-between gap-2 rounded border p-2 text-sm">
                      <span className="flex flex-wrap items-center gap-1.5">
                        <SeverityChip severity={f.severity} /><KindChip kind={f.kind} />
                        <span>{f.title}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5">
                        {f.ias ? (
                          <Link
                            className={cn('inline-flex items-center rounded border border-rose-200 bg-rose-50 px-2 py-0.5 text-xs text-rose-700 hover:bg-rose-100', TAP_MD)}
                            href={`/dashboard/admin/discipline-cases?case=${f.ias.id}`}
                            title="Open the linked discipline case"
                            aria-label={`Open discipline case ${f.ias.blotterCaseNo}`}
                          >{f.ias.blotterCaseNo}</Link>
                        ) : canEdit && (
                          <button type="button" disabled={resolving}
                            className={cn('rounded border px-2 py-0.5 text-xs hover:bg-rose-50 disabled:opacity-50', TAP_MD)}
                            onClick={() => setEscalating(f.id)}>Escalate</button>
                        )}
                        <StatusPill status={f.status} />
                        {canEdit && f.status !== 'resolved' && (
                          <button type="button" disabled={resolving}
                            className={cn('rounded border px-2 py-0.5 text-xs hover:bg-emerald-50 disabled:opacity-50', TAP_MD)}
                            onClick={() => resolveFinding(f.id)}>Resolve</button>
                        )}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* GPS map pin */}
            {detail.submission.latitude !== null && detail.submission.longitude !== null && (
              <StaticMap lat={detail.submission.latitude} lng={detail.submission.longitude} />
            )}

            {/* Amend history */}
            {detail.amendHistory.length > 0 && (
              <div>
                <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-gray-500">Amend history</h3>
                <ul className="space-y-1 text-xs text-gray-600">
                  {detail.amendHistory.map((h, i) => (
                    <li key={`${h.createdAt}-${i}`} className="rounded border p-2">
                      <div><PhtDateTime value={h.createdAt} preset="monthDay" /> · {h.actorEmail ?? 'system'}</div>
                      {typeof h.metadata.reason === 'string' && <div className="mt-0.5">&ldquo;{h.metadata.reason}&rdquo;</div>}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {amending && detail && (
              <AmendDialog
                detail={detail}
                onClose={() => setAmending(false)}
                onAmended={() => {
                  setAmending(false)
                  // Re-run the cancelled-guarded openId effect instead of
                  // fetching here — a raw refetch could resolve late and
                  // clobber a different submission's detail.
                  setRefreshTick((t) => t + 1)
                }}
              />
            )}

            {escalating && (
              <EscalateFindingModal
                findingId={escalating}
                // No onMutated here: EscalateFindingModal safe-refreshes itself on a
                // successful file (FindingsClient, its other caller, relies on that), so
                // repainting again from onClose would be a second render per click — and
                // Cancel / Escape / backdrop also route through onClose with nothing written.
                onClose={() => setEscalating(null)}
              />
            )}
          </div>
        ))}
      </SheetContent>
    </Sheet>
  )
}

function DrawerSkeleton() {
  return (
    <div className="mt-4 space-y-2" aria-busy="true">
      {[0, 1, 2].map((i) => <div key={i} className="h-16 animate-pulse rounded-lg bg-gray-100" />)}
    </div>
  )
}
