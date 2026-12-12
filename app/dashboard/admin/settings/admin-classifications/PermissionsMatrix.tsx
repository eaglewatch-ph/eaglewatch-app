// app/dashboard/admin/settings/admin-classifications/PermissionsMatrix.tsx
//
// RBAC v2 matrix — two checkboxes per cell (R / W) per classification
// per section. "Checked" means "allowed."
//
//   R checked, W checked   → no restriction (full access)
//   R checked, W unchecked → write restricted (read-only / accounting case)
//   R unchecked, W checked → read restricted (rare; UI exposes for symmetry)
//   R unchecked, W unchecked → both restricted (effectively whole-section deny)
//
// Toggles are debounced 600ms and consolidated into a single
// applyRestrictionBatch call — one audit row per burst. Per-cell diffs are
// computed by `diffCellChanges` in actions-pure.ts so the UI doesn't have
// to recreate the restriction-table semantics in two places.

'use client'

import { Fragment, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import { Checkbox } from '@/components/ui/checkbox'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import {
  ADMIN_SECTIONS, ASSIGNABLE_DEPARTMENTS, classificationLabel, type AdminClassification,
} from '@/lib/admin-rbac/sections'
import { applyRestrictionBatch, type RestrictionChange } from './actions'
import { diffCellChanges, type CellAction, type CellTarget } from './actions-pure'
import type { RestrictionRow } from './queries'

const DEBOUNCE_MS = 600

type Props = {
  initialRestrictions: RestrictionRow[]
  canEdit: boolean
}

function cellKey(c: AdminClassification, s: string): string {
  return `${c}::${s}`
}

// Build a per-cell map of action rows currently in the DB.
function indexInitial(rows: RestrictionRow[]): Map<string, Set<CellAction>> {
  const map = new Map<string, Set<CellAction>>()
  for (const r of rows) {
    const k = cellKey(r.classification, r.sectionKey)
    if (!map.has(k)) map.set(k, new Set())
    map.get(k)!.add(r.action)
  }
  return map
}

function deriveTarget(actions: Set<CellAction>): CellTarget {
  const blocksRead  = actions.has('all') || actions.has('read')
  const blocksWrite = actions.has('all') || actions.has('write')
  return { read: !blocksRead, write: !blocksWrite }
}

export default function PermissionsMatrix({ initialRestrictions, canEdit }: Props) {
  // The state we render from: target checkbox values per cell.
  const initialIndex = indexInitial(initialRestrictions)
  const [targets, setTargets] = useState<Map<string, CellTarget>>(() => {
    const m = new Map<string, CellTarget>()
    for (const cls of ASSIGNABLE_DEPARTMENTS) {
      for (const s of ADMIN_SECTIONS) {
        const k = cellKey(cls, s.key)
        const actions = initialIndex.get(k) ?? new Set<CellAction>()
        m.set(k, deriveTarget(actions))
      }
    }
    return m
  })

  // Snapshot of last-saved server state for each cell, so the debounced
  // flush can compute a per-cell diff vs the saved baseline (not vs the
  // pre-toggle state, which would over-emit changes).
  const savedRef = useRef<Map<string, Set<CellAction>>>(initialIndex)
  const dirtyRef = useRef<Set<string>>(new Set())
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  function scheduleFlush() {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(flush, DEBOUNCE_MS)
  }

  async function flush() {
    timerRef.current = null
    const batch: RestrictionChange[] = []
    const cellsBeingFlushed = new Set<string>(dirtyRef.current)
    for (const k of cellsBeingFlushed) {
      const [classification, sectionKey] = k.split('::')
      const existing = savedRef.current.get(k) ?? new Set<CellAction>()
      const target = targets.get(k) ?? { read: true, write: true }
      for (const ch of diffCellChanges(existing, target)) {
        batch.push({
          classification: classification as AdminClassification,
          sectionKey,
          action: ch.action,
          restricted: ch.restricted,
        })
      }
    }
    dirtyRef.current = new Set()
    if (batch.length === 0) return

    const res = await applyRestrictionBatch(batch)
    if (!res.ok) {
      // Roll back the affected cells to their saved state.
      setTargets((prev) => {
        const next = new Map(prev)
        for (const k of cellsBeingFlushed) {
          const saved = savedRef.current.get(k) ?? new Set<CellAction>()
          next.set(k, deriveTarget(saved))
        }
        return next
      })
      toast.error(res.error)
      return
    }
    // Apply the diff to the saved baseline so subsequent diffs use the new ground truth.
    for (const c of batch) {
      const k = cellKey(c.classification as AdminClassification, c.sectionKey)
      let cur = savedRef.current.get(k)
      if (!cur) { cur = new Set<CellAction>(); savedRef.current.set(k, cur) }
      if (c.restricted) cur.add(c.action as CellAction)
      else cur.delete(c.action as CellAction)
    }
  }

  // Flush on unmount / tab close.
  useEffect(() => {
    const onBeforeUnload = () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
        void flush()
      }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      if (timerRef.current) clearTimeout(timerRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function toggleAction(cls: AdminClassification, sectionKey: string, axis: 'read' | 'write') {
    const k = cellKey(cls, sectionKey)
    setTargets((prev) => {
      const cur = prev.get(k) ?? { read: true, write: true }
      const next = new Map(prev)
      next.set(k, { ...cur, [axis]: !cur[axis] })
      return next
    })
    dirtyRef.current.add(k)
    scheduleFlush()
  }

  return (
    <div className="rounded-lg border border-gray-200 bg-white overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="text-xs uppercase text-gray-500 bg-gray-50 border-b border-gray-200 sticky top-0">
          <tr>
            <th rowSpan={2} className="text-left px-3 py-2 sticky left-0 bg-gray-50 align-bottom">Section</th>
            {ASSIGNABLE_DEPARTMENTS.map((c) => (
              <th key={c} colSpan={2} className="px-3 py-1 text-center border-l border-gray-200">
                <Link
                  href={`/dashboard/admin/notifications/settings?dept=${c}`}
                  className={cn(TAP_MD, 'inline-flex items-center md:inline hover:underline')}
                  title={`See what ${classificationLabel(c)} admins/managers are notified about`}
                >
                  {classificationLabel(c)}
                </Link>
              </th>
            ))}
          </tr>
          <tr>
            {ASSIGNABLE_DEPARTMENTS.map((c) => (
              <Fragment key={c}>
                <th className="px-2 py-1 text-center text-[10px] font-semibold border-l border-gray-200" title="Read">R</th>
                <th className="px-2 py-1 text-center text-[10px] font-semibold" title="Write">W</th>
              </Fragment>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {ADMIN_SECTIONS.map((s) => (
            <tr key={s.key}>
              <td className="px-3 py-2 font-medium text-gray-700 sticky left-0 bg-white">{s.label}</td>
              {ASSIGNABLE_DEPARTMENTS.map((c) => {
                const t = targets.get(cellKey(c, s.key)) ?? { read: true, write: true }
                return (
                  <Fragment key={c}>
                    {/* R and W sit ~16px apart, so a 44px hit slop on each
                        glyph would overlap its neighbour and the later one
                        would win both (tap-target.ts trap 5). A real 44x44
                        <label> box per cell tiles instead of overlapping; the
                        matrix is already `overflow-x-auto`, and TAP_ICON_MD
                        reverts the extra width from `md` up. */}
                    <td className="px-2 py-2 text-center border-l border-gray-100">
                      <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
                        {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
                        <Checkbox
                          disabled={!canEdit}
                          checked={t.read}
                          onCheckedChange={() => toggleAction(c, s.key, 'read')}
                          aria-label={`${c} read access to ${s.label}`}
                        />
                      </label>
                    </td>
                    <td className="px-2 py-2 text-center">
                      <label className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center')}>
                        {/* tap-ok: the 44px box is the wrapping <label>, not the 16px glyph */}
                        <Checkbox
                          disabled={!canEdit}
                          checked={t.write}
                          onCheckedChange={() => toggleAction(c, s.key, 'write')}
                          aria-label={`${c} write access to ${s.label}`}
                        />
                      </label>
                    </td>
                  </Fragment>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="px-3 py-2 text-xs text-gray-500 border-t border-gray-200 bg-gray-50">
        <strong>R</strong> = can view the section. <strong>W</strong> = can mutate.
        Unchecked = restricted. Empty matrix = permissive.
        Changes auto-save (debounced for {Math.round(DEBOUNCE_MS / 100) / 10}s).
      </p>
    </div>
  )
}
