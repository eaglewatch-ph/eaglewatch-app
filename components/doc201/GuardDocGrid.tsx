// components/doc201/GuardDocGrid.tsx
'use client'

// Shared 201-document expiry grid — portal "201 Files" tab (this PR) and the
// admin Expired-per-detachment drill-down (PR3). Receives PLAIN DATA rows
// (no functions) so it can sit under a Server Component parent.

import Link from 'next/link'
import { Fragment, useEffect, useMemo, useState } from 'react'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import { SortLabelButton } from '@/components/tables/SortLabelButton'
import type { SortState } from '@/components/tables/table-sort'
import {
  DOC201_DOC_KEYS, DOC201_GRID_SHORT_LABELS, type Doc201GridKey,
} from '@/lib/doc201/expiry'
import type { GuardDocRow, DocCell } from '@/lib/doc201/portal-rows'
import { fileDateLabel } from '@/lib/doc201/pdf/format'
import { CopiesPanel, CopiesToggle, type GridCopyProps } from '@/components/doc201/CopyCellExtras'
import StaffTag from '@/components/doc201/StaffTag'

/** Which state a view features — drives cell colouring and the count chip.
 *  'chase' is the PR 3 route-split view: it features expired AND expiring AND
 *  never-filed together, because a walk-in chase sheet is one errand
 *  regardless of which of the three a given document is in. */
export type GuardDocGridEmphasis = 'expired' | 'expiring' | 'chase'

/** View-dependent cell colors (spec addendum §6). */
function cellClasses(cell: DocCell, emphasis: GuardDocGridEmphasis): string {
  if (cell.state === 'expired') {
    return emphasis === 'expiring' ? 'text-gray-400' : 'text-red-700'
  }
  if (cell.state === 'expiring') {
    return emphasis === 'expired' ? 'text-amber-600' : 'text-amber-700'
  }
  return 'text-gray-500'
}

function cellSubtext(cell: DocCell): string {
  if (cell.state === 'expired') {
    const n = -cell.daysUntil
    return n === 1 ? '1 day overdue' : `${n} days overdue`
  }
  if (cell.state === 'expiring') {
    if (cell.daysUntil === 0) return 'due today'
    return cell.daysUntil === 1 ? 'in 1 day' : `in ${cell.daysUntil} days`
  }
  return 'ok'
}

function DocCellView({ cell, emphasis, pending, missing, onSubmit, wrap = false }: {
  /** Cell text may wrap (the status line), but the date itself never breaks. Opt-in; see GuardDocGrid `wrapCells`. */
  wrap?: boolean
  cell: DocCell | undefined
  emphasis: GuardDocGridEmphasis
  pending?: boolean
  /** Required here, and nothing on file — reads as a red "Missing", never as
   *  the neutral "—" a not-required column gets. Before PR 3 a guard whose
   *  whole file was empty didn't render at all, so empty and compliant looked
   *  identical. */
  missing?: boolean
  onSubmit?: () => void
}) {
  // Nothing on file. Still offer filing when the caller supports it — this is
  // the ONLY way a guard's first copy of a document (most often the security
  // licence) can be captured; without it a blank cell is a dead end. Same
  // hitSlop treatment as the submit button below.
  if (!cell) {
    return (
      <span className="flex flex-col leading-tight">
        {missing ? (
          <span className="text-[11px] font-semibold uppercase tracking-wide text-red-700">Missing</span>
        ) : (
          <span className="text-gray-300">—</span>
        )}
        {onSubmit && (
          <button
            type="button"
            onClick={onSubmit}
            className="w-fit text-[11px] text-blue-700 hover:underline font-medium inline-flex items-center min-h-[44px] -mt-[14px] -mb-[14px] px-2 -ml-2 md:min-h-0 md:mt-0 md:mb-0 md:px-0 md:ml-0 touch-manipulation"
          >
            File
          </button>
        )}
      </span>
    )
  }
  if (pending || cell.pending) {
    return (
      <span className="flex flex-col leading-tight text-gray-500">
        <span className={`tabular-nums font-medium line-through decoration-gray-300${wrap ? ' whitespace-nowrap text-[13px]' : ''}`}>{fileDateLabel(cell.expiry)}</span>
        <span className={`inline-flex items-center rounded-full bg-blue-50 text-blue-700 text-[10px] font-semibold px-1.5 py-0.5 mt-0.5 w-fit${wrap ? ' text-center' : ' whitespace-nowrap'}`}>
          Renewal pending
        </span>
      </span>
    )
  }
  return (
    <span className={`flex flex-col leading-tight ${cellClasses(cell, emphasis)}`}>
      <span className={`tabular-nums font-medium${wrap ? ' whitespace-nowrap text-[13px]' : ''}`}>{fileDateLabel(cell.expiry)}</span>
      <span className="text-[11px]">{cellSubtext(cell)}</span>
      {onSubmit && cell.state !== 'ok' && (
        // 44px touch target via negative-margin hitSlop (min-h + equal-and-
        // opposite -mt/-mb pulls the box back so it doesn't cost the full
        // 44px of grid row height). Each cell is an auto-sized `flex
        // flex-col`, so pulling both margins in keeps the row close to its
        // un-buttoned height — it still grows a bit (a 44px box can't fully
        // hide inside a ~16px text line), but nowhere near the full 44px.
        //
        // Longhand `-mt-[14px] -mb-[14px]` (not `-my-[14px]`) deliberately:
        // Tailwind v4 emits `mt-*`/`mb-*` after `-my-*` regardless of class
        // order, so a same-axis shorthand/longhand pair here would silently
        // drop the margin-top pullback (same trap fixed in
        // Doc201FilingCallout.tsx — verified against compiled CSS both
        // places). `md:mt-0 md:mb-0` restores flush spacing at md+, where
        // min-h-0 also drops the hitSlop back to a plain inline link.
        <button
          type="button"
          onClick={onSubmit}
          className="w-fit text-[11px] text-blue-700 hover:underline font-medium inline-flex items-center min-h-[44px] -mt-[14px] -mb-[14px] px-2 -ml-2 md:min-h-0 md:mt-0 md:mb-0 md:px-0 md:ml-0 touch-manipulation"
        >
          Submit renewal
        </button>
      )}
    </span>
  )
}

/**
 * Phone row for ONE document: label left, expiry + relative status right, and
 * the renewal action inline.
 *
 * Replaces the 2-column card grid this used to be. With nine docs of unequal
 * height (only expired/expiring cells grow a "Submit renewal" link) the grid
 * left ragged holes — a lone POLICE cell with an empty half-row beside it, and
 * a floating link with nothing next to it. A flat list has no holes, keeps the
 * dates in one scannable right-hand column, and gives the action a real 44px
 * target instead of a text link squeezed into half the viewport.
 */
function DocRowMobile({ label, cell, emphasis, pending, missing, onSubmit }: {
  label: string
  cell: DocCell | undefined
  emphasis: GuardDocGridEmphasis
  pending?: boolean
  missing?: boolean
  onSubmit?: () => void
}) {
  const isPending = !!cell && (pending || cell.pending)
  return (
    <div className="flex min-h-[44px] items-center justify-between gap-3 py-1.5">
      <span className={`shrink-0 text-[11px] font-medium uppercase tracking-wide ${cell ? 'text-gray-500' : missing ? 'text-red-700' : 'text-gray-400'}`}>
        {label}
      </span>
      {!cell ? (
        // Nothing on file — offer to file the first copy (desktop parity).
        <span className="flex items-center gap-1.5">
          {missing ? (
            <span className="text-xs font-semibold uppercase tracking-wide text-red-700">Missing</span>
          ) : (
            <span className="text-sm text-gray-300">—</span>
          )}
          {onSubmit && (
            <button
              type="button"
              onClick={onSubmit}
              className="-my-2 inline-flex min-h-[44px] shrink-0 items-center rounded-md px-2.5 text-xs font-semibold text-blue-700 hover:bg-blue-50 touch-manipulation"
            >
              File
            </button>
          )}
        </span>
      ) : isPending ? (
        <span className="flex flex-col items-end leading-tight">
          <span className="tabular-nums text-sm font-medium text-gray-500 line-through decoration-gray-300">
            {fileDateLabel(cell.expiry)}
          </span>
          <span className="mt-0.5 inline-flex items-center rounded-full bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700">
            Renewal pending
          </span>
        </span>
      ) : (
        <span className="flex items-center gap-1.5">
          <span className={`flex flex-col items-end leading-tight ${cellClasses(cell, emphasis)}`}>
            <span className="tabular-nums text-sm font-medium">{fileDateLabel(cell.expiry)}</span>
            <span className="text-[11px]">{cellSubtext(cell)}</span>
          </span>
          {onSubmit && cell.state !== 'ok' && (
            <button
              type="button"
              onClick={onSubmit}
              // -my-2 keeps the 44px target from stretching the row.
              className="-my-2 inline-flex min-h-[44px] shrink-0 items-center rounded-md px-2.5 text-xs font-semibold text-blue-700 hover:bg-blue-50 touch-manipulation"
            >
              Renew
            </button>
          )}
        </span>
      )}
    </div>
  )
}

function GuardIdentity({ row, isAdmin, showDetachment, children }: { row: GuardDocRow; isAdmin: boolean; showDetachment: boolean; children?: React.ReactNode }) {
  const g = row.guard
  return (
    <span className="flex items-start gap-2 min-w-0">
      <GuardThumbnail id={g.id} fullName={g.fullName} size={32} className="flex-shrink-0 mt-0.5" />
      <span className="flex flex-col leading-tight gap-0.5 min-w-0">
        <span className="flex items-center gap-1.5 flex-wrap text-[11px] text-gray-500">
          {g.guardCode && <span className="font-mono tracking-tight">{g.guardCode}</span>}
          {g.guardCode && g.position && <span className="text-gray-400">·</span>}
          {g.position && <span>{g.position}</span>}
        </span>
        <span className="flex items-center gap-1.5 flex-wrap">
          {isAdmin ? (
            <Link
              href={`/dashboard/admin/human-resources/employees/${g.id}`}
              className="text-blue-700 hover:underline font-medium"
              title="Open full guard profile"
            >
              {g.fullName}
            </Link>
          ) : (
            <span className="text-gray-900 font-medium">{g.fullName}</span>
          )}
          <StaffTag employeeType={g.employeeType} />
        </span>
        {showDetachment && g.detachmentName && (
          <span className="text-[11px] text-gray-500">{g.detachmentName}</span>
        )}
        {children}
      </span>
    </span>
  )
}

export default function GuardDocGrid({
  rows,
  emphasis,
  isAdmin,
  highlightGuardId = null,
  showDetachment = false,
  docKeys = DOC201_DOC_KEYS,
  pendingKeys,
  onSubmitRenewal,
  sortState,
  onToggleSort,
  copy,
  compact = false,
  wrapCells = false,
}: {
  /** Let a document cell's status line ("142 days overdue") wrap instead of forcing the column as wide as its text; the date stays on one line.
   *  Desktop table only. Opt-in so every other caller keeps its nowrap cells: the admin chase grid sets it so all nine columns plus the guard fit
   *  the page width at 1280 with nothing dropped or clipped. */
  wrapCells?: boolean
  /** Tighter horizontal padding on the document columns, for a grid that sits inside a padded card (the HR profile's 201 Files panel:
   *  eight document columns plus the guard overflow its ~920px body at 1280 otherwise). Desktop table only. */
  compact?: boolean
  /** Hard / soft copies per guard: a "Copies" toggle under the name opens the badges (and, for supervisors, "Mark original collected")
   *  of every document. Absent = the grid is unchanged. */
  copy?: GridCopyProps
  rows: GuardDocRow[]
  /** Which state this view features — drives cell coloring + the count chip. */
  emphasis: GuardDocGridEmphasis
  isAdmin: boolean
  /** Row to ring-highlight + scroll into view (roster-chip deep link). */
  highlightGuardId?: string | null
  /** Combined-scope views name each guard's detachment. */
  showDetachment?: boolean
  /** Grid columns to render — defaults to the record-backed set; callers pass gridKeysForRows() to include LESC. */
  docKeys?: readonly Doc201GridKey[]
  /** Cells flagged "Renewal pending" — keys `${guardId}:${docKey}`. Optional
   *  — the admin server-parent drill-down passes neither this nor
   *  onSubmitRenewal, so behavior is unchanged when absent. */
  pendingKeys?: readonly string[]
  /** employee id -> "Bring original" markers shown under the guard (the admin chase list; same wording as its PDF). Absent = none shown. */
  /** When set, expired/expiring cells grow a "Submit renewal" button. Client-parent only. */
  onSubmitRenewal?: (guardId: string, docKey: Doc201GridKey) => void
  /** Sortable headers opt-in: pass BOTH to turn the column labels into
   *  tri-state sort buttons (sort keys: `guard` for the identity column, the
   *  docKey itself for each expiry column). The parent owns the sort state and
   *  hands back already-sorted `rows` — the grid only renders the affordance.
   *  Omitted by the server-rendered admin drill-down / profile panel, which
   *  keep plain headers. */
  sortState?: SortState
  onToggleSort?: (key: string) => void
}) {
  const sortHeader = onToggleSort
    ? (key: string, label: string) => (
        <SortLabelButton sortKey={key} label={label} state={sortState ?? null} onToggle={onToggleSort} />
      )
    : (_key: string, label: string) => label
  const docPx = compact ? 'px-2' : 'px-3'
  const pendingSet = useMemo(() => new Set(pendingKeys ?? []), [pendingKeys])
  // Guards whose copies panel is open. Kept by id, so a refresh after "Mark original collected" leaves the panel open.
  const [openCopies, setOpenCopies] = useState<ReadonlySet<string>>(() => new Set())
  const toggleCopies = (id: string) => setOpenCopies((prev) => {
    const next = new Set(prev)
    if (!next.delete(id)) next.add(id)
    return next
  })
  /** The toggle of one guard; `panelId` differs per layout because both are in the DOM. */
  const copiesToggle = (guardId: string, panelId: string) => copy && (
    <CopiesToggle guardId={guardId} copy={copy} panelId={panelId} open={openCopies.has(guardId)} onToggle={() => toggleCopies(guardId)} />
  )
  // Both layouts are ALWAYS in the DOM (desktop table + md:hidden mobile
  // cards), so a ref would land on whichever rendered last — the hidden one
  // on desktop, where scrollIntoView no-ops. Resolve by id and scroll the
  // VISIBLE element (offsetParent is null for display:none subtrees).
  useEffect(() => {
    if (!highlightGuardId) return
    const candidates = [
      document.getElementById(`doc201-g-${highlightGuardId}`),
      document.getElementById(`doc201-gm-${highlightGuardId}`),
    ]
    const visible = candidates.find((el): el is HTMLElement => !!el && (el as HTMLElement).offsetParent !== null)
    visible?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [highlightGuardId])

  // 'chase' shows every bucket that is non-zero — a route section mixes
  // expired, never-filed and due-soon on purpose, so one bucket's chip would
  // under-report the errand.
  const countChip = (row: GuardDocRow) => {
    if (emphasis === 'chase') {
      const chips: React.ReactNode[] = []
      if (row.expiredCount > 0) chips.push(
        <span key="e" className="inline-flex items-center rounded-full bg-red-100 text-red-700 text-[11px] font-semibold px-2 py-0.5 whitespace-nowrap">
          {row.expiredCount} expired
        </span>,
      )
      if (row.missingCount > 0) chips.push(
        <span key="m" className="inline-flex items-center rounded-full bg-red-50 text-red-700 ring-1 ring-inset ring-red-200 text-[11px] font-semibold px-2 py-0.5 whitespace-nowrap">
          {row.missingCount} never filed
        </span>,
      )
      if (row.expiringCount > 0) chips.push(
        <span key="x" className="inline-flex items-center rounded-full bg-amber-100 text-amber-700 text-[11px] font-semibold px-2 py-0.5 whitespace-nowrap">
          {row.expiringCount} expiring
        </span>,
      )
      return <span className="flex flex-wrap items-center gap-1">{chips}</span>
    }
    return emphasis === 'expired' ? (
      <span className="inline-flex items-center rounded-full bg-red-100 text-red-700 text-[11px] font-semibold px-2 py-0.5 whitespace-nowrap">
        {row.expiredCount} expired
      </span>
    ) : (
      <span className="inline-flex items-center rounded-full bg-amber-100 text-amber-700 text-[11px] font-semibold px-2 py-0.5 whitespace-nowrap">
        {row.expiringCount} expiring
      </span>
    )
  }

  const ring = (id: string) =>
    id === highlightGuardId ? 'ring-2 ring-blue-400 ring-offset-1 rounded-lg' : ''

  return (
    <div>
      {/* Desktop table */}
      <div className="hidden md:block overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-[11px] uppercase tracking-wide text-gray-500 border-b border-gray-200">
              <th scope="col" className="px-3 py-2 font-medium">{sortHeader('guard', 'Guard')}</th>
              {docKeys.map((k) => (
                <th key={k} scope="col" className={`${docPx} py-2 font-medium whitespace-nowrap`}>
                  {sortHeader(k, DOC201_GRID_SHORT_LABELS[k])}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.map((row) => {
              const missingSet = new Set(row.missingKeys)
              const panelId = `doc201-copies-${row.guard.id}`
              return (
                <Fragment key={row.guard.id}>
                  <tr
                    id={`doc201-g-${row.guard.id}`}
                    className={row.guard.id === highlightGuardId ? 'bg-blue-50' : undefined}
                  >
                    <td className="px-3 py-2.5 align-top">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <GuardIdentity row={row} isAdmin={isAdmin} showDetachment={showDetachment}>
                          {copiesToggle(row.guard.id, panelId)}
                        </GuardIdentity>
                        {countChip(row)}
                      </span>
                    </td>
                    {docKeys.map((k: Doc201GridKey) => (
                      <td key={k} className={`${docPx} py-2.5 align-top${wrapCells ? '' : ' whitespace-nowrap'}`}>
                        <DocCellView
                          wrap={wrapCells}
                          cell={row.cells[k]}
                          emphasis={emphasis}
                          pending={pendingSet.has(`${row.guard.id}:${k}`)}
                          missing={missingSet.has(k)}
                          onSubmit={onSubmitRenewal ? () => onSubmitRenewal(row.guard.id, k) : undefined}
                        />
                      </td>
                    ))}
                  </tr>
                  {copy && openCopies.has(row.guard.id) && (
                    <tr>
                      <td colSpan={docKeys.length + 1} className="px-3 pb-2.5">
                        <CopiesPanel guardId={row.guard.id} copy={copy} id={panelId} />
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>

      {/* Mobile cards */}
      <div className="md:hidden space-y-2">
        {rows.map((row) => {
          const missingSet = new Set(row.missingKeys)
          const panelId = `doc201-copies-m-${row.guard.id}`
          return (
            <div
              key={row.guard.id}
              id={`doc201-gm-${row.guard.id}`}
              className={`bg-white border border-gray-200 rounded-lg p-3 ${ring(row.guard.id)}`}
            >
              <div className="flex items-start justify-between gap-2">
                <GuardIdentity row={row} isAdmin={isAdmin} showDetachment={showDetachment}>
                  {copiesToggle(row.guard.id, panelId)}
                </GuardIdentity>
                {countChip(row)}
              </div>
              {copy && openCopies.has(row.guard.id) && (
                <div className="mt-1.5">
                  <CopiesPanel guardId={row.guard.id} copy={copy} id={panelId} />
                </div>
              )}
              <div className="mt-1.5 divide-y divide-gray-100 border-t border-gray-100">
                {docKeys.map((k: Doc201GridKey) => (
                  <DocRowMobile
                    key={k}
                    label={DOC201_GRID_SHORT_LABELS[k]}
                    cell={row.cells[k]}
                    emphasis={emphasis}
                    pending={pendingSet.has(`${row.guard.id}:${k}`)}
                    missing={missingSet.has(k)}
                    onSubmit={onSubmitRenewal ? () => onSubmitRenewal(row.guard.id, k) : undefined}
                  />
                ))}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
