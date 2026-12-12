'use client'

import React, { useMemo, useState, useEffect, useCallback, useTransition, useRef } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu'
import ViewToggle from '@/components/ui/ViewToggle'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import SaFilterSelect from '@/components/reports/SaFilterSelect'
import { useTableView } from '@/lib/use-table-view'
import { TAP_SLOP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useCardColumns, CARD_GRID_CLASS } from '@/lib/use-card-columns'
import { fetchFullUir } from '@/lib/uir/fetch-full-uir'
import { useUirCopy } from '@/lib/uir/use-uir-copy'
import type { UirForCopy } from '@/lib/uir/format-uir-copy'
import { returnToPendingUirAction } from '../actions'
import { setUirStatusBulk } from '../actions'
import { reassignUirs } from '../actions'
import { softDeleteUirs } from '@/app/dashboard/admin/reports-trash/actions'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useRowSelection } from '@/components/admin/bulk/useRowSelection'
import BulkBar, { type BulkBarAction } from '@/components/admin/bulk/BulkBar'
import ReassignDialog, { type ReassignResult } from '@/components/admin/bulk/ReassignDialog'
import { useRememberedPageSize } from '@/lib/ui/use-remembered-page-size'
import { useUrlParams } from '@/lib/use-url-params'
import { TAP_MD, TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { PhtDate } from '@/components/datetime/PhtDate'
import McdoSendChip, { type McdoChipData } from '@/components/reports/McdoSendChip'
import FiledLateChip from '@/components/uir/FiledLateChip'
import { useUirGuardRates } from '@/components/uir-stats/useUirGuardRates'
import { approvedRatesWindow } from '@/lib/ai-grammar/rates-range'
import { rateCell } from '@/lib/ai-grammar/rates-format'
import { CoveringViewOnlyBadge } from '../CoveringViewOnlyBadge'

type ApprovedUirRow = {
  id: string
  uir_ref: string | null
  incident_date: string
  created_at: string
  filed_at?: string | null
  approved_at: string | null
  risk_category: string | null
  incident_type: string | null
  store_id: string | null
  store_name: string | null
  detachment_id: string | null
  detachment_name: string | null
  guard_id: string
  guard_name: string | null
  guard_code: string | null
  who_text: string | null
  what_text: string | null
  /** Readable only through a coverage window (the viewer covers this site): no select box, no Return to Pending, no copy-link. Server-computed, never the gate. */
  view_only?: boolean
}

// Copy menu for an approved row. Reuses the shared copy stack: identity
// comes from the row (which carries guard_code here), narrative is fetched
// on demand via fetchFullUir so the summary payload stays small — same
// pattern as the queue's UirRowActions. `relative z-[2]` lets the trigger
// sit above the card view's stretched overlay link.
const NO_CHIPS: Record<string, McdoChipData> = {}

function ApprovedCopyMenu({ row, saName }: { row: ApprovedUirRow; saName: string | null }) {
  const getUir = useCallback(async (): Promise<UirForCopy> => {
    const n = await fetchFullUir(row.id)
    if (!n) throw new Error('UIR not found')
    return {
      id: row.id,
      uir_ref: row.uir_ref,
      guard_name: row.guard_name,
      guard_code: row.guard_code,
      location_name: row.detachment_name ?? row.store_name,
      sa_name: saName,
      review_status: 'approved',
      risk_category: n.risk_category,
      incident_type: n.incident_type,
      incident_date: n.incident_date,
      created_at: n.created_at,
      who_text: n.who_text,
      what_text: n.what_text,
      when_text: n.when_text,
      where_text: n.where_text,
      why_text: n.why_text,
      how_text: n.how_text,
      actions_taken: n.actions_taken,
      agency_notified: n.agency_notified,
      guard_controllable: n.guard_controllable,
      latitude: n.latitude,
      longitude: n.longitude,
      email_recipients: n.email_recipients,
    }
  }, [row, saName])

  const { copyText, copyEmail, copyLink, busy } = useUirCopy({ id: row.id, getUir })

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {/* TAP_MD (not opted out) — shared by the table <td> (compact at md+) and
            the card footer (44px below md). Must keep relative z-[2]: the card
            footer sits above the card's absolute inset-0 stretched overlay Link. */}
        <button
          type="button"
          disabled={busy}
          className={`relative z-[2] inline-flex items-center text-xs font-medium text-gray-600 hover:text-gray-900 disabled:opacity-50 ${TAP_MD}`}
        >
          Copy ▾
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={copyText} disabled={busy}>📋 Copy</DropdownMenuItem>
        <DropdownMenuItem onClick={copyEmail} disabled={busy}>✉️ Copy for email</DropdownMenuItem>
        <DropdownMenuItem onClick={copyLink}>🔗 Copy link</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface Props {
  rows: ApprovedUirRow[]
  stores: { id: string; name: string }[]
  isAdmin: boolean
  isSuperAdmin: boolean
  /** Classification axis, computed server-side and threaded down — never re-derive in a child. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  sas: { id: string; name: string; storeIds: string[]; detachmentIds: string[] }[]
  storeToSaName: Record<string, string>
  detachmentToSaName: Record<string, string>
  totalApproved: number
  riskCounts: Record<string, number>
  trend: { incident_date: string; risk_category: string | null }[]
  filters: {
    storeId?: string
    saId?: string
    guard: string
    risk?: string
    from?: string
    to?: string
  }
  page: number
  pageSize: number
  // Server-computed (todayPHT()) — never derive from Date.now() here, or the
  // server HTML and the device clock can disagree and fail hydration.
  today: string
  /** Server-computed (uirAiRatesHint): false while both UIR AI switches are Off. A network hint, never the gate; defaults false so an unthreaded caller fails closed. */
  aiRatesHint?: boolean
  /** Server-computed (uirCoachingAudience): show a "Coaching →" link per row's guard. Defaults false so an unthreaded caller fails closed. */
  showCoaching?: boolean
  /** McDo send state per UIR id (McDonald's section only). */
  mcdoChips?: Record<string, McdoChipData>
}

const RISK_DOT: Record<string, string> = {
  blue: 'bg-blue-500',
  red: 'bg-red-500',
  orange: 'bg-orange-500',
  green: 'bg-green-500',
}

const RISK_BAR: Record<string, string> = {
  blue: 'bg-blue-400',
  red: 'bg-red-400',
  orange: 'bg-orange-400',
  green: 'bg-green-500',
}

const RISK_COLORS: Record<string, string> = {
  blue: 'bg-blue-400',
  red: 'bg-red-400',
  orange: 'bg-orange-400',
  green: 'bg-green-500',
}

const CODE_LABEL: Record<string, string> = {
  blue: 'Code Blue',
  red: 'Code Red',
  orange: 'Code Orange',
  green: 'Code Green',
}

const RISK_KEYS = ['blue', 'red', 'orange', 'green'] as const

const RISK_OPTIONS = ['blue', 'green', 'orange', 'red'] as const

// ── Trend Chart ─────────────────────────────────────────────────────────────

function TrendChart({ trend, today }: { trend: { incident_date: string; risk_category: string | null }[]; today: string }) {
  const months = useMemo(() => {
    // `today` is server-computed (todayPHT()) — never derive it from Date.now()
    // here, or the server HTML and the device clock can disagree and fail
    // hydration. Noon-UTC anchored so DOW/month math is stable regardless of
    // host timezone (see lib/datetime/pht.ts).
    const nowPht = new Date(`${today}T12:00:00Z`)
    // PHT 'YYYY-MM' key for a timestamptz, computed in Asia/Manila.
    const phtKey = (iso: string) => {
      const p = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit',
      }).formatToParts(new Date(iso))
      return `${p.find((x) => x.type === 'year')!.value}-${p.find((x) => x.type === 'month')!.value}`
    }
    // Pre-tally incidents into PHT month-keys once.
    const tally = new Map<string, Record<string, number>>()
    for (const r of trend) {
      const key = phtKey(r.incident_date)
      if (!tally.has(key)) tally.set(key, { blue: 0, red: 0, orange: 0, green: 0 })
      const cat = r.risk_category ?? 'blue'
      const bucket = tally.get(key)!
      bucket[cat] = (bucket[cat] ?? 0) + 1
    }
    return Array.from({ length: 6 }, (_, i) => {
      // i-th month back, anchored on PHT-now's UTC year/month.
      const d = new Date(Date.UTC(nowPht.getUTCFullYear(), nowPht.getUTCMonth() - (5 - i), 1))
      const yr = d.getUTCFullYear()
      const mo = d.getUTCMonth()
      const key = `${yr}-${String(mo + 1).padStart(2, '0')}`
      const monthLabel = new Intl.DateTimeFormat('en-PH', { month: 'short', timeZone: 'UTC' }).format(d)
      const yearLabel = String(yr)
      const counts = tally.get(key) ?? { blue: 0, red: 0, orange: 0, green: 0 }
      const total = Object.values(counts).reduce((a, b) => a + b, 0)
      return { monthLabel, yearLabel, counts, total }
    })
  }, [trend, today])

  const maxTotal = Math.max(...months.map((m) => m.total), 1)
  const BAR_H = 96

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-5">
      <div className="flex items-center justify-between mb-4">
        <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
          Monthly Trend (Last 6 Months)
        </p>
        <div className="flex gap-3 flex-wrap">
          {RISK_KEYS.map((cat) => (
            <div key={cat} className="flex items-center gap-1">
              <span className={`w-2 h-2 rounded-sm ${RISK_COLORS[cat]}`} />
              <span className="text-xs text-gray-500 capitalize">{cat}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Bar area — fixed height, bars grow from bottom */}
      <div className="flex items-end gap-2" style={{ height: `${BAR_H}px` }}>
        {months.map(({ monthLabel, yearLabel, counts, total }) => {
          const barH = total > 0 ? Math.max(Math.round((total / maxTotal) * BAR_H), 8) : 0
          return (
            <div
              key={`${monthLabel}-${yearLabel}`}
              className="flex-1 flex flex-col justify-end"
              style={{ height: '100%' }}
            >
              {total > 0 && (
                <p className="text-xs font-semibold text-gray-600 text-center mb-1">{total}</p>
              )}
              <div
                className="w-full flex flex-col-reverse rounded overflow-hidden"
                style={{ height: `${barH}px` }}
              >
                {RISK_KEYS.map((cat) =>
                  counts[cat] > 0 ? (
                    <div
                      key={cat}
                      className={`w-full ${RISK_COLORS[cat]}`}
                      style={{ flex: counts[cat] }}
                      title={`${cat}: ${counts[cat]}`}
                    />
                  ) : null,
                )}
              </div>
            </div>
          )
        })}
      </div>

      {/* Month labels below */}
      <div className="flex gap-2 mt-2">
        {months.map(({ monthLabel, yearLabel }) => (
          <div key={`${monthLabel}-${yearLabel}`} className="flex-1 text-center">
            <p className="text-xs text-gray-500 font-medium">{monthLabel}</p>
            <p className="text-xs text-gray-400">{yearLabel}</p>
          </div>
        ))}
      </div>
    </div>
  )
}

// ── Main Dashboard ───────────────────────────────────────────────────────────

export default function ApprovedUirDashboard({
  rows,
  stores,
  isAdmin,
  isSuperAdmin,
  canEdit = false,
  sas,
  storeToSaName,
  detachmentToSaName,
  totalApproved,
  riskCounts,
  trend,
  filters,
  page,
  pageSize,
  today,
  aiRatesHint = false,
  showCoaching = false,
  mcdoChips = NO_CHIPS,
}: Props) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const searchParams = useSearchParams()
  const { writeParams } = useUrlParams()
  // After an action RETURNS (ok or a returned error): the server answered, so a connection-lost toast the user followed is dismissed. A returned
  // error revalidates nothing, so a refresh owed from an earlier rejection runs now; an ok result is followed by its own refresh.
  const served = (failed: boolean) => { if (noteServerReached() && failed) void safeRefresh() }
  const [view, changeView] = useTableView('ewApprovedUirView')
  const [cardCols, setCardCols] = useCardColumns('eaglewatch.approved-uir.cardCols.v1')
  const [isReverting, startRevert] = useTransition()
  // Separate transition for soft-delete so a bulk Delete doesn't toggle the
  // per-row "Return to Pending" busy/disabled state (isReverting).
  const [isDeleting, startDelete] = useTransition()
  // Bulk-delete dialog: ids are captured at click time (the count in the title is the array
  // sent to the action) and kept in their own state, with `open` driven separately so the
  // copy does not blank during the close animation.
  const [deleteIds, setDeleteIds] = useState<string[]>([])
  const [deleteOpen, setDeleteOpen] = useState(false)

  // AI correction rates (U2): ONE request for the page's whole window, never per row. The list is filtered by
  // APPROVAL date but the rates count by INCIDENT date, so the window is its own (approvedRatesWindow).
  // Not even computed while the hint is off (every viewer without the AI gate): the URL bounds are untrusted.
  const ratesWindow = useMemo(
    () => (aiRatesHint ? approvedRatesWindow({ from: filters.from, to: filters.to }, today) : { from: '', to: '' }),
    [aiRatesHint, filters.from, filters.to, today],
  )
  const rates = useUirGuardRates(ratesWindow.from, ratesWindow.to, aiRatesHint)
  // Denied and "no data" are the same empty reply: show the columns only when there is something to show.
  const byGuard = rates.status === 'ready' && rates.byGuard.size > 0 ? rates.byGuard : null
  const aiCellsFor = (guardId: string): [string, string] | null => {
    if (!byGuard) return null
    const g = byGuard.get(guardId)
    return g ? [rateCell(g.proposed, g.checked), rateCell(g.accepted, g.checked)] : ['—', '—']
  }

  // A covered-site row (view_only) is never selectable: every bulk action here is a write or an export of rows the viewer does not own.
  const selectable = rows.filter((r) => !r.view_only)
  const sel = useRowSelection(selectable.map((r) => r.id))
  const [reassign, setReassign] = useState<{ ids: string[] } | null>(null)

  // Escape-to-clear: dismiss selection when no overlay is open.
  // The ReassignDialog in this client is Radix-based (data-state="open" +
  // role="dialog"), so the DOM query catches it without needing to check
  // the reassign flag explicitly. The explicit guard is kept as
  // belt-and-suspenders for any future non-Radix overlay added here.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // Don't hijack Escape when any dialog/sheet/alert-dialog is open — let Radix close it.
      // Radix handles Escape in a document CAPTURE listener, closes the layer and
      // preventDefaults the Escape it consumed; React flushes that close (unmounting the
      // dialog) before this bubble listener runs, so the DOM query alone finds nothing.
      // Also honour an Escape that was already consumed.
      if (e.defaultPrevented || document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return
      // Belt-and-suspenders: also guard explicit state flags (covers non-Radix overlays if any are added).
      if (reassign !== null) return
      const active = document.activeElement
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')) return
      if (sel.count === 0) return
      sel.clear()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [reassign, sel])

  async function doReassign(ids: string[], r: ReassignResult) {
    if (!r.detachmentId) return
    const res = await reassignUirs(ids, { detachmentId: r.detachmentId })
    served(Boolean(res.error))
    if (res.error) { toast.error(res.error); return }
    toast.success(`Reassigned ${res.updated}${res.skipped ? ` · ${res.skipped} unchanged` : ''}`)
    setReassign(null)
    sel.clear()
    void safeRefresh()
  }

  function runBulkReturn(ids: string[]) {
    if (ids.length === 0) return
    startRevert(async () => {
      const res = await setUirStatusBulk(ids, 'pending')
      served(Boolean(res.error) && res.updated === 0) // a partial failure refreshes below
      if (res.error && res.updated === 0) { toast.error(res.error); return }
      sel.clear()
      if (res.error) {
        toast.error(`${res.updated} returned, but some changes failed: ${res.error}`)
        await safeRefresh({ startTransition: startRevert })
        return
      }
      toast.success(`${res.updated} returned to Pending${res.skipped ? `, ${res.skipped} skipped` : ''}.`, { duration: 5000 })
      await safeRefresh({ startTransition: startRevert })
    })
  }

  function handleBulkDelete(ids: string[]) {
    if (ids.length === 0) return
    setDeleteIds(ids)
    setDeleteOpen(true)
  }

  function runBulkDelete() {
    const ids = deleteIds
    startDelete(async () => {
      try {
        const res = await softDeleteUirs(ids)
        served(!res.ok)
        if (!res.ok) { toast.error(res.error); return }
        sel.clear()
        toast.success(`${res.count} moved to Trash.`, {
          duration: 6000,
          action: { label: 'View Trash', onClick: () => router.push('/dashboard/admin/reports-trash?tab=uir') },
          cancel: { label: 'View audit log', onClick: () => router.push('/dashboard/admin/audit-log?resource=guard_uir:') },
        })
        // The action revalidates on success (reports-trash), so its response already re-renders the route: no refresh.
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'uir-approved:bulk-delete')
        // The call rejected, so some or all rows may already be in Trash: refresh once so the list shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  const bulkActions: BulkBarAction[] = [
    ...(canEdit ? [{ key: 'return', label: 'Return to Pending', onClick: () => runBulkReturn(sel.ids) }] : []),
    ...(isAdmin && canEdit ? [{ key: 'reassign', label: 'Reassign…', onClick: () => setReassign({ ids: sel.ids }) }] : []),
    { key: 'export', label: 'Export selected', tone: 'default' as const, onClick: () => { window.location.href = `/api/export/uir?ids=${sel.ids.join(',')}` } },
    // Delete stays gated on isSuperAdmin alone — super_admin bypasses classifications.
    ...(isSuperAdmin ? [{ key: 'delete', label: 'Delete', tone: 'danger' as const, onClick: () => handleBulkDelete(sel.ids) }] : []),
  ]

  const setParams = useCallback(
    (updates: Record<string, string | null>) => {
      writeParams((next) => {
        for (const [k, v] of Object.entries(updates)) {
          if (v === null || v === '') next.delete(k)
          else next.set(k, v)
        }
        // any filter change resets to page 1 unless 'page' is being set explicitly
        if (!('page' in updates)) next.delete('page')
      })
    },
    [writeParams],
  )

  // Remember the chosen page-size across visits (polish #4); restore once on
  // mount when the URL carries no explicit size.
  const urlHasSize = searchParams.get('size') != null
  useRememberedPageSize('ewApprovedUirPageSize', urlHasSize, pageSize, (n) =>
    setParams({ size: String(n), page: '1' }),
  )

  // Guard search — debounced 300ms; loop-safe: skip when value matches current filter
  const [guardInput, setGuardInput] = useState(filters.guard)
  const guardDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (guardInput === filters.guard) return
    guardDebounceRef.current = setTimeout(() => setParams({ guard: guardInput || null }), 300)
    return () => { if (guardDebounceRef.current) clearTimeout(guardDebounceRef.current) }
  }, [guardInput, filters.guard, setParams])

  function clearFilters() {
    if (guardDebounceRef.current) clearTimeout(guardDebounceRef.current)
    setGuardInput('')
    writeParams((sp) => {
      for (const k of ['sa', 'store', 'guard', 'risk', 'from', 'to', 'size', 'page']) {
        sp.delete(k)
      }
    })
  }

  const hasFilters =
    filters.storeId || filters.saId || filters.guard || filters.risk || filters.from || filters.to

  // Server-side pagination
  const totalPages = Math.max(1, Math.ceil(totalApproved / pageSize))
  const safePage = Math.min(Math.max(1, page), totalPages)
  const start = (safePage - 1) * pageSize

  // Tally cards from server values
  const tallies = [
    { label: 'Total Approved', value: totalApproved, color: 'text-gray-900' },
    { label: 'Blue', value: riskCounts.blue ?? 0, color: 'text-blue-600' },
    { label: 'Orange', value: riskCounts.orange ?? 0, color: 'text-orange-600' },
    { label: 'Red', value: riskCounts.red ?? 0, color: 'text-red-600' },
  ]

  // Build export URL with active filters
  const exportParams = new URLSearchParams({ status: 'approved' })
  if (filters.storeId) exportParams.set('store', filters.storeId)
  if (filters.risk) exportParams.set('risk', filters.risk)
  if (filters.guard) exportParams.set('guard', filters.guard)
  if (filters.from) exportParams.set('from', filters.from)
  if (filters.to) exportParams.set('to', filters.to)
  const exportHref = `/api/export/uir?${exportParams.toString()}`

  function handleReturnToPending(id: string) {
    startRevert(async () => {
      const res = await returnToPendingUirAction(id, {}, new FormData())
      served(Boolean(res.error))
      if (res.error) toast.error(res.error)
      else {
        toast.success('Returned to Pending.')
        await safeRefresh({ startTransition: startRevert })
      }
    })
  }

  return (
    <>
      {/* Tally cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {tallies.map((t) => (
          <Card key={t.label}>
            <CardContent className="p-4">
              <p className="text-xs text-gray-500">{t.label}</p>
              <p className={`text-3xl font-bold mt-1 ${t.color}`}>{t.value}</p>
            </CardContent>
          </Card>
        ))}
      </div>

      {/* Risk Distribution Bar */}
      {totalApproved > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">
            Risk Code Distribution
          </p>
          <div className="flex h-5 rounded-full overflow-hidden gap-0.5 mb-3">
            {RISK_KEYS.map((cat) => {
              const pct = totalApproved > 0 ? ((riskCounts[cat] ?? 0) / totalApproved) * 100 : 0
              return pct > 0 ? (
                <div
                  key={cat}
                  className={`${RISK_BAR[cat]} transition-all`}
                  style={{ width: `${pct}%` }}
                  title={`${CODE_LABEL[cat]}: ${riskCounts[cat] ?? 0}`}
                />
              ) : null
            })}
          </div>
          <div className="flex flex-wrap gap-4">
            {RISK_KEYS.map((cat) => (
              <div key={cat} className="flex items-center gap-1.5">
                <span className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${RISK_DOT[cat]}`} />
                <span className="text-xs text-gray-600">{CODE_LABEL[cat]}</span>
                <span className="text-xs font-semibold text-gray-800">{riskCounts[cat] ?? 0}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Trend Chart — uses server-provided trend data (in-scope, last 6 months) */}
      <TrendChart trend={trend} today={today} />

      {/* Filter bar */}
      <div className="flex flex-wrap items-end gap-2">
        {/* SA filter */}
        {sas.length > 0 && (
          <SaFilterSelect
            value={filters.saId ?? ''}
            onChange={(value) => setParams({ sa: value || null })}
            options={sas.map((s) => ({ id: s.id, name: s.name }))}
            placeholder="All SAs"
            emptyText="No matching SA."
            ariaLabel="Filter by Security Assistant"
          />
        )}

        {/* Store filter */}
        {(isAdmin || stores.length > 1) && (
          <Select
            value={filters.storeId ?? '__all__'}
            onValueChange={(v) => setParams({ store: v === '__all__' ? null : v })}
          >
            <SelectTrigger className={`w-48 text-sm ${TAP_ALWAYS}`}>
              <SelectValue placeholder="All stores" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__all__">All stores</SelectItem>
              {stores.map((s) => (
                <SelectItem key={s.id} value={s.id}>
                  {s.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        {/* Guard search (debounced) */}
        <Input
          type="search"
          placeholder="Search guard…"
          enterKeyHint="search"
          value={guardInput}
          onChange={(e) => setGuardInput(e.target.value)}
          className={`text-base md:text-sm min-w-48 flex-1 ${TAP_ALWAYS}`}
        />

        {/* Risk filter */}
        <Select
          value={filters.risk ?? '__all__'}
          onValueChange={(v) => setParams({ risk: v === '__all__' ? null : v })}
        >
          <SelectTrigger className={`w-36 text-sm ${TAP_ALWAYS}`}>
            <SelectValue placeholder="All risks" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__all__">All risks</SelectItem>
            {RISK_OPTIONS.map((r) => (
              <SelectItem key={r} value={r} className="capitalize">
                {r.charAt(0).toUpperCase() + r.slice(1)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {/* Date from */}
        <div className="flex flex-col gap-1">
          <Label className="text-xs text-gray-500">From</Label>
          <input
            type="date"
            value={filters.from ?? ''}
            onChange={(e) => setParams({ from: e.target.value || null })}
            className={`text-base md:text-sm border border-gray-300 rounded-md px-2 py-1.5 h-9 ${TAP_ALWAYS}`}
          />
        </div>

        {/* Date to */}
        <div className="flex flex-col gap-1">
          <Label className="text-xs text-gray-500">To</Label>
          <input
            type="date"
            value={filters.to ?? ''}
            onChange={(e) => setParams({ to: e.target.value || null })}
            className={`text-base md:text-sm border border-gray-300 rounded-md px-2 py-1.5 h-9 ${TAP_ALWAYS}`}
          />
        </div>

        {/* Clear filters */}
        {hasFilters && (
          <Button variant="ghost" size="sm" onClick={clearFilters} className={`self-end ${TAP_MD}`}>
            Clear filters
          </Button>
        )}

        {/* View toggle + Export button (right-aligned group) */}
        <div className="ml-auto flex items-center gap-2 self-end">
          {view === 'cards' && <CardColumnsControl value={cardCols} onChange={setCardCols} />}
          <ViewToggle view={view} onChange={changeView} />
          <Button variant="outline" size="sm" asChild className={TAP_MD}>
            {/* Repeat the marker directly on the <a> — the guard reads source text
                and Button's asChild className merge happens only at render. */}
            <a href={exportHref} className={TAP_MD}>Export to Excel</a>
          </Button>
        </div>
      </div>

      {/* Approved UIRs — card grid (phone-friendly) or table */}
      {view === 'cards' ? (
        rows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-gray-200 bg-white px-4 py-10 text-center text-sm text-gray-400">
            No approved UIRs match.
          </div>
        ) : (
          <div className={`grid grid-cols-1 ${CARD_GRID_CLASS[cardCols]} gap-3`}>
            {rows.map((r, i) => (
              <ApprovedUirCard
                key={r.id}
                r={r}
                mcdoChip={mcdoChips[r.id] ?? null}
                index={start + i + 1}
                saName={
                  detachmentToSaName[r.detachment_id ?? ''] ??
                  storeToSaName[r.store_id ?? ''] ??
                  '—'
                }
                onReturnToPending={handleReturnToPending}
                isReverting={isReverting}
                canEdit={canEdit && !r.view_only}
                selected={sel.selected.has(r.id)}
                onToggle={(shift) => sel.toggle(r.id, { shift })}
                aiCells={aiCellsFor(r.guard_id)}
                showCoaching={showCoaching}
              />
            ))}
          </div>
        )
      ) : (
      <div className="bg-white border border-gray-200 rounded-xl overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow className="bg-gray-50 text-xs text-gray-600">
              <TableHead className="w-[36px]">
                <label className={`inline-flex ${TAP_SLOP_MD}`}>
                  {/* tap-ok: the wrapping <label> carries TAP_SLOP_MD — the header box must stay 16px to stay aligned with the row checkboxes below */}
                  <input
                    type="checkbox"
                    aria-label="Select all approved on this page"
                    aria-checked={sel.allOnPageSelected ? 'true' : sel.someOnPageSelected ? 'mixed' : 'false'}
                    checked={sel.allOnPageSelected}
                    ref={(el) => { if (el) el.indeterminate = !sel.allOnPageSelected && sel.someOnPageSelected }}
                    onChange={(e) => sel.togglePage(selectable.map((r) => r.id), e.target.checked)}
                    className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
                  />
                </label>
              </TableHead>
              <TableHead className="font-medium">#</TableHead>
              <TableHead className="font-medium whitespace-nowrap">Date Approved</TableHead>
              <TableHead className="font-medium">Guard</TableHead>
              <TableHead className="font-medium">Detachment</TableHead>
              <TableHead className="font-medium">Security Assistant</TableHead>
              <TableHead className="font-medium whitespace-nowrap">Submitted</TableHead>
              <TableHead className="font-medium whitespace-nowrap">Incident</TableHead>
              <TableHead className="font-medium">Risk</TableHead>
              {byGuard && <TableHead className="font-medium whitespace-nowrap text-right">AI proposed</TableHead>}
              {byGuard && <TableHead className="font-medium whitespace-nowrap text-right">AI accepted</TableHead>}
              <TableHead className="font-medium">View</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.length === 0 ? (
              <TableRow>
                <TableCell colSpan={byGuard ? 12 : 10} className="px-4 py-10 text-center text-sm text-gray-400">
                  No approved UIRs match.
                </TableCell>
              </TableRow>
            ) : (
              rows.map((r, i) => (
                <TableRow key={r.id} className="hover:bg-gray-50 align-top">
                  <TableCell className="align-top">
                    {!r.view_only && (
                    <label className={`inline-flex ${TAP_SLOP_MD}`}>
                      {/* tap-ok: the wrapping <label> carries TAP_SLOP_MD — a transparent 44px ::before over this box, without growing the dense w-[36px] column */}
                      <input
                        type="checkbox"
                        aria-label={`Select UIR ${r.uir_ref ?? r.id}`}
                        checked={sel.selected.has(r.id)}
                        onClick={(e) => sel.toggle(r.id, { shift: (e as React.MouseEvent).shiftKey })}
                        onChange={() => {}}
                        className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
                      />
                    </label>
                    )}
                  </TableCell>
                  <TableCell className="text-gray-400 text-xs">{start + i + 1}</TableCell>
                  <TableCell className="text-gray-600 text-xs whitespace-nowrap">
                    {r.approved_at
                      ? formatPhtDateTime(new Date(r.approved_at), 'medium')
                      : '—'}
                  </TableCell>
                  <TableCell>
                    <p className="font-medium text-gray-900 text-sm">{r.guard_name ?? '—'}{r.view_only && <CoveringViewOnlyBadge />}</p>
                    {r.guard_code && <p className="text-xs text-gray-400">{r.guard_code}</p>}
                    <div><FiledLateChip incidentAt={r.incident_date} filedAt={r.filed_at} createdAt={r.created_at} className="mt-0.5" /></div>
                    {showCoaching && <GuardCoachingLink r={r} className="text-xs md:inline" />}
                  </TableCell>
                  <TableCell className="text-gray-700 text-xs">
                    {r.detachment_name ?? r.store_name ?? '—'}
                  </TableCell>
                  <TableCell className="text-gray-700 text-xs">
                    {detachmentToSaName[r.detachment_id ?? ''] ?? storeToSaName[r.store_id ?? ''] ?? '—'}
                  </TableCell>
                  <TableCell className="text-gray-600 text-xs whitespace-nowrap">
                    <PhtDateTime value={new Date(r.created_at)} preset="medium" />
                  </TableCell>
                  <TableCell className="text-gray-600 text-xs whitespace-nowrap">
                    <PhtDateTime value={new Date(r.incident_date)} preset="medium" />
                  </TableCell>
                  <TableCell>
                    {r.risk_category ? (
                      <span className="inline-flex items-center gap-1.5 text-xs capitalize">
                        <span
                          className={`inline-block w-2 h-2 rounded-full ${RISK_DOT[r.risk_category] ?? 'bg-gray-400'}`}
                        />
                        {r.risk_category}
                      </span>
                    ) : (
                      <span className="text-gray-400 text-xs">—</span>
                    )}
                  </TableCell>
                  {byGuard && (() => {
                    const [proposed, accepted] = aiCellsFor(r.guard_id) ?? ['—', '—']
                    return (
                      <>
                        <TableCell className="text-right tabular-nums text-xs text-gray-700">{proposed}</TableCell>
                        <TableCell className="text-right tabular-nums text-xs text-gray-700">{accepted}</TableCell>
                      </>
                    )
                  })()}
                  <TableCell>
                    <div className="flex items-center gap-2 flex-wrap">
                      {/* The card view is NOT a reason to leave these two small: this
                          page's `useTableView` seeds 'table' for SSR parity and only
                          falls back to cards on a phone when no preference is SAVED — a
                          viewer who once chose Table keeps the table on a phone from then
                          on (the #1009 shape). The same table half already carries
                          phone-facing `TAP_SLOP_MD` on its row checkboxes, so it is
                          treated as phone-reachable two columns to the left. `TAP_MD`
                          floors both controls below `md` and reverts above it: 15.98 →
                          44px at 390, row 31.98 → 60, byte-identical at 1024
                          (`e2e/tap-targets/density-exemption-probe.mjs`).
                          The anchor is an in-flow FLEX CHILD of the row above, so `block`
                          is the identity word that satisfies the guard's box check —
                          `inline-flex` there blockifies to `flex`, which IS a change
                          (#1103). The `<button>` needs nothing but the constant (#1039). */}
                      <Link
                        href={`/dashboard/reports/securityassistant/uir/${r.id}`}
                        className={`text-xs text-blue-600 hover:text-blue-700 font-medium block ${TAP_MD}`}
                      >
                        View →
                      </Link>
                      {!r.view_only && (
                        <ApprovedCopyMenu
                          row={r}
                          saName={detachmentToSaName[r.detachment_id ?? ''] ?? storeToSaName[r.store_id ?? ''] ?? null}
                        />
                      )}
                      {mcdoChips[r.id] && <McdoSendChip data={mcdoChips[r.id]} />}
                      {canEdit && !r.view_only && (
                        <button
                          type="button"
                          onClick={() => handleReturnToPending(r.id)}
                          disabled={isReverting}
                          className={`text-xs text-amber-600 hover:text-amber-700 font-medium disabled:opacity-50 ${TAP_MD}`}
                        >
                          ↶ Return to Pending
                        </button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>
      )}

      {/* OUTSIDE the table/cards switch so both views carry it. The window printed is the one actually requested. */}
      {byGuard && (
        <p data-testid="ai-rates-note" className="text-xs text-gray-500">
          AI rates shown for <PhtDate ymd={ratesWindow.from} /> – <PhtDate ymd={ratesWindow.to} /> by incident date; the list above is filtered by approval date and the other filters are ignored. Under 5 checked UIRs shows counts instead of percentages.
        </p>
      )}
      {rates.status === 'too_long' && <p className="text-xs text-gray-500">Range too long for AI rates (the limit is 400 days).</p>}
      {rates.status === 'error' && <p className="text-xs text-gray-500">AI rates couldn&apos;t be loaded.</p>}

      {/* Pagination — server-driven */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-1 text-xs text-gray-500">
        <p>
          {totalApproved === 0 ? '0' : `${start + 1}–${Math.min(start + pageSize, totalApproved)}`}{' '}
          of {totalApproved}
        </p>
        <div className="flex items-center gap-2">
          <label>Rows per page</label>
          <select
            value={pageSize}
            onChange={(e) => setParams({ size: e.target.value, page: '1' })}
            className={`border border-gray-200 rounded-lg px-2 py-1 text-base md:text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_SELECT_ALWAYS}`}
          >
            {[25, 50, 100, 250].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          <button
            onClick={() => setParams({ page: String(Math.max(1, safePage - 1)) })}
            disabled={safePage <= 1}
            className={`inline-flex items-center justify-center px-3 py-1 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors ${TAP_MD}`}
          >
            ← Prev
          </button>
          <span className="tabular-nums">
            Page {safePage} of {totalPages}
          </span>
          <button
            onClick={() => setParams({ page: String(Math.min(totalPages, safePage + 1)) })}
            disabled={safePage >= totalPages}
            className={`inline-flex items-center justify-center px-3 py-1 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors ${TAP_MD}`}
          >
            Next →
          </button>
        </div>
      </div>
      {sel.count > 0 && (
        <BulkBar count={sel.count} onClear={sel.clear} actions={bulkActions} />
      )}
      <ReassignDialog
        open={!!reassign}
        count={reassign?.ids.length ?? 0}
        onConfirm={(r) => doReassign(reassign!.ids, r)}
        onClose={() => setReassign(null)}
      />
      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete ${deleteIds.length} UIR${deleteIds.length > 1 ? 's' : ''}?`}
        description="They move to Trash — a super-admin can restore them."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runBulkDelete}
      />
    </>
  )
}

// ── Card view (mobile-first; also used on desktop when toggled) ──────────────
// Mirrors the table columns as a stacked card so a phone never needs to scroll
// the wide table sideways. The shared pagination drives both views.

function CardField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-1 min-w-0">
      <span className="text-gray-400 shrink-0">{label}</span>
      <span className="text-gray-700 truncate">{value}</span>
    </div>
  )
}

/** The guard's AI coaching card on their history page; same link as the Compliance roll-up's "Coaching →". */
function GuardCoachingLink({ r, className }: { r: ApprovedUirRow; className: string }) {
  return (
    <Link
      href={`/dashboard/reports/securityassistant/uir/guards/${r.guard_id}/history#ai-coaching`}
      className={cn('text-blue-600 hover:text-blue-700 font-medium inline-flex items-center', TAP_MD, className)}
    >
      Coaching →{' '}<span className="sr-only">for {r.guard_name ?? r.guard_code ?? 'Guard'}</span>
    </Link>
  )
}

function ApprovedUirCard({
  r,
  index,
  saName,
  onReturnToPending,
  isReverting,
  canEdit,
  selected,
  onToggle,
  aiCells,
  showCoaching = false,
  mcdoChip = null,
}: {
  r: ApprovedUirRow
  index: number
  saName: string
  onReturnToPending: (id: string) => void
  isReverting: boolean
  /** Classification axis, computed server-side and threaded down. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  selected: boolean
  onToggle: (shift: boolean) => void
  /** [proposed, accepted] cells for this guard; null when the AI columns are not showing. */
  aiCells?: [string, string] | null
  /** Show the guard's "Coaching →" link. Defaults false so an unthreaded caller fails closed. */
  showCoaching?: boolean
  mcdoChip?: McdoChipData | null
}) {
  return (
    <div className="group relative flex flex-col rounded-lg border border-gray-200 bg-white p-3 shadow-sm transition-colors hover:border-blue-300 hover:bg-blue-50/30">
      {/* tap-ok: absolute inset-0 stretched overlay — the whole card IS the rendered box; min-h is inert here. Covers the whole card; the Return button sits above it (z-[2]) */}
      <Link
        href={`/dashboard/reports/securityassistant/uir/${r.id}`}
        aria-label={`View UIR${r.guard_name ? ` for ${r.guard_name}` : ''}`}
        className="absolute inset-0 z-[1] rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
      />
      {/* The label owns the position AND the z-[2], so its 44px ::before paints
          above the card's stretched z-[1] Link instead of under it — otherwise
          the slop exists in the layout and catches nothing. The box itself stays
          16px, which is what pl-7 on the header row below is sized against.
          `left-3 top-3`, not `left-2 top-2`: the slop is CENTRED on the box, so
          at 8px in from a corner a third of the 44px square fell outside the
          card and `elementFromPoint` came back with the NEIGHBOURING card's
          stretched link — the slop was quietly stealing taps for the wrong row.
          At 12px (the card's own `p-3`) the square lands inside, and 12+16 is
          exactly the `pl-7` the header row already reserves. */}
      {!r.view_only && (
      <label className={cn(TAP_SLOP_MD, 'absolute left-3 top-3 z-[2] inline-flex')}>
        {/* tap-ok: the wrapping <label> carries TAP_SLOP_MD */}
        <input
          type="checkbox"
          aria-label={`Select UIR ${r.uir_ref ?? r.id}`}
          checked={selected}
          onClick={(e) => onToggle((e as React.MouseEvent).shiftKey)}
          onChange={() => {}}
          className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500"
        />
      </label>
      )}
      <div className={cn('flex items-center justify-between gap-2', !r.view_only && 'pl-7')}>
        <span className="text-sm font-semibold text-gray-900 leading-tight truncate">
          {r.guard_name ?? '—'}
          {r.guard_code && (
            <span className="ml-1 text-[11px] font-normal text-gray-400">{r.guard_code}</span>
          )}
          {r.view_only && <CoveringViewOnlyBadge />}
        </span>
        {r.risk_category ? (
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-gray-600 capitalize whitespace-nowrap">
            <span
              className={`w-2 h-2 rounded-full flex-shrink-0 ${RISK_DOT[r.risk_category] ?? 'bg-gray-400'}`}
            />
            {r.risk_category}
          </span>
        ) : (
          <span className="text-[11px] text-gray-400">—</span>
        )}
      </div>
      <div className="mt-1.5 space-y-0.5 text-[11px]">
        <CardField label="Detachment" value={r.detachment_name ?? r.store_name ?? '—'} />
        <CardField label="SA" value={saName} />
        <CardField label="Approved" value={r.approved_at ? formatPhtDateTime(r.approved_at, 'medium') : '—'} />
        <CardField label="Submitted" value={formatPhtDateTime(r.created_at, 'medium')} />
        <div><FiledLateChip incidentAt={r.incident_date} filedAt={r.filed_at} createdAt={r.created_at} /></div>
        <CardField label="Incident" value={formatPhtDateTime(r.incident_date, 'medium')} />
        {aiCells && (
          <p className="text-gray-500 tabular-nums" title="AI proposed · AI accepted">AI: {aiCells[0]} · {aiCells[1]}</p>
        )}
      </div>
      <div className="mt-2 flex items-center justify-between border-t border-gray-100 pt-1.5">
        <span className="text-[10px] text-gray-400 tabular-nums">#{index}</span>
        <div className="flex items-center gap-2">
          {/* relative z-[2]: sits above the card's absolute inset-0 stretched overlay Link */}
          {showCoaching && <GuardCoachingLink r={r} className="relative z-[2] text-[11px]" />}
          {mcdoChip && <McdoSendChip data={mcdoChip} />}
          {!r.view_only && <ApprovedCopyMenu row={r} saName={saName || null} />}
          {canEdit && (
            // Must keep relative z-[2] — sits above the card's absolute inset-0
            // stretched overlay Link (verified after growth: click still lands here).
            <button
              type="button"
              onClick={() => onReturnToPending(r.id)}
              disabled={isReverting}
              className={`relative z-[2] inline-flex items-center text-[11px] font-medium text-amber-600 hover:text-amber-700 disabled:opacity-50 ${TAP_MD}`}
            >
              ↶ Return to Pending
            </button>
          )}
          <span className="text-[11px] font-medium text-gray-400 group-hover:text-blue-600 transition-colors">
            View →
          </span>
        </div>
      </div>
    </div>
  )
}
