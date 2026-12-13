'use client'

import { Fragment, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { useUrlParams } from '@/lib/use-url-params'
import {
  ExternalLink,
  Archive,
  Zap,
  FileText,
  FileSpreadsheet,
  File as FileIcon,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  SearchX,
  FolderArchive,
  X,
  CheckCircle2,
} from 'lucide-react'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog'
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { dmcTypeLabel } from '@/lib/manhour/documents'
import { getArchiveSignedUrl, voidDocument } from './actions'
import UploadButton from './UploadButton'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { downloadSignedUrl, openPendingTab } from '@/lib/ui/new-tab-fallback'

const DMC_PORTAL_HREF = '/dashboard/admin/manhour/dmc'

export type ArchiveRow = {
  id: string
  source: 'archived' | 'live'
  detachmentName: string
  docType: 'dmc' | 'dar' | 'other'
  dmcPeriodType: string | null
  periodLabel: string
  periodStart: string | null
  periodEnd: string | null
  displayName: string
  fileKind: 'pdf' | 'xls' | 'xlsx' | 'other'
  // No `bucket` / `filePath`: getArchiveSignedUrl takes the row id and looks
  // both up server-side, so the raw storage key no longer ships to the browser.
  occurredAt: string // ISO string
  actorName: string
  notes: string | null
  signed: boolean | null
  voidable: boolean
}

type Props = {
  rows: ArchiveRow[]
  source: string
  det: string
  type: string
  q: string
  page: number
  pageSize: number
  totalPages: number
  total: number
  /** Manhour-section edit right (classification axis), computed once in
   *  page.tsx via canEditSection and threaded in. Defaults to false so a
   *  missing prop fails closed — Void and the empty-state Upload CTA drop out
   *  and the table stays a pure read surface (View / Open in DMC still work,
   *  since getArchiveSignedUrl is a read). */
  canEdit?: boolean
}

const TYPE_STYLE: Record<ArchiveRow['docType'], { label: string; cls: string }> = {
  dmc: { label: 'DMC', cls: 'bg-indigo-50 text-indigo-700' },
  dar: { label: 'DAR', cls: 'bg-teal-50 text-teal-700' },
  other: { label: 'Other', cls: 'bg-gray-100 text-gray-600' },
}

function fmtDate(d: string): string {
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila', year: 'numeric', month: 'short', day: 'numeric',
  })
}

function periodRange(s: string | null, e: string | null): string | null {
  if (!s && !e) return null
  if (s && e) return `${fmtDate(s)} – ${fmtDate(e)}`
  return fmtDate((s || e) as string)
}

function FileKindIcon({ kind }: { kind: ArchiveRow['fileKind'] }) {
  if (kind === 'pdf') return <FileText className="h-4 w-4 shrink-0 text-rose-500" aria-hidden />
  if (kind === 'xls' || kind === 'xlsx')
    return <FileSpreadsheet className="h-4 w-4 shrink-0 text-emerald-600" aria-hidden />
  return <FileIcon className="h-4 w-4 shrink-0 text-gray-400" aria-hidden />
}

function SourceBadge({ source }: { source: ArchiveRow['source'] }) {
  if (source === 'live') {
    return (
      <span className="inline-flex items-center gap-1 rounded bg-indigo-50 px-1.5 py-0.5 text-[11px] font-semibold text-indigo-700">
        <Zap className="h-3 w-3" aria-hidden /> Live
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 rounded bg-gray-100 px-1.5 py-0.5 text-[11px] font-medium uppercase tracking-wide text-gray-500">
      <Archive className="h-3 w-3" aria-hidden /> Archived
    </span>
  )
}

export default function ArchiveTable({ rows, source, det, type, q, page, pageSize, totalPages, total, canEdit = false }: Props) {
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2')

  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const pathname = usePathname()
  const { writeParams } = useUrlParams()

  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirmRow, setConfirmRow] = useState<ArchiveRow | null>(null)
  const [voiding, setVoiding] = useState(false)
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null)

  const hasFilters = !!(source || det || type || q)

  function toggleExpand(id: string) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function onView(row: ArchiveRow) {
    setBusyId(row.id)
    // A PDF previews in place and a spreadsheet downloads in this page (no tab: it would stay open and empty beside the download). Anything else opens in its own tab:
    // claim the tab inside the click, before the signing call (a late window.open is dropped by the pop-up blocker).
    const isSheet = row.fileKind === 'xls' || row.fileKind === 'xlsx'
    const tab = row.fileKind === 'pdf' || isSheet ? null : openPendingTab()
    try {
      const res = await getArchiveSignedUrl(row.id)
      // getArchiveSignedUrl revalidates nothing: a refresh owed by an earlier rejected void/upload runs now (ok or returned error).
      if (noteServerReached()) void safeRefresh()
      if (!res.ok || !res.data) {
        toast.error(res.ok ? 'Could not generate a link for this file.' : res.error)
        return
      }
      if (row.fileKind === 'pdf') setPreview({ url: res.data.url, name: row.displayName })
      else if (isSheet) downloadSignedUrl(res.data.url, 'Could not generate a link for this file.')
      else tab?.show(res.data.url, 'Could not generate a link for this file.', 'file')
    } catch (e) {
      if (isNextRedirect(e)) return
      // Read-only call: nothing may have landed, so no recovery refresh; fixed text only (Rule S).
      addBreadcrumbLazy('action.rejected', 'archive:signed-url')
      toast.error(actionFailureText(e, 'Could not open the file — check your connection and try again.'))
    } finally {
      tab?.cancel()
      setBusyId((cur) => (cur === row.id ? null : cur))
    }
  }

  async function performVoid() {
    if (!confirmRow) return
    // Fail closed before the server round-trip. The Void button that opens this
    // dialog is already hidden when !canEdit; this is the backstop, and it
    // mirrors the message voidDocument's own requireSectionEdit would return.
    if (!canEdit) {
      toast.error('Read-only access for your classification')
      return
    }
    setVoiding(true)
    try {
      const res = await voidDocument(confirmRow.id)
      // The server answered. voidDocument revalidates nothing, so on ok the refresh below repaints; after a returned error a refresh owed by an
      // earlier rejected call (it may have landed) runs now.
      const refreshOwed = noteServerReached()
      if (res.ok) {
        toast.success(`Voided "${confirmRow.displayName}". The stored file is retained.`)
        setConfirmRow(null)
        void safeRefresh()
      } else {
        toast.error(res.error)
        if (refreshOwed) void safeRefresh()
      }
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'archive:void-document')
      // The call itself rejected (network drop, deploy). voidDocument is a single update
      // that may have landed with only the response lost, so repaint once to show the
      // truth; the dialog stays open (busy cleared below) so the admin can see and retry.
      toast.error(actionFailureText(e, 'Void failed — check your connection and try again.'))
      if (!isSignedOutRejection(e)) void safeRefresh()
    } finally {
      setVoiding(false)
    }
  }

  // Own only the `page` key. `source`/`det`/`type`/`q` used to be rebuilt here
  // from props — but those props are the server-rendered values, one RSC
  // round-trip behind the URL, so a quick filter-then-paginate silently
  // reverted the filter. writeParams builds from the live pending-aware query
  // instead, so source/det/type/q simply carry over unchanged from whatever's
  // currently in (or in flight to) the URL.
  function goToPage(p: number) {
    writeParams((next) => {
      if (p > 1) next.set('page', String(p))
      else next.delete('page')
    }, { push: true })
  }

  const rangeStart = total === 0 ? 0 : (page - 1) * pageSize + 1
  const rangeEnd = total === 0 ? 0 : rangeStart + rows.length - 1

  return (
    <div className="space-y-3">
      {rows.length === 0 ? (
        hasFilters ? (
          <div className="flex flex-col items-center gap-3 rounded-lg border border-gray-200 bg-white px-4 py-12 text-center">
            <SearchX className="h-8 w-8 text-gray-300" aria-hidden />
            <div>
              <p className="text-sm font-medium text-gray-700">No documents match these filters</p>
              <p className="mt-0.5 text-sm text-gray-400">Try a different source, detachment, type, or period.</p>
            </div>
            <button
              type="button"
              onClick={() => router.push(pathname, { scroll: false })}
              className={cn('rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 transition hover:bg-gray-50', TAP_MD)}
            >
              Clear filters
            </button>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-gray-300 bg-white px-4 py-14 text-center">
            <FolderArchive className="h-9 w-9 text-gray-300" aria-hidden />
            <p className="text-sm font-medium text-gray-700">No documents yet</p>
            <p className="mx-auto max-w-sm text-sm text-gray-400">
              Uploaded archives and generated DMCs for your detachments will appear here.
            </p>
            {canEdit && <UploadButton variant="soft" label="Upload your first document" />}
          </div>
        )
      ) : (
        <div className="overflow-hidden rounded-lg border border-gray-200 bg-white">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-sm">
              <thead className="border-b border-gray-200 bg-gray-50">
                <tr>
                  <th className={`w-[110px] px-3 ${padY} text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500`}>Source</th>
                  <th className={`px-3 ${padY} text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500`}>Detachment</th>
                  <th className={`w-[150px] px-3 ${padY} text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500`}>Type</th>
                  <th className={`px-3 ${padY} text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500`}>Period</th>
                  <th className={`px-3 ${padY} text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500`}>File</th>
                  <th className={`w-[170px] px-3 ${padY} text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500`}>Date</th>
                  <th className={`w-[150px] px-3 ${padY} text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500`}>By</th>
                  <th className={`w-[150px] px-3 ${padY} text-right text-[11px] font-semibold uppercase tracking-wider text-gray-500`}>Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((r) => {
                  const busy = busyId === r.id
                  const range = periodRange(r.periodStart, r.periodEnd)
                  const subType = dmcTypeLabel(r.dmcPeriodType)
                  const hasDetail = !!(r.notes || range || subType)
                  const isOpen = expanded.has(r.id)
                  return (
                    <Fragment key={r.id}>
                      <tr className="align-middle transition-colors hover:bg-gray-50">
                        <td className={`px-3 ${padY}`}><SourceBadge source={r.source} /></td>
                        <td className={`px-3 ${padY} font-medium text-gray-800`}>
                          <div className="flex items-center gap-1.5">
                            {hasDetail ? (
                              <button
                                type="button"
                                onClick={() => toggleExpand(r.id)}
                                aria-label={isOpen ? 'Hide details' : 'Show details'}
                                aria-expanded={isOpen}
                                className={cn('rounded p-0.5 text-gray-400 transition hover:bg-gray-100 hover:text-gray-600', TAP_ICON_MD)}
                              >
                                {isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                              </button>
                            ) : (
                              <span className="w-5 shrink-0" aria-hidden />
                            )}
                            {r.detachmentName}
                          </div>
                        </td>
                        <td className={`px-3 ${padY}`}>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className={`inline-flex items-center rounded px-1.5 py-0.5 text-[11px] font-semibold ${TYPE_STYLE[r.docType].cls}`}>
                              {TYPE_STYLE[r.docType].label}
                            </span>
                            {subType && <span className="text-[11px] text-gray-500">{subType}</span>}
                            {r.source === 'live' && (
                              r.signed ? (
                                <span className="inline-flex items-center gap-0.5 rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                                  <CheckCircle2 className="h-3 w-3" aria-hidden /> Signed
                                </span>
                              ) : (
                                <span className="rounded bg-gray-100 px-1.5 py-0.5 text-[10px] font-medium text-gray-500">Unsigned</span>
                              )
                            )}
                          </div>
                        </td>
                        <td className={`px-3 ${padY} text-gray-800`}>{r.periodLabel}</td>
                        <td className={`max-w-[260px] px-3 ${padY} text-gray-600`}>
                          <span className="flex items-center gap-2" title={r.displayName}>
                            <FileKindIcon kind={r.fileKind} />
                            <span className="truncate">{r.displayName}</span>
                          </span>
                        </td>
                        <td className={`whitespace-nowrap px-3 ${padY} text-xs tabular-nums text-gray-700`}><PhtDateTime value={r.occurredAt} preset="medium" /></td>
                        <td className={`max-w-[150px] truncate px-3 ${padY} text-xs text-gray-600`} title={r.actorName}>{r.actorName}</td>
                        <td className={`px-3 ${padY}`}>
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => onView(r)}
                              disabled={busy}
                              className={cn('inline-flex items-center gap-1 rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 transition hover:bg-gray-50 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500', TAP_MD)}
                            >
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                              View
                            </button>
                            {/* Void is the only write in this table — dropped
                                for a read-only classification. Non-voidable
                                (live DMC) rows keep their portal link either
                                way; it is navigation, not a write. */}
                            {r.voidable ? (
                              canEdit && <button
                                type="button"
                                onClick={() => setConfirmRow(r)}
                                disabled={busy}
                                className={cn('inline-flex items-center gap-1 rounded border border-rose-200 bg-white px-2 py-1 text-xs text-rose-600 transition hover:bg-rose-50 disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500', TAP_MD)}
                              >
                                <Archive className="h-3.5 w-3.5" aria-hidden />
                                Void
                              </button>
                            ) : (
                              <a
                                href={DMC_PORTAL_HREF}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={cn('inline-flex items-center gap-1 rounded border border-gray-300 bg-white px-2 py-1 text-xs text-gray-700 transition hover:bg-gray-50', TAP_MD)}
                              >
                                Open in DMC
                                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                              </a>
                            )}
                          </div>
                        </td>
                      </tr>
                      {hasDetail && isOpen && (
                        <tr className="bg-gray-50/60">
                          <td colSpan={8} className="px-3 pb-3 pt-0">
                            <div className="grid gap-2 pl-[3.25rem] text-xs text-gray-600 sm:grid-cols-2">
                              {range && (
                                <div><span className="font-medium text-gray-500">Coverage period: </span>{range}</div>
                              )}
                              <div>
                                <span className="font-medium text-gray-500">File: </span>
                                {r.displayName} · {r.fileKind.toUpperCase()}
                                {subType ? ` · ${subType}` : ''}
                              </div>
                              {r.notes && (
                                <div className="sm:col-span-2">
                                  <span className="font-medium text-gray-500">Notes: </span>
                                  <span className="whitespace-pre-wrap">{r.notes}</span>
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {total > 0 && (
        <div className="flex items-center justify-between text-xs text-gray-500">
          <span className="tabular-nums">
            Showing {rangeStart.toLocaleString()}–{rangeEnd.toLocaleString()} of {total.toLocaleString()}{' '}
            document{total === 1 ? '' : 's'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => goToPage(Math.max(1, page - 1))}
              disabled={page <= 1}
              className={cn('inline-flex items-center gap-1 rounded-md border border-gray-300 px-2 py-1 transition hover:bg-gray-50 disabled:pointer-events-none disabled:opacity-40', TAP_MD)}
            >
              <ChevronLeft className="h-4 w-4" aria-hidden />
              Prev
            </button>
            <span className="tabular-nums">Page {page} of {totalPages}</span>
            <button
              type="button"
              onClick={() => goToPage(Math.min(totalPages, page + 1))}
              disabled={page >= totalPages}
              className={cn('inline-flex items-center gap-1 rounded-md border border-gray-300 px-2 py-1 transition hover:bg-gray-50 disabled:pointer-events-none disabled:opacity-40', TAP_MD)}
            >
              Next
              <ChevronRight className="h-4 w-4" aria-hidden />
            </button>
          </div>
        </div>
      )}

      <Dialog open={!!preview} onOpenChange={(o) => { if (!o) setPreview(null) }}>
        <DialogContent
          showCloseButton={false}
          aria-describedby={undefined}
          className="flex h-[85dvh] w-[92vw] max-w-5xl flex-col gap-0 p-0 sm:max-w-5xl"
        >
          <DialogHeader className="flex-row items-center justify-between gap-3 space-y-0 border-b px-4 py-2.5">
            <DialogTitle className="flex min-w-0 items-center gap-2 text-sm font-medium">
              <FileText className="h-4 w-4 shrink-0 text-rose-500" aria-hidden />
              <span className="truncate">{preview?.name}</span>
            </DialogTitle>
            <div className="flex shrink-0 items-center gap-2">
              {preview && (
                <a
                  href={preview.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn('inline-flex items-center gap-1 rounded border border-gray-300 px-2 py-1 text-xs text-gray-700 transition hover:bg-gray-50', TAP_MD)}
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                  Open in new tab
                </a>
              )}
              <DialogClose
                className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center rounded p-1 text-gray-500 transition hover:bg-gray-100 hover:text-gray-700')}
                aria-label="Close preview"
              >
                <X className="h-4 w-4" aria-hidden />
              </DialogClose>
            </div>
          </DialogHeader>
          {preview && (
            <iframe src={preview.url} title={preview.name} className="min-h-0 flex-1 rounded-b-lg bg-gray-100" />
          )}
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!confirmRow} onOpenChange={(o) => { if (!o && !voiding) setConfirmRow(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Void this archived document?</AlertDialogTitle>
            <AlertDialogDescription>
              "{confirmRow?.displayName}" will be hidden from the archive. The stored file is
              retained and the entry can be re-added later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={voiding} className={TAP_MD}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); performVoid() }}
              disabled={voiding}
              className={cn('bg-rose-600 text-white hover:bg-rose-700 focus-visible:ring-rose-500', TAP_MD)}
            >
              {voiding ? 'Voiding…' : 'Void document'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
