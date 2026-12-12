// app/dashboard/admin/manhour/manpower-deviation/AllStreamsDashboard.tsx
//
// Multi-stream dashboard rendered at ?type=all. Receives server-fetched data
// as props:
//   - summaries: 3-row aggregate (pending count / oldest / approved this week)
//   - urgentRows: Top 5 oldest pending across all streams (cross-stream)
//   - feedEntries: recent audit_log activity, already collapsed by the server
//
// Composition: shadcn Card / Badge / Button primitives with semantic theme
// tokens (text-muted-foreground / border-border / bg-card / text-destructive)
// so light/dark mode stay consistent. Numbers use font-mono (tabular nums)
// so digits don't jitter when counts change.

'use client'

import { useEffect, useState, useTransition } from 'react'
import { useRouter, useSearchParams, usePathname } from 'next/navigation'
import Link from 'next/link'
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Clock,
  CircleAlert,
  CircleCheck,
  Eye,
  TriangleAlert,
} from 'lucide-react'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { Input } from '@/components/ui/input'
import BulkConfirmDialog from './BulkConfirmDialog'
import UrgentDetailSheet from './UrgentDetailSheet'
import { settleAllStreamsBulk } from './_shared/all-streams-bulk'
import ExtensionExpandedPanel from './ExtensionExpandedPanel'
import UndertimeExpandedPanel from './UndertimeExpandedPanel'
import UnmannedExpandedPanel from './UnmannedExpandedPanel'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import {
  reviewExtension,
  reviewUndertime,
  reviewUnmanned,
  bulkReviewExtensions,
  bulkReviewUndertime,
  bulkReviewUnmanned,
  getExtensionRow,
  getUndertimeRow,
  getUnmannedRow,
} from './duty-gaps-actions'
import type { ExtensionRow } from './extension-config'
import type { UndertimeRow } from './undertime-config'
import type { UnmannedRow } from './unmanned-config'
import type { FeedEntry } from './_shared/activity-feed-collapse'
import { type StreamSummary, type UrgentRow, type DashboardDriftData } from './_shared/dashboard-data'
import { mondayOfWeekPHT } from '@/lib/datetime/pht'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export type { StreamSummary, UrgentRow, DashboardDriftData } from './_shared/dashboard-data'
export { sortUrgent } from './_shared/dashboard-data'

type ChipDef = { label: string; href: string }

const CHIPS: Record<StreamSummary['stream'], ChipDef[]> = {
  extensions: [
    { label: 'This week', href: '?type=extensions&from=THIS_WEEK_START' },
  ],
  undertime: [
    { label: 'This week', href: '?type=undertime&from=THIS_WEEK_START' },
  ],
  unmanned: [
    { label: 'Today',     href: '?type=unmanned&from=TODAY&to=TODAY' },
    { label: 'This week', href: '?type=unmanned&from=THIS_WEEK_START' },
  ],
}

// `today` is server-computed (todayPHT()) and threaded down — this used to
// read Date.now()/new Date() here, which built the chip href during render
// and could disagree between the SSR pass and the device clock (#418).
// Noon-UTC anchored (like lib/datetime/pht.ts) so the Monday boundary is
// stable regardless of host timezone.
function thisWeekStartISO(today: string): string {
  return mondayOfWeekPHT(today)
}

function resolveChipHref(template: string, today: string): string {
  // replaceAll because the Unmanned 'Today' chip has both from=TODAY and
  // to=TODAY in one URL — plain .replace() only swaps the first occurrence.
  return template
    .replaceAll('THIS_WEEK_START', thisWeekStartISO(today))
    .replaceAll('TODAY', today)
}

// `nowMs` is server-computed (Date.now()) and threaded down — see thisWeekStartISO.
function relativeTime(iso: string, nowMs: number): string {
  const diffMs = nowMs - new Date(iso).getTime()
  const m = Math.floor(diffMs / 60_000)
  if (m < 1)   return 'just now'
  if (m < 60)  return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24)  return `${h}h ago`
  const d = Math.floor(h / 24)
  return `${d}d ago`
}

function renderFeedEntry(e: FeedEntry): string {
  const parts = e.action.split('.')
  const stream = parts[1] ?? 'item'
  const verb   = parts[2] ?? 'reviewed'

  if (verb === 'bulk_review' && e.count > 1) {
    return `${e.actorName} bulk-reviewed ${e.count} ${stream}s`
  }
  if (verb === 'audit_approve') {
    return `${e.actorName} audit-approved ${stream}${e.targetLabel ? ` for ${e.targetLabel}` : ''}`
  }
  return `${e.actorName} reviewed ${stream}${e.targetLabel ? ` for ${e.targetLabel}` : ''}`
}

/** Tone for the "oldest pending" badge, also used to colour the stat card's
 *  left accent. Mirrors the threshold rule used by buildExtensionMetrics et al. */
function oldestTone(days: number | null): 'neutral' | 'amber' | 'red' {
  if (days == null) return 'neutral'
  if (days >= 3) return 'red'
  if (days >= 1) return 'amber'
  return 'neutral'
}

const ACCENT_BORDER: Record<ReturnType<typeof oldestTone>, string> = {
  neutral: 'border-border',
  amber:   'border-amber-400/60 dark:border-amber-500/40',
  red:     'border-destructive/60',
}

const BADGE_VARIANT: Record<ReturnType<typeof oldestTone>, 'secondary' | 'outline' | 'destructive'> = {
  neutral: 'outline',
  amber:   'secondary',
  red:     'destructive',
}

const STREAM_BADGE_TONE: Record<StreamSummary['stream'], 'extension' | 'undertime' | 'unmanned'> = {
  extensions: 'extension',
  undertime:  'undertime',
  unmanned:   'unmanned',
}

const STREAM_BADGE_CLASS: Record<'extension' | 'undertime' | 'unmanned', string> = {
  // Quiet, on-brand pills — distinct hues per stream without competing with
  // the page's primary accent. Each maps to a Tailwind palette tone that
  // works in both light and dark mode via /20 opacity backgrounds.
  extension: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30',
  undertime: 'bg-red-500/15   text-red-700   dark:text-red-300   border-red-500/30',
  unmanned:  'bg-blue-500/15  text-blue-700  dark:text-blue-300  border-blue-500/30',
}

type Props = {
  summaries: StreamSummary[]
  urgentRows: UrgentRow[]
  /** Total pending across all streams — used to render "X of N" and
   *  to compute the last page number. */
  urgentTotal: number
  /** Current per-page count — free numeric input. */
  urgentN: number
  /** Current page (1-indexed). */
  urgentPage: number
  /** Current stream filter ('all' | 'extensions' | 'undertime' | 'unmanned'). */
  urgentStream: 'all' | 'extensions' | 'undertime' | 'unmanned'
  feedEntries: FeedEntry[]
  /** Server-side admin flag (ROLE axis) — gates AuditApprove inside the detail
   *  sheet. Classification-blind: an admin with a read-only `manhour`
   *  classification is still isAdmin, so this is never the write gate. */
  isAdmin: boolean
  /** Manhour-section edit right (classification axis), computed once in
   *  page.tsx as `!access.isAdmin || canEditSection(access, 'manhour')` —
   *  mirroring requireSectionEdit, because this page admits supervisors and SAs
   *  who hold no classifications. Gates the urgent-row Approve/Deny pair, the
   *  selection checkboxes, and the floating bulk bar. Defaults false so a
   *  missing prop fails closed. */
  canEdit?: boolean
  /** Agency-wide drift count — number of (detachment, shift) store-shifts where the
   *  explicit duty window disagrees with the authorized IDOF hours. Matches the
   *  agency anomaly card count. 0 when unavailable or no drift. Data only — UI
   *  badge is wired in the next bundle. */
  driftCount: number
  /** Server-computed PHT calendar date (todayPHT()) — the period chip hrefs
   *  must not derive "today" from the device clock during render (#418). */
  today: string
  /** Server render instant (Date.now()) — same hydration-safety reason,
   *  for the activity feed's "Xm ago" labels. */
  nowMs: number
}

export default function AllStreamsDashboard({
  summaries,
  urgentRows,
  urgentTotal,
  urgentN,
  urgentPage,
  urgentStream,
  feedEntries,
  today,
  nowMs,
  isAdmin,
  canEdit = false,
  driftCount,
}: Props) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const searchParams = useSearchParams()
  const pathname = usePathname()
  // useTransition + router.replace keeps the current dashboard visible
  // while the RSC re-runs for new URL params. Without this, every chip /
  // pagination click would flash loading.tsx (the dashboard skeleton)
  // for the duration of the server fetch. isPending lets us dim the
  // urgent list to signal work in progress.
  const [isPending, startTransition] = useTransition()
  const [dialog, setDialog] = useState<{ row: UrgentRow; action: 'approve' | 'deny' } | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detail, setDetail] = useState<UrgentRow | null>(null)
  // Cross-stream selection set. Key shape `${stream}|${id}` keeps rows from
  // different streams distinct in one set; bulk confirm groups by stream
  // before firing the per-stream bulk server actions.
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkDialog, setBulkDialog] = useState<{ action: 'approve' | 'deny' } | null>(null)
  // Inline expansion — clicking a row body toggles it. Lazy-fetched detail
  // is cached so re-expanding the same row reuses the response.
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  type DetailFetched =
    | { stream: 'extensions'; data: ExtensionRow }
    | { stream: 'undertime';  data: UndertimeRow }
    | { stream: 'unmanned';   data: UnmannedRow }
  const [detailCache, setDetailCache] = useState<Map<string, DetailFetched>>(new Map())
  const [detailLoading, setDetailLoading] = useState<string | null>(null)

  // Track in-flight prefetches so hovering rapidly doesn't double-fetch
  // the same row.
  const [inFlight, setInFlight] = useState<Set<string>>(new Set())

  function fetchDetail(row: UrgentRow) {
    const key = rowKey(row)
    if (detailCache.has(key) || inFlight.has(key)) return
    setInFlight((prev) => new Set(prev).add(key))
    const fetcher =
      row.stream === 'extensions' ? () => getExtensionRow(row.id).then((r) =>
        r.row ? { stream: 'extensions' as const, data: r.row } : null)
      : row.stream === 'undertime' ? () => getUndertimeRow(row.id).then((r) =>
        r.row ? { stream: 'undertime' as const, data: r.row } : null)
      : () => getUnmannedRow(row.id).then((r) =>
        r.row ? { stream: 'unmanned' as const, data: r.row } : null)
    fetcher().then((result) => {
      if (result) setDetailCache((prev) => new Map(prev).set(key, result))
      setInFlight((prev) => { const next = new Set(prev); next.delete(key); return next })
      setDetailLoading((prev) => (prev === key ? null : prev))
    })
  }

  function prefetchDetail(row: UrgentRow) {
    // Hover-triggered prefetch — same fetcher, but doesn't change expandedKey
    // or detailLoading. By the time the user clicks the row, the panel data
    // is usually already cached.
    fetchDetail(row)
  }

  function toggleExpand(row: UrgentRow) {
    const key = rowKey(row)
    if (expandedKey === key) {
      setExpandedKey(null)
      return
    }
    setExpandedKey(key)
    if (detailCache.has(key)) return
    setDetailLoading(key)
    fetchDetail(row)
  }

  function rowKey(row: UrgentRow) { return `${row.stream}|${row.id}` }
  function toggleSelect(row: UrgentRow) {
    setSelected((prev) => {
      const next = new Set(prev)
      const k = rowKey(row)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })
  }
  function toggleSelectAllVisible() {
    setSelected((prev) => {
      const allVisibleKeys = urgentRows.map(rowKey)
      const allSelected = allVisibleKeys.every((k) => prev.has(k))
      if (allSelected) {
        const next = new Set(prev)
        for (const k of allVisibleKeys) next.delete(k)
        return next
      }
      const next = new Set(prev)
      for (const k of allVisibleKeys) next.add(k)
      return next
    })
  }
  // Nothing left selected (every row left the list): the confirm dialog has nothing to confirm.
  useEffect(() => { if (selected.size === 0) setBulkDialog(null) }, [selected])
  const visibleKeys = urgentRows.map(rowKey)
  const visibleSelectionState: 'none' | 'some' | 'all' = (() => {
    const count = visibleKeys.filter((k) => selected.has(k)).length
    if (count === 0) return 'none'
    if (count === visibleKeys.length) return 'all'
    return 'some'
  })()

  function softNav(href: string) {
    startTransition(() => router.replace(href, { scroll: false }))
  }
  // Free-text per-page input. Local state so the user can type without
  // navigating on every keystroke. Commits on blur / Enter.
  const [nInput, setNInput] = useState(String(urgentN))
  // Sync local input when the URL changes from outside (e.g. clicking a
  // stream filter chip resets to page 1 but keeps N; back/forward nav).
  // Skip sync while the input is focused so we don't yank what the user
  // is typing.
  useEffect(() => {
    if (typeof document !== 'undefined' && document.activeElement?.tagName !== 'INPUT') {
      setNInput(String(urgentN))
    }
  }, [urgentN])

  // Build a URL preserving all other params, mutating any of urgent_n /
  // urgent_page / urgent_stream. Always anchors to #urgent-list so a
  // mid-page click doesn't force a scroll-to-top reflow.
  function urgentHref(next: { n?: number; page?: number; stream?: Props['urgentStream'] }): string {
    const sp = new URLSearchParams(searchParams?.toString() ?? '')
    if (next.n != null) {
      sp.set('urgent_n', String(next.n))
      sp.delete('urgent_page')
    }
    if (next.page != null) sp.set('urgent_page', String(next.page))
    if (next.stream != null) {
      if (next.stream === 'all') sp.delete('urgent_stream')
      else sp.set('urgent_stream', next.stream)
      sp.delete('urgent_page')
    }
    return `${pathname}?${sp.toString()}#urgent-list`
  }

  function commitN() {
    const parsed = Math.max(1, Math.min(500, Math.floor(Number(nInput) || urgentN)))
    if (parsed === urgentN) {
      setNInput(String(parsed))
      return
    }
    softNav(urgentHref({ n: parsed }))
  }

  const urgentTotalPages = Math.max(1, Math.ceil(urgentTotal / urgentN))
  const urgentSliceStart = (urgentPage - 1) * urgentN
  const urgentVisibleStart = urgentTotal === 0 ? 0 : urgentSliceStart + 1
  const urgentVisibleEnd = Math.min(urgentTotal, urgentSliceStart + urgentRows.length)

  // Both write entry points fail closed before any server round-trip; every
  // affordance that reaches them is already hidden when !canEdit.
  function open(row: UrgentRow, action: 'approve' | 'deny') {
    if (!canEdit) return
    setError(null)
    setDialog({ row, action })
  }

  async function confirm(note: string) {
    if (!canEdit) return
    if (!dialog) return
    setSubmitting(true)
    setError(null)
    const { row, action } = dialog
    const decision = action === 'approve' ? 'approved' : 'denied'
    const reviewFn =
      row.stream === 'extensions' ? reviewExtension :
      row.stream === 'undertime'  ? reviewUndertime :
                                    reviewUnmanned
    let r: Awaited<ReturnType<typeof reviewFn>>
    try {
      r = await reviewFn(row.id, decision, note)
    } catch (e) {
      setSubmitting(false)
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'manpower-deviation:review')
      // The call rejected (network drop, deploy): the review may have landed with only the response lost. Fixed text, one probed repaint.
      setError(actionFailureText(e, maybeDoneText(action === 'approve' ? 'Approve' : 'Deny', decision)))
      if (!isSignedOutRejection(e)) void safeRefresh()
      return
    }
    setSubmitting(false)
    // The server answered; the review actions revalidate nothing, so ok repaints below (probed), a stale answer (someone else already decided
    // the row) repaints too, and any other returned error runs only a refresh an earlier rejected call left owed.
    const refreshOwed = noteServerReached()
    if (r.error) {
      setError(r.error)
      if (r.stale) {
        // The row is no longer pending, so the dialog has nothing left to decide: close it. The message stays visible because it lives in the
        // page-level error toast below, not in the dialog.
        setDialog(null)
        void safeRefresh()
        return
      }
      if (refreshOwed) void safeRefresh()
      return
    }
    setDialog(null)
    void safeRefresh()
  }

  async function confirmBulk(note: string) {
    if (!canEdit) return
    if (!bulkDialog) return
    setSubmitting(true)
    setError(null)
    const decision = bulkDialog.action === 'approve' ? 'approved' : 'denied'
    // Group selected ids by stream — the bulk server actions are per-table.
    const byStream: Record<UrgentRow['stream'], string[]> = { extensions: [], undertime: [], unmanned: [] }
    for (const key of selected) {
      const [stream, id] = key.split('|') as [UrgentRow['stream'], string]
      if (byStream[stream]) byStream[stream].push(id)
    }
    let results: Array<{ error?: string; stale?: true; staleIds?: string[] }>
    try {
      results = await Promise.all([
        byStream.extensions.length ? bulkReviewExtensions(byStream.extensions, decision, note) : Promise.resolve({}),
        byStream.undertime.length  ? bulkReviewUndertime (byStream.undertime,  decision, note) : Promise.resolve({}),
        byStream.unmanned.length   ? bulkReviewUnmanned  (byStream.unmanned,   decision, note) : Promise.resolve({}),
      ])
    } catch (e) {
      setSubmitting(false)
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'manpower-deviation:bulk-review')
      // One stream's call rejected: the others (or this one) may have landed, so repaint once, probed.
      setError(actionFailureText(e, maybeDoneText(bulkDialog.action === 'approve' ? 'Bulk approve' : 'Bulk deny', decision)))
      if (!isSignedOutRejection(e)) void safeRefresh()
      return
    }
    setSubmitting(false)
    const refreshOwed = noteServerReached()
    // Refreshes on full AND partial success — see settleAllStreamsBulk.
    const settled = settleAllStreamsBulk(
      results,
      [byStream.extensions.length, byStream.undertime.length, byStream.unmanned.length],
    )
    if (settled.error) {
      // Drop exactly the keys that are no longer pending: every key of a stream that succeeded, plus the ids a stale answer names. The selection
      // spans pages and stream filters, so rows the server did not name stay selected and "try again" resends only what is left.
      const streams = ['extensions', 'undertime', 'unmanned'] as const
      const gone = new Set<string>()
      streams.forEach((stream, i) => {
        const r = results[i]
        if (!r || byStream[stream].length === 0) return
        const ids = !r.error ? byStream[stream] : r.stale ? (r.staleIds ?? []) : []
        for (const id of ids) gone.add(`${stream}|${id}`)
      })
      if (gone.size > 0) setSelected((prev) => new Set([...prev].filter((k) => !gone.has(k))))
    }
    if (settled.refresh || refreshOwed) void safeRefresh()
    if (settled.error) {
      setError(settled.error)
      return
    }
    setBulkDialog(null)
    setSelected(new Set())
  }

  const totalPending = summaries.reduce((sum, s) => sum + s.pendingCount, 0)
  const totalApprovedThisWeek = summaries.reduce((sum, s) => sum + s.approvedThisWeek, 0)

  return (
    // Container padding matches the FilterBar wrapper above us in page.tsx
    // so the dashboard content lines up visually with the bar.
    <div className="space-y-6 px-4 pb-4 pt-4 sm:px-6 md:pb-6">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Manpower Deviation</h1>
        <p className="text-sm text-muted-foreground">
          All streams · <span className="font-mono tabular-nums">{totalPending}</span> pending · <span className="font-mono tabular-nums">{totalApprovedThisWeek}</span> approved this week
        </p>
      </header>

      {/* 3 stream summary cards — single column by default; 2-up at md
          (the sidebar still fits at 768px), 3-up only at xl (1280+).
          Earlier lg breakpoint pushed the whole page past the viewport
          because each card has min-content width and 3 of them exceeded
          the available main area. */}
      <section aria-label="Stream summaries" className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {summaries.map((s) => {
          const tone = oldestTone(s.oldestPendingDays)
          return (
            <Card key={s.stream} className={`border-l-4 ${ACCENT_BORDER[tone]}`}>
              <CardHeader>
                <CardTitle className="flex items-center justify-between gap-2">
                  <span>{s.label}</span>
                  {s.oldestPendingDays != null && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Badge variant={BADGE_VARIANT[tone]} className="font-mono tabular-nums">
                          <Clock className="size-3" />
                          {s.oldestPendingDays}d
                        </Badge>
                      </TooltipTrigger>
                      <TooltipContent>Oldest pending item — {s.oldestPendingDays} day{s.oldestPendingDays === 1 ? '' : 's'} since the shift’s work date.</TooltipContent>
                    </Tooltip>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="space-y-1">
                  <div className="font-mono text-3xl font-semibold tabular-nums">{s.pendingCount}</div>
                  <div className="text-xs uppercase tracking-wide text-muted-foreground">Pending</div>
                </div>
                <Separator />
                <div className="flex items-center justify-between text-sm">
                  <span className="text-muted-foreground inline-flex items-center gap-1">
                    <CircleCheck className="size-3.5 text-emerald-600" />
                    Approved this week
                  </span>
                  <span className="font-mono tabular-nums">{s.approvedThisWeek}</span>
                </div>
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {CHIPS[s.stream].map((chip) => (
                    <Button
                      key={chip.label}
                      asChild
                      variant="outline"
                      size="xs"
                      className={TAP_MD}
                    >
                      {/* tap-ok: Button asChild — Radix Slot merges the parent's inline-flex + TAP_MD onto this Link (verified in components/ui/button.tsx) */}
                      <Link href={resolveChipHref(chip.href, today)}>{chip.label}</Link>
                    </Button>
                  ))}
                </div>
              </CardContent>
              <CardFooter className="border-t pt-4">
                <Button asChild variant="ghost" size="sm" className={cn('-mx-2', TAP_MD)}>
                  {/* tap-ok: Button asChild — Radix Slot merges the parent's inline-flex + TAP_MD onto this Link (verified in components/ui/button.tsx) */}
                  <Link href={`?type=${s.stream}`}>
                    View <span className="font-mono tabular-nums mx-1">{s.pendingCount}</span> pending
                    <ArrowRight className="size-4" />
                  </Link>
                </Button>
              </CardFooter>
            </Card>
          )
        })}
      </section>

      {/* Drift summary card — shown when at least one store-shift is drifting.
          Links to the full IDOF-drift anomaly page so admins can resolve them
          without leaving the Manpower Deviation dashboard. */}
      {driftCount > 0 && (
        <section aria-label="Duty-window drift summary">
          <Link href="/dashboard/admin/anomalies/idof-hours-drift" className={cn('block group', TAP_MD)}>
            <Card className="border-amber-400/60 dark:border-amber-500/40 border-l-4 transition-colors group-hover:bg-amber-50/30 dark:group-hover:bg-amber-900/10">
              <CardHeader>
                <CardTitle className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2">
                    <TriangleAlert className="size-4 text-amber-600" />
                    Duty-window drift
                  </span>
                  <Badge variant="outline" className="font-mono tabular-nums bg-amber-100 text-amber-800 border-amber-300">
                    {driftCount} shift{driftCount === 1 ? '' : 's'}
                  </Badge>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-sm text-muted-foreground">
                  {driftCount} store-shift{driftCount === 1 ? '' : 's'} where the explicit duty window disagrees with the authorized IDOF hours. This may inflate unmanned and deviation counts. Resolve by aligning the duty window or IDOF authorization.
                </p>
              </CardContent>
              <CardFooter className="border-t pt-4">
                <span className="inline-flex items-center gap-1 text-sm text-amber-700 group-hover:text-amber-800 font-medium">
                  Resolve drift
                  <ArrowRight className="size-4" />
                </span>
              </CardFooter>
            </Card>
          </Link>
        </section>
      )}

      {/* Cross-stream urgent list */}
      <section aria-label="Most-urgent pending across streams" id="urgent-list" className="scroll-mt-4">
        <Card>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2 text-base">
              <CircleAlert className="size-4 text-destructive" />
              {/* Inline editable count — type any number 1..500 and commit
                  on blur or Enter. Keeps the "Top N oldest pending" label
                  intact for fluent reading. */}
              <span className="inline-flex items-center gap-1.5">
                <span>Top</span>
                <Input
                  type="number"
                  min={1}
                  max={500}
                  value={nInput}
                  onChange={(e) => setNInput(e.target.value)}
                  onBlur={commitN}
                  onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }}
                  className={cn('h-8 w-16 font-mono text-center tabular-nums', TAP_MD)}
                  aria-label="Number of urgent items per page"
                />
                <span>oldest pending</span>
              </span>
              <span className="text-xs font-normal text-muted-foreground">
                {urgentStream === 'all' ? 'across all streams' : `across ${urgentStream}`}
              </span>
              <span className="ml-auto text-xs font-normal text-muted-foreground">
                <span className="font-mono tabular-nums">{urgentVisibleStart}–{urgentVisibleEnd}</span> of <span className="font-mono tabular-nums">{urgentTotal}</span>
              </span>
            </CardTitle>
            {/* Select-all-visible checkbox — keeps batch acting on the
                current page predictable. Indeterminate state shows when
                only some of the visible rows are selected. */}
            {/* Selection exists only to feed the bulk Approve/Deny bar, so it
                goes away with it for a read-only classification. */}
            {canEdit ? (
              <label className={cn('mt-2 flex items-center gap-2', TAP_MD)}>
                {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
                <input
                  type="checkbox"
                  checked={visibleSelectionState === 'all'}
                  ref={(el) => { if (el) el.indeterminate = visibleSelectionState === 'some' }}
                  onChange={toggleSelectAllVisible}
                  aria-label="Select all visible rows"
                  className="size-4 cursor-pointer rounded border-input accent-primary"
                  disabled={urgentRows.length === 0}
                />
                <span className="text-xs text-muted-foreground">
                  {selected.size > 0 ? `${selected.size} selected` : 'Select all visible'}
                </span>
              </label>
            ) : (
              <p className="mt-2 text-xs text-muted-foreground italic">
                Read-only access for your classification — you can review these rows but not decide them.
              </p>
            )}
            {/* Stream filter chips — All / Extensions / Undertime / Unmanned.
                Each click is wrapped in startTransition so the dashboard
                doesn't flash the loading skeleton during the soft RSC
                refetch — the urgent list dims (opacity-60) instead while
                isPending. */}
            <div className="mt-2 flex flex-wrap gap-1">
              {(['all', 'extensions', 'undertime', 'unmanned'] as const).map((s) => (
                <Button
                  key={s}
                  size="xs"
                  variant={urgentStream === s ? 'default' : 'outline'}
                  onClick={() => softNav(urgentHref({ stream: s }))}
                  disabled={isPending && urgentStream !== s}
                  className={cn('capitalize', TAP_MD)}
                >
                  {s === 'all' ? 'All' : s}
                </Button>
              ))}
            </div>
          </CardHeader>
          <CardContent className={`px-0 transition-opacity ${isPending ? 'opacity-60' : ''}`}>
            {urgentRows.length === 0 ? (
              <p className="px-6 pb-2 text-sm text-muted-foreground">No pending items across all streams.</p>
            ) : (
              <ul className="divide-y border-y">
                {urgentRows.map((row) => {
                  const k = rowKey(row)
                  const isExpanded = expandedKey === k
                  const isSelected = selected.has(k)
                  const detail = detailCache.get(k)
                  const isLoadingDetail = detailLoading === k
                  return (
                    <li
                      key={`${row.stream}-${row.id}`}
                      className={`${isSelected ? 'bg-accent/40' : ''} ${isExpanded ? 'bg-muted/30' : ''}`}
                    >
                      {/* Row body. Click anywhere outside the checkbox /
                          buttons to toggle inline expansion. Role=button +
                          aria-expanded for a11y; keyboard space/enter
                          toggles too. */}
                      <div
                        role="button"
                        tabIndex={0}
                        aria-expanded={isExpanded}
                        onClick={() => toggleExpand(row)}
                        onMouseEnter={() => prefetchDetail(row)}
                        onFocus={() => prefetchDetail(row)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault()
                            toggleExpand(row)
                          }
                        }}
                        className={cn('flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 text-sm sm:px-6 cursor-pointer hover:bg-muted/20', TAP_MD)}
                      >
                        {canEdit && (
                          <label
                            className={cn(TAP_ICON_MD, 'inline-flex shrink-0 items-center justify-center')}
                            // The row behind this box is itself `role="button"` and
                            // expands on click, and the 16px input's own
                            // stopPropagation only covers the input. Without the same
                            // guard on the label, a tap in the 44px box would select
                            // the row AND expand it. Same shape, same fix as
                            // discipline-cases/CaseTables.tsx:56.
                            onClick={(e) => e.stopPropagation()}
                          >
                            {/* tap-ok: native checkbox — the wrapping <label> above is a real 44x44 box and forwards the tap */}
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleSelect(row)}
                              onClick={(e) => e.stopPropagation()}
                              aria-label={`Select ${row.stream} ${row.label}`}
                              className="size-4 cursor-pointer rounded border-input accent-primary"
                            />
                          </label>
                        )}
                        <Badge
                          variant="outline"
                          className={`${STREAM_BADGE_CLASS[STREAM_BADGE_TONE[row.stream]]} w-24 shrink-0 justify-center capitalize`}
                        >
                          {row.stream}
                        </Badge>
                        <div className="order-3 sm:order-none w-full sm:w-auto sm:flex-1 min-w-0">
                          <div className="truncate">{row.label}</div>
                          {row.subtitle && (
                            <div className="truncate text-xs text-muted-foreground">{row.subtitle}</div>
                          )}
                          {row.reason && (
                            <div className="truncate text-xs italic text-muted-foreground">{row.reason}</div>
                          )}
                        </div>
                        <Badge variant={row.daysPending >= 3 ? 'destructive' : 'secondary'} className="font-mono tabular-nums">
                          {row.daysPending}d
                        </Badge>
                        {/* Action buttons stop click propagation so they
                            don't trigger row expansion. */}
                        <div className="order-4 sm:order-none flex w-full justify-end gap-2 sm:w-auto" onClick={(e) => e.stopPropagation()}>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => setDetail(row)}
                            aria-label={`View ${row.stream} ${row.label}`}
                            className={TAP_MD}
                          >
                            <Eye className="size-3.5" />
                            View
                          </Button>
                          {canEdit && (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                variant="success"
                                onClick={() => open(row, 'approve')}
                                aria-label={`Approve ${row.stream} ${row.label}`}
                                className={TAP_MD}
                              >
                                Approve
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="destructive"
                                onClick={() => open(row, 'deny')}
                                aria-label={`Deny ${row.stream} ${row.label}`}
                                className={TAP_MD}
                              >
                                Deny
                              </Button>
                            </>
                          )}
                        </div>
                      </div>

                      {/* Inline expansion — lazy-fetched detail rendered
                          below the row when expanded. Same per-stream
                          ExpandedPanel components the Sheet uses. */}
                      {isExpanded && (
                        <div className="border-t" aria-busy={isLoadingDetail}>
                          {isLoadingDetail && !detail && (
                            <div className="p-4 space-y-2">
                              <Skeleton className="h-4 w-3/4" />
                              <Skeleton className="h-4 w-2/3" />
                              <Skeleton className="h-20 w-full" />
                            </div>
                          )}
                          {detail?.stream === 'extensions' && <ExtensionExpandedPanel row={detail.data} isAdmin={isAdmin} canEdit={canEdit} />}
                          {detail?.stream === 'undertime'  && <UndertimeExpandedPanel  row={detail.data} isAdmin={isAdmin} canEdit={canEdit} />}
                          {detail?.stream === 'unmanned'   && <UnmannedExpandedPanel   row={detail.data} isAdmin={isAdmin} canEdit={canEdit} />}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
          </CardContent>
          <CardFooter className="flex flex-wrap items-center justify-end gap-2 border-t pt-4 text-sm">
            <Button
              type="button"
              disabled={urgentPage <= 1 || isPending}
              size="sm"
              variant="outline"
              onClick={() => softNav(urgentHref({ page: urgentPage - 1 }))}
              aria-label="Previous page"
              className={TAP_MD}
            >
              <ChevronLeft className="size-4" />Prev
            </Button>
            <span className="text-xs text-muted-foreground tabular-nums">
              Page <span className="font-mono">{urgentPage}</span> of <span className="font-mono">{urgentTotalPages}</span>
            </span>
            <Button
              type="button"
              disabled={urgentPage >= urgentTotalPages || isPending}
              size="sm"
              variant="outline"
              onClick={() => softNav(urgentHref({ page: urgentPage + 1 }))}
              aria-label="Next page"
              className={TAP_MD}
            >
              Next<ChevronRight className="size-4" />
            </Button>
          </CardFooter>
        </Card>
      </section>

      {/* Recent activity feed (collapsed by 5s sliding-window per actor+action) */}
      <section aria-label="Recent activity">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Recent activity</CardTitle>
          </CardHeader>
          <CardContent>
            {feedEntries.length === 0 ? (
              <p className="text-sm text-muted-foreground">No recent review activity.</p>
            ) : (
              <ul className="space-y-2 text-sm">
                {feedEntries.map((e) => (
                  <li key={e.key} className="flex items-start gap-3">
                    <ChevronRight className="size-3.5 mt-0.5 text-muted-foreground" />
                    <span className="flex-1">{renderFeedEntry(e)}</span>
                    <time className="text-xs text-muted-foreground tabular-nums whitespace-nowrap" dateTime={e.createdAt}>
                      {relativeTime(e.createdAt, nowMs)}
                    </time>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </section>

      {/* Floating bulk action bar — visible when at least one urgent row is
          selected. Approve / Deny route through BulkConfirmDialog 'single'
          mode (which captures the shared reviewer note inline). */}
      {canEdit && selected.size > 0 && (
        <div className="fixed inset-x-0 bottom-4 z-50 flex justify-center px-4 pointer-events-none">
          <div className="pointer-events-auto flex flex-wrap items-center gap-3 rounded-full border bg-card px-4 py-2 shadow-lg">
            <span className="text-sm font-medium">
              <span className="font-mono tabular-nums">{selected.size}</span> selected
            </span>
            <Button
              size="sm"
              variant="success"
              onClick={() => setBulkDialog({ action: 'approve' })}
              disabled={submitting}
              className={TAP_MD}
            >
              Approve
            </Button>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => setBulkDialog({ action: 'deny' })}
              disabled={submitting}
              className={TAP_MD}
            >
              Deny
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setSelected(new Set())}
              disabled={submitting}
              className={TAP_MD}
            >
              Clear
            </Button>
          </div>
        </div>
      )}

      {/* Bulk confirm — single mode with count > 1. Same friction surface
          (note required on deny, optional on approve) as the per-row case. */}
      <BulkConfirmDialog
        open={canEdit && bulkDialog != null}
        mode="single"
        count={selected.size}
        action={bulkDialog?.action ?? 'approve'}
        sharedNote=""
        singleLabel={`${selected.size} item${selected.size === 1 ? '' : 's'}`}
        onConfirm={confirmBulk}
        onClose={() => { if (!submitting) setBulkDialog(null) }}
      />

      {/* Slide-in detail sheet for the View button. */}
      <UrgentDetailSheet
        row={detail}
        open={detail != null}
        onOpenChange={(o) => { if (!o) setDetail(null) }}
        isAdmin={isAdmin}
        canEdit={canEdit}
      />

      {/* Single-row inline action dialog. Uses BulkConfirmDialog's 'single'
          mode which mirrors the per-row Approve/Deny friction surface. */}
      <BulkConfirmDialog
        open={canEdit && !!dialog}
        mode="single"
        count={1}
        action={dialog?.action ?? 'approve'}
        sharedNote=""
        singleLabel={dialog ? `${dialog.row.stream} · ${dialog.row.label}` : undefined}
        onConfirm={confirm}
        onClose={() => { if (!submitting) setDialog(null) }}
      />

      {error && (
        <div
          role="alert"
          className="fixed bottom-4 right-4 max-w-sm rounded-lg border border-destructive/50 bg-destructive/10 px-4 py-2 text-sm text-destructive shadow-lg"
        >
          {error}
        </div>
      )}
    </div>
  )
}
