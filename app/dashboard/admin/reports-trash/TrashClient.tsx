'use client'

import { useEffect, useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { Trash2, RotateCcw } from 'lucide-react'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from '@/components/ui/dialog'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table/ResponsiveTable'
import { cn } from '@/lib/utils'
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { TRASH_TABS, type TrashTabKey } from '@/lib/reports/trash/config'
import { PAGE_SIZE, totalPages as calcTotalPages } from '@/lib/reports/trash/search'
import TrashFilters from './TrashFilters'
import {
  restoreUirs, purgeUirs, restoreIncidents, purgeIncidents,
  restoreSoundoffs, purgeSoundoffs,
  restoreGuardSoundoffs, purgeGuardSoundoffs,
  restoreInspections, purgeInspections,
  restoreInspectionsPsSp, purgeInspectionsPsSp,
  restoreInspectionsDet, purgeInspectionsDet,
  restoreInspectionsPsDet, purgeInspectionsPsDet,
} from './actions'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText, failedText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'

// Raw rows are heterogeneous per tab; the loader returns plain records.
type Row = Record<string, unknown>
type ActionFn = (ids: string[]) => Promise<{ ok: boolean; count?: number; error?: string; notProcessed?: number }>

// Restore/purge action pair per tab key.
const ACTIONS: Record<TrashTabKey, { restore: ActionFn; purge: ActionFn }> = {
  uir: { restore: restoreUirs, purge: purgeUirs },
  ci: { restore: restoreIncidents, purge: purgeIncidents },
  soundoff: { restore: restoreSoundoffs, purge: purgeSoundoffs },
  guard_soundoff: { restore: restoreGuardSoundoffs, purge: purgeGuardSoundoffs },
  inspection: { restore: restoreInspections, purge: purgeInspections },
  inspection_ps_sp: { restore: restoreInspectionsPsSp, purge: purgeInspectionsPsSp },
  inspection_det: { restore: restoreInspectionsDet, purge: purgeInspectionsDet },
  inspection_ps_det: { restore: restoreInspectionsPsDet, purge: purgeInspectionsPsDet },
}

// Date helpers — timeZone: 'Asia/Manila' required (invariant #5 / lint:tz).
function dt(v: unknown): string {
  return v ? new Date(String(v)).toLocaleString('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'medium' }) : '—'
}
function dtt(v: unknown): string {
  return v ? formatPhtDateTime(new Date(String(v)), 'medium') : '—'
}
function str(v: unknown): string {
  return v === null || v === undefined || v === '' ? '—' : String(v)
}
function nested(v: unknown, key: string): string {
  const o = v as Record<string, unknown> | null
  return o && o[key] ? String(o[key]) : '—'
}

export default function TrashClient({
  kind, counts, rows, total, page, q, from, to, deleterNames,
}: {
  kind: TrashTabKey
  counts: Record<TrashTabKey, number>
  rows: Row[]
  total: number
  page: number
  q: string
  from: string
  to: string
  deleterNames: Record<string, string>
}) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const pathname = usePathname()
  const [navPending, startNav] = useTransition()
  const [busy, startBusy] = useTransition()
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [pendingPurge, setPendingPurge] = useState<string[] | null>(null)
  const [purgeText, setPurgeText] = useState('')
  // Ids of a REJECTED restore/purge: the server may have committed it with only the response lost, so until fresh rows arrive nobody knows whether they
  // are still in Trash. They cannot be selected or purged meanwhile (a stale id would hard-delete a report that is live again).
  const [unconfirmed, setUnconfirmed] = useState<Set<string>>(new Set())
  // Passed to the recovery refresh: runs inside its transition, so it lands together with the fresh rows (also on a later Retry / online refresh).
  const confirmFresh = () => setUnconfirmed((prev) => (prev.size === 0 ? prev : new Set()))

  // Selection is per-page: reset whenever the identity of the current page changes.
  const pageSig = `${kind}:${page}:${q}:${from}:${to}`
  useEffect(() => {
    setSel(new Set())
    setPendingPurge(null)
    setPurgeText('')
  }, [pageSig])

  // A rejected restore/purge may have committed with only the response lost; its recovery refresh then removes those rows. Drop the ids no longer on the
  // page from the selection and the open purge dialog (closing it when none remain), so a retry cannot purge rows that are already gone.
  useEffect(() => {
    setUnconfirmed((prev) => (prev.size === 0 ? prev : new Set())) // fresh rows: whatever is still on the page is confirmed in Trash
    const present = new Set(rows.map((r) => r.id as string))
    setSel((prev) => {
      const next = new Set(Array.from(prev).filter((id) => present.has(id)))
      return next.size === prev.size ? prev : next
    })
    setPendingPurge((prev) => {
      if (!prev) return prev
      const next = prev.filter((id) => present.has(id))
      return next.length === prev.length ? prev : next.length > 0 ? next : null
    })
  }, [rows])

  const actions = ACTIONS[kind]
  const totalPages = calcTotalPages(total)
  const offset = (page - 1) * PAGE_SIZE
  const hasFilters = !!(q || from || to)

  function by(r: Row): string {
    const id = r.deleted_by as string | null
    return id ? deleterNames[id] ?? '—' : '—'
  }

  function toggle(id: string) {
    if (unconfirmed.has(id)) return
    setSel((prev) => {
      const n = new Set(prev)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  }
  const selectable = rows.filter((r) => !unconfirmed.has(r.id as string))
  const allChecked = selectable.length > 0 && selectable.every((r) => sel.has(r.id as string))
  function toggleAll() {
    setSel(allChecked ? new Set() : new Set(selectable.map((r) => r.id as string)))
  }

  function doRestore(ids: string[]) {
    if (ids.length === 0) return
    startBusy(async () => {
      let res: Awaited<ReturnType<ActionFn>>
      try {
        res = await actions.restore(ids)
      } catch (e) {
        // A dropped connection / stale action id rejects: fixed text, a breadcrumb, and one recovery refresh (the server may have committed it).
        addBreadcrumbLazy('action.rejected', 'reports-trash:restore')
        toast.error(actionFailureText(e, failedText('Restore')))
        // If the recovery refresh below cannot reach the server the rows stay as they were: drop the selection and hold these ids until fresh rows land.
        setUnconfirmed((prev) => new Set([...prev, ...ids])); setSel(new Set())
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition: startBusy, onRefreshed: confirmFresh })
        return
      }
      // The server answered. An ok result revalidated this route (the action revalidates TRASH): that re-render IS the repaint and covers an owed
      // refresh, so none is run on top of it (h21). A returned error revalidated nothing: run the owed recovery refresh, if any.
      const owed = noteServerReached()
      if (!res.ok) { toast.error(res.error); if (owed) await safeRefresh({ startTransition: startBusy }); return }
      toast.success(`${res.count} restored.${res.notProcessed ? ` ${res.notProcessed} not processed (time limit): select them and restore again.` : ''}`)
      setSel(new Set())
    })
  }
  const purgeBlocked = !!pendingPurge?.some((id) => unconfirmed.has(id))
  function doPurge() {
    if (!pendingPurge || purgeText !== 'DELETE' || purgeBlocked) return
    const ids = pendingPurge
    startBusy(async () => {
      let res: Awaited<ReturnType<ActionFn>>
      try {
        res = await actions.purge(ids)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'reports-trash:purge') // see doRestore; the dialog stays open so the purge can be retried
        toast.error(actionFailureText(e, failedText('Purge')))
        setUnconfirmed((prev) => new Set([...prev, ...ids])) // the retry stays disabled until fresh rows say which of these remain
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition: startBusy, onRefreshed: confirmFresh })
        return
      }
      const owed = noteServerReached() // see doRestore: an ok result's revalidation is the repaint; a returned error runs the owed refresh
      if (!res.ok) { toast.error(res.error); if (owed) await safeRefresh({ startTransition: startBusy }); return }
      toast.success(`${res.count} permanently deleted.`)
      setSel(new Set()); setPendingPurge(null); setPurgeText('')
    })
  }

  // ---- Columns for the active tab (built here so no fn crosses RSC) ----
  const columns = useMemo<RTColumn<Row>[]>(() => {
    const selectCol: RTColumn<Row> = {
      id: '_select',
      // Real 44x44 <label> boxes, not hit slops: this column is the card's
      // avatar slot, where a slop centred on the 16px glyph overhangs the card
      // above it (#1004). TAP_ICON_MD reverts from `md` up.
      label: (
        <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
          {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
          <Checkbox checked={allChecked} onCheckedChange={toggleAll} aria-label="Select all on this page" />
        </label>
      ),
      render: (r) => (
        <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
          {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
          <Checkbox
            checked={sel.has(r.id as string)}
            disabled={unconfirmed.has(r.id as string)}
            onCheckedChange={() => toggle(r.id as string)}
            aria-label="Select row"
          />
        </label>
      ),
      card: 'avatar',
    }
    const restoreCol: RTColumn<Row> = {
      id: '_restore',
      label: '',
      align: 'right',
      render: (r) => (
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => doRestore([r.id as string])}
          className={cn('text-blue-700', TAP_MD)}
        >
          <RotateCcw className="mr-1 h-3.5 w-3.5" /> Restore
        </Button>
      ),
      card: 'actions',
    }
    const deletedCol: RTColumn<Row> = {
      id: 'deleted', label: 'Deleted', render: (r) => dtt(r.deleted_at), card: 'footer',
    }
    const byCol: RTColumn<Row> = { id: 'by', label: 'By', render: (r) => by(r), card: 'field' }

    let mid: RTColumn<Row>[]
    switch (kind) {
      case 'uir':
        mid = [
          { id: 'ref', label: 'Ref', render: (r) => str(r.uir_ref), card: 'primary' },
          { id: 'type', label: 'Type', render: (r) => str(r.incident_type) },
          { id: 'risk', label: 'Risk', render: (r) => str(r.risk_category) },
          { id: 'incident', label: 'Incident date', render: (r) => dt(r.incident_date) },
          deletedCol, byCol,
        ]
        break
      case 'ci':
        mid = [
          { id: 'ref', label: 'Ref', render: (r) => str(r.incident_ref), card: 'primary' },
          { id: 'type', label: 'Type', render: (r) => str(r.incident_type) },
          { id: 'risk', label: 'Risk', render: (r) => str(r.risk_category) },
          { id: 'incident', label: 'Incident date', render: (r) => dt(r.incident_date) },
          deletedCol, byCol,
        ]
        break
      case 'soundoff':
        mid = [
          { id: 'sa', label: 'SA', render: (r) => nested(r.sa, 'full_name'), card: 'primary' },
          { id: 'type', label: 'Type', render: (r) => str(r.type) },
          { id: 'shift', label: 'Shift', render: (r) => str(r.shift) },
          { id: 'status', label: 'Status', render: (r) => str(r.status) },
          { id: 'submitted', label: 'Submitted', render: (r) => dt(r.submitted_at) },
          deletedCol, byCol,
        ]
        break
      case 'guard_soundoff':
        mid = [
          { id: 'guard', label: 'Guard', render: (r) => nested(r.guard, 'full_name'), card: 'primary' },
          { id: 'type', label: 'Type', render: (r) => str(r.type) },
          { id: 'shift', label: 'Shift', render: (r) => str(r.shift) },
          { id: 'submitted', label: 'Submitted', render: (r) => dtt(r.submitted_at) },
          deletedCol, byCol,
        ]
        break
      case 'inspection':
      case 'inspection_ps_sp':
        mid = [
          { id: 'ref', label: 'Ref', render: (r) => str(r.inspection_ref), card: 'primary' },
          { id: 'store', label: 'Store', render: (r) => nested(r.detachments, 'name') },
          { id: 'guard', label: 'Guard', render: (r) => str(r.guard_name) },
          { id: 'score', label: 'Score', render: (r) => str(r.overall_score) },
          { id: 'submitted', label: 'Submitted', render: (r) => dt(r.submitted_at) },
          deletedCol, byCol,
        ]
        break
      case 'inspection_det':
      case 'inspection_ps_det':
        mid = [
          { id: 'det', label: 'Detachment', render: (r) => nested(r.detachments, 'name'), card: 'primary' },
          { id: 'sa', label: 'SA', render: (r) => nested(r.sa, 'full_name') },
          { id: 'viol', label: 'Violations', render: (r) => str(r.total_violations) },
          { id: 'status', label: 'Status', render: (r) => str(r.review_status) },
          { id: 'submitted', label: 'Submitted', render: (r) => dt(r.submitted_at) },
          deletedCol, byCol,
        ]
        break
    }
    return [selectCol, ...mid, restoreCol]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, rows, sel, unconfirmed, allChecked, busy, deleterNames])

  const selectedIds = Array.from(sel)
  const emptyState = hasFilters ? (
    <div className="py-10 text-center">
      <p className="text-sm font-medium text-zinc-600">No matches for these filters.</p>
      <p className="mt-1 text-xs text-zinc-400">Try a different search term or date range.</p>
    </div>
  ) : (
    <div className="py-10 text-center">
      <Trash2 className="mx-auto h-8 w-8 text-zinc-300" />
      <p className="mt-2 text-sm font-medium text-zinc-600">This trash is empty.</p>
      <p className="mt-1 text-xs text-zinc-400">Soft-deleted reports of this type will appear here.</p>
    </div>
  )

  function tabHref(k: TrashTabKey) { return `${pathname}?tab=${k}` }
  function pageHref(p: number): string {
    const sp = new URLSearchParams()
    sp.set('tab', kind)
    if (q) sp.set('q', q)
    if (from) sp.set('from', from)
    if (to) sp.set('to', to)
    if (p > 1) sp.set('page', String(p))
    return `${pathname}?${sp.toString()}`
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-bold text-zinc-900">Trash</h1>
        <p className="mt-0.5 text-sm text-zinc-500">
          Soft-deleted reports. Restore them, or permanently purge (irreversible — removes attached media too).
        </p>
      </div>

      {/* URL-driven tabs with count badges */}
      <Tabs
        value={kind}
        onValueChange={(v) => startNav(() => router.push(tabHref(v as TrashTabKey)))}
      >
        {/* Single-row scrollable strip: shadcn TabsList locks to h-9, so
            wrapping 8 triggers overflowed the box and collided with the filter
            card on narrow screens. Scroll horizontally instead. */}
        <TabsList className="flex w-full max-w-full justify-start gap-1 overflow-x-auto">
          {TRASH_TABS.map((t) => (
            <TabsTrigger key={t.key} value={t.key} className="flex-none gap-1.5 whitespace-nowrap">
              {t.label}
              <Badge variant={kind === t.key ? 'default' : 'secondary'} className="ml-0.5 tabular-nums">
                {counts[t.key]}
              </Badge>
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      <TrashFilters tab={kind} />

      {/* Sticky bulk-action bar (per-page selection) */}
      {selectedIds.length > 0 && (
        <div className="sticky top-2 z-20 flex flex-wrap items-center gap-3 rounded-xl border border-zinc-300 bg-white/95 px-4 py-2.5 shadow backdrop-blur">
          <span className="text-sm font-semibold">{selectedIds.length} selected on this page</span>
          <Button variant="link" size="sm" className={cn('h-auto p-0 text-xs text-zinc-500', TAP_MD)} onClick={() => setSel(new Set())}>
            Clear
          </Button>
          <div className="ml-auto flex gap-2">
            <Button size="sm" className={TAP_MD} disabled={busy} onClick={() => doRestore(selectedIds)}>
              <RotateCcw className="mr-1 h-3.5 w-3.5" /> Restore
            </Button>
            <Button size="sm" variant="destructive" className={TAP_MD} disabled={busy} onClick={() => { setPendingPurge(selectedIds); setPurgeText('') }}>
              <Trash2 className="mr-1 h-3.5 w-3.5" /> Purge…
            </Button>
          </div>
        </div>
      )}

      <div className={cn(navPending && 'pointer-events-none opacity-60 transition-opacity')}>
        <ResponsiveTable<Row>
          columns={columns}
          rows={rows}
          rowKey={(r) => r.id as string}
          tableMinWidth="720px"
          emptyState={emptyState}
        />
      </div>

      {/* Pagination footer */}
      <div className="flex items-center justify-between text-xs text-zinc-500">
        <span>
          {total === 0 ? '0 rows' : `${offset + 1}–${Math.min(offset + PAGE_SIZE, total)} of ${total.toLocaleString()}`}
        </span>
        <div className="flex items-center gap-2">
          <Link
            href={pageHref(Math.max(1, page - 1))}
            aria-disabled={page <= 1}
            className={cn('inline-flex items-center md:inline rounded-md border border-zinc-300 px-2 py-1 hover:bg-zinc-50', TAP_MD, page <= 1 && 'pointer-events-none opacity-40')}
          >
            ‹ Prev
          </Link>
          <span className="tabular-nums">Page {page} of {totalPages}</span>
          <Link
            href={pageHref(Math.min(totalPages, page + 1))}
            aria-disabled={page >= totalPages}
            className={cn('inline-flex items-center md:inline rounded-md border border-zinc-300 px-2 py-1 hover:bg-zinc-50', TAP_MD, page >= totalPages && 'pointer-events-none opacity-40')}
          >
            Next ›
          </Link>
        </div>
      </div>

      {/* Typed-DELETE purge confirmation */}
      <Dialog open={!!pendingPurge} onOpenChange={(o) => { if (!o && !busy) { setPendingPurge(null); setPurgeText('') } }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-red-700">
              Permanently delete {pendingPurge?.length ?? 0} item{(pendingPurge?.length ?? 0) > 1 ? 's' : ''}?
            </DialogTitle>
            <DialogDescription>
              This cannot be undone. Attached photos and videos are removed too, now or by the nightly clean-up, unless another report still uses them. Type{' '}
              <span className="font-mono font-semibold">DELETE</span> to confirm.
            </DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            className={TAP_MD}
            value={purgeText}
            onChange={(e) => setPurgeText(e.target.value)}
            placeholder="DELETE"
            onKeyDown={(e) => { if (e.key === 'Enter' && purgeText === 'DELETE') doPurge() }}
          />
          {purgeBlocked && (
            <p className="text-sm text-muted-foreground">The last attempt did not get an answer. Waiting for the page to refresh before you can try again.</p>
          )}
          <DialogFooter>
            <Button variant="outline" className={TAP_MD} onClick={() => { if (!busy) { setPendingPurge(null); setPurgeText('') } }} disabled={busy}>
              Cancel
            </Button>
            <Button variant="destructive" className={TAP_MD} onClick={doPurge} disabled={busy || purgeText !== 'DELETE' || purgeBlocked}>
              {busy ? 'Purging…' : 'Permanently delete'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
