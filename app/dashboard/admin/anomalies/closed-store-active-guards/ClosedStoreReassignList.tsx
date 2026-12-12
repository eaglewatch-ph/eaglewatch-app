// app/dashboard/admin/anomalies/closed-store-active-guards/ClosedStoreReassignList.tsx
'use client'

import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import type { AnomalyItem } from '@/lib/dashboard/anomalies/types'
import type { BulkResult } from '@/components/admin/queue-page/bulk-selection'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { Button } from '@/components/ui/button'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useBulkUndoRunner } from '@/components/admin/movements/useBulkUndoRunner'
import ReassignClosedStoreDialog from './ReassignClosedStoreDialog'
import { undoBulkReassignClosedStore, undoBulkReassignClosedStoreWithoutStore } from './actions'

export type SiteGroup = { detId: string; name: string; ids: string[] }

type Props = {
  title: string
  subtitle?: string
  items: AnomalyItem[]
  filename: string
  page: number
  perPage: number
  groups: SiteGroup[]
  canReassign: boolean
}

export default function ClosedStoreReassignList({ title, subtitle, items, filename, page, perPage, groups, canReassign }: Props) {
  const safeRefresh = useSafeRefresh()
  // Undo runs through one runner: fixed failure texts + one safe refresh, and the closed-store refusal offers "Undo without a store" (a confirm).
  const { runUndo, dialog: undoDialog } = useBulkUndoRunner({
    breadcrumbKey: 'anomalies-closed-store:undo',
    undo: undoBulkReassignClosedStore,
    undoWithoutStore: undoBulkReassignClosedStoreWithoutStore,
    successText: 'Reassignment undone',
    rejectedText: 'Undo failed — check your connection and try again. The reassignment may already be undone.',
    refresh: () => { void safeRefresh() },
    safeRefresh,
  })
  const [picked, setPicked] = useState<Set<string>>(new Set())
  // dialogIds = the batch a dialog is operating on; null = closed.
  const [dialogIds, setDialogIds] = useState<string[] | null>(null)
  const allIds = useMemo(() => items.map((i) => i.id), [items])
  // The effective selection is `picked ∩ items` at render: a repaint (a skip, a delete of nothing,
  // another admin's change) can remove rows the user ticked, and the count and the action must follow.
  const selected = useMemo(() => new Set(allIds.filter((id) => picked.has(id))), [allIds, picked])

  function toggleRow(id: string) {
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }
  function togglePage(idsOnPage: string[], checked: boolean) {
    setPicked((prev) => {
      const next = new Set(prev)
      for (const id of idsOnPage) { if (checked) next.add(id); else next.delete(id) }
      return next
    })
  }
  function selectAll() { setPicked(new Set(allIds)) }
  function clearSel() { setPicked(new Set()) }
  function selectSite(ids: string[]) {
    setPicked((prev) => { const next = new Set(prev); for (const id of ids) next.add(id); return next })
  }

  async function onApplied(r: Extract<BulkResult, { ok: true }>) {
    const warnCount = r.warnings?.length ?? 0
    const undoAction = r.undo
      ? {
          label: 'Undo',
          onClick: () => runUndo(r.undo!.token),
        }
      : undefined
    if (warnCount > 0) {
      // Some guards got an AO but their detachment didn't actually change —
      // surface loudly, never as a silent success. Undo cleans up the orphans.
      toast.warning(`${warnCount} guard${warnCount === 1 ? '' : 's'} may not have moved`, {
        description: `${r.applied ?? 0} reassigned. An assignment order was filed but ${warnCount === 1 ? 'that guard’s' : 'those guards’'} detachment did not change — open the dialog list to review. Undo removes the created orders.`,
        duration: 14000,
        action: undoAction,
      })
    } else if (r.undo) {
      toast.success(r.undo.label ?? `Reassigned ${r.applied ?? 0}`, { duration: 12000, action: undoAction })
    } else if ((r.applied ?? 0) === 0) {
      toast.message('No guards were reassigned', { description: r.skipped ? `${r.skipped.length} skipped` : undefined })
    }
    clearSel()
    await safeRefresh()
  }

  const selectedCount = selected.size

  const toolbar = canReassign ? (
    <div className="sticky top-0 z-10 -mt-2 mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-gray-200 bg-white/95 px-3 py-2 shadow-sm backdrop-blur">
      <span className="text-sm font-medium text-gray-700">
        {selectedCount > 0 ? `${selectedCount} selected` : `${items.length} guard${items.length === 1 ? '' : 's'} stranded`}
      </span>
      <Button type="button" size="sm" className={TAP_MD} disabled={selectedCount === 0} onClick={() => setDialogIds([...selected])}>
        Reassign to active detachment →
      </Button>
      {selectedCount > 0 && (
        <Button type="button" size="sm" variant="ghost" className={TAP_MD} onClick={clearSel}>Clear</Button>
      )}
      <span className="mx-1 h-4 w-px bg-gray-200" aria-hidden />
      <Button type="button" size="sm" variant="outline" className={TAP_MD} onClick={selectAll}>Select all ({items.length})</Button>
      {groups.length > 1 && (
        <select
          aria-label="Select all from a closed store"
          className={cn(TAP_SELECT_MD, 'rounded border border-gray-300 text-base md:text-sm py-1 px-2 max-w-[16rem]')}
          value=""
          onChange={(e) => { const g = groups.find((x) => x.detId === e.target.value); if (g) selectSite(g.ids); e.currentTarget.value = '' }}
        >
          <option value="">Select all from a site…</option>
          {groups.map((g) => (
            <option key={g.detId} value={g.detId}>{g.name} ({g.ids.length})</option>
          ))}
        </select>
      )}
    </div>
  ) : undefined

  return (
    <>
      <AnomalyListPage
        title={title}
        subtitle={subtitle}
        items={items}
        filename={filename}
        page={page}
        perPage={perPage}
        selectable={canReassign}
        selectedIds={selected}
        onToggleRow={toggleRow}
        onTogglePage={togglePage}
        selectionToolbar={toolbar}
        banner={
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            These guards are still assigned to a detachment whose <strong>McDonald&apos;s store closed</strong>, so the
            client site they man no longer exists.{' '}
            {canReassign
              ? 'Tick the guards and reassign them to an active detachment, or click a name to open their profile.'
              : 'Click a name to open their profile and move them to an active detachment.'}
          </div>
        }
        renderRowAction={canReassign ? (item) => (
          <Button type="button" size="sm" variant="outline" className={TAP_MD} onClick={() => setDialogIds([item.id])}>Reassign</Button>
        ) : undefined}
      />

      {undoDialog}

      {dialogIds && (
        <ReassignClosedStoreDialog
          open={dialogIds !== null}
          guardIds={dialogIds}
          onApplied={onApplied}
          onRefused={() => { void safeRefresh() }}
          onCancel={() => setDialogIds(null)}
        />
      )}
    </>
  )
}
