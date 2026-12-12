// app/dashboard/admin/deployment/demand/DemandTable.tsx
'use client'

// 🚨 Tap targets: below `md` this page is a list of cards (DemandCards.tsx, real 44px taps); the grid in this file is the
// desktop layout only (`hidden md:block`), a dense grid rather than a phone-reachable surface, so it carries `tap-ok:` markers where
// every other file in the section was sized to 44px. The argument, once, so each marker below can stay to a line:
//
// From `md` up it is a single `<table className="min-w-full text-xs">` inside `overflow-auto`, with a
// sticky-left `w-48 min-w-[12rem]` Detachment column and twenty-odd
// `w-24 min-w-[6rem]` data columns after it, so the grid is several times wider
// than the screen and is read by scrolling it sideways. Its rows
// are `px-2 py-1.5` over `text-xs`, which is what lets a region's worth of
// detachments fit on one screen; that density IS the feature.
//
// So the exempted controls fall into two groups, and in both cases a
// floor is *available* and is declined on purpose:
//   * the four sortable `<th>`s (and the Expired 201 info button inside one).
//     `TAP_CELL_MD` would land on them — it exists
//     because of this file, and measuring it here is what proved `TAP_MD` does
//     NOT (a min-height never reaches a table-cell: 29px before, 29px after,
//     45px with `h-11`; see `e2e/tap-targets/callsite-harness/cases.mjs`). It is
//     declined because it would half again the height of a two-row sticky
//     header on the one viewport where the grid below it is already off-screen
//     to the right.
//   * the four controls inside a DATA row (expand chevron, row link, hide-row ✕
//     in the Detachment cell, and the per-site split figure of a pooled row).
//     A `TAP_MD` on any of them lands fine — they are buttons and an anchor,
//     not cells — and grows the row, because a row's height is the tallest of
//     its twenty-odd cells. Declined because
//     there are several hundred rows and adding 14px to each is 40% more
//     vertical scrolling through a grid that is read by scrolling sideways.
//
// The three controls that are NOT exempt are the region banner's own buttons
// (collapse region / expand-stores / show-hidden). Those sit in a
// `<td colSpan={numCols}>` bar that spans the full table width, one per region,
// so growing them below `md` costs four rows and disturbs no column alignment.
import { useMemo, useState, useCallback, useEffect, Fragment } from 'react'
import Link from 'next/link'
import { useUrlParams } from '@/lib/use-url-params'
import { cityRank, type DemandSection } from '@/lib/demand/city-rules'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { Info } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import DemandLegend from './DemandLegend'
import DemandCards, { useDemandLayout } from './DemandCards'
import type { ClusterRow, SectionTotal } from '@/lib/demand/types'
import { mddbdoVerdictClass, rowRatioLabel } from '@/lib/demand/row-mddbdo'
import { formatPoolSplit } from '@/lib/demand/pool-split'

// A pooled row's Reg DS / Reg NS: the figure, as a button that opens the per-site split ("Cyber Park 8/8 + Cyber Park ADHOC 8/8")
// by click, tap, Enter or Space (Escape closes) — #2678: the old hover tooltip was unreachable by keyboard and touch.
function regCell(r: ClusterRow, value: number, shift: 'DS' | 'NS') {
  if (!r.pool_split) return value
  return (
    <Popover>
      {/* tap-ok: a figure inside a dense data row — a floor here grows every one of several hundred rows. Top-of-file note. */}
      <PopoverTrigger
        className="cursor-pointer underline decoration-dotted underline-offset-2"
        aria-label={`${value}, ${shift} per-site split`}
      >
        {value}
      </PopoverTrigger>
      <PopoverContent className="text-xs">
        Authorized regular posts per site (DS/NS): {formatPoolSplit(r.pool_split)}. The pooled {shift} total is their sum.
      </PopoverContent>
    </Popover>
  )
}

type Props = {
  ncrRows: ClusterRow[]
  luzonRows: ClusterRow[]
  visayasRows: ClusterRow[]
  mindanaoRows: ClusterRow[]
  ncrTotal: SectionTotal
  luzonTotal: SectionTotal
  visayasTotal: SectionTotal
  mindanaoTotal: SectionTotal
  grandTotal: SectionTotal
  citiesByDetachmentId: Record<string, string>
  initialExpanded: GroupKey[]
  userId: string
}

// ---------- Group + column structure ----------
export type GroupKey = 'manpower' | 'lack_do' | 'relievers' | 'mddbdo' | 'pending_out' | 'tags'

// A "leaf" is a single column inside a group's expanded view. The same
// structure also describes a group's collapsed-summary column (rendered
// when the group is hidden) — it carries one Cell + a click-target to
// expand the group.
export type Cell = {
  // Sortable key on ClusterRow (or null for purely-derived cells where
  // sorting wouldn't make sense).
  sortKey: keyof ClusterRow | null
  label: string
  // Optional shorter header to avoid wrapping in narrow columns.
  shortLabel?: string
  // Optional breakdown shown on the header as a tooltip AND a focusable popover
  // (used for the Expired-201-files breakdown; every other column is explained
  // by the legend). The function gets the section total so the breakdown can
  // be section-scoped.
  headerTooltip?: (total: SectionTotal) => string
  align?: 'left' | 'right' | 'center'
  render: (row: ClusterRow) => React.ReactNode
  // What the phone card's Details shows instead of `render` (a pooled row's per-site split opens a popover in the grid; the card
  // lists it as text, so it needs no small tap target).
  cardRender?: (row: ClusterRow) => React.ReactNode
  renderTotal: (total: SectionTotal) => React.ReactNode
  // Optional cell-level extra class hook (used for MDDBDO color rule).
  cellClass?: (row: ClusterRow) => string
}

export type Group = {
  key: GroupKey
  // Plain-text name of the group (its banner is a ReactNode): prefixes the group's cells in the phone card's Details.
  title: string
  // ReactNode so groups with mixed-color or multi-line labels can render
  // colored spans (e.g. LACK/DO renders "LACKING" red and "ON DAY-OFF" green).
  label: React.ReactNode
  // When true, the group's banner has no expand/collapse affordance and the
  // group always shows its single `collapsed` cell. Used for MDDBDO which
  // sits as a standalone column between RELIEVERS and PENDING OUT.
  nonCollapsible?: boolean
  // Tailwind classes for the group's column tinting. Each group gets its own
  // pale tint so columns visually cluster — drastically improves readability
  // on a wide table where every column otherwise looks the same.
  // - banner: top-row banner background (saturated)
  // - subHeader: row 2 sub-header background (mid)
  // - body: data cell background (palest)
  // - bodyAlt: alternating row of `body` for zebra striping
  bg: { banner: string; subHeader: string; body: string; bodyAlt: string }
  // Single cell shown when the group is collapsed (the "headline number").
  collapsed: Cell
  // Cells shown when the group is expanded.
  expanded: Cell[]
}

// ---------- Helpers ----------
function fmt(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—'
  return Number.isInteger(n) ? n.toString() : n.toFixed(2)
}
function fmt1(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—'
  return Number.isInteger(n) ? n.toString() : n.toFixed(1)
}
function signedFmt(n: number): React.ReactNode {
  // Positive = day-off cushion (good); negative = lacking guards (bad).
  if (n === 0) return '0'
  if (n > 0) return <span className="text-emerald-700">+{n}</span>
  return <span className="text-red-600 font-semibold">{n}</span>
}
// Incoming guards (issued assignment orders, not yet on duty) — shown next to the On duty count, never added to it.
function IncomingNote({ count }: { count: number }) {
  return <span className="block text-xs font-normal text-muted-foreground">(+{count} incoming)</span>
}
// Lacking-relievers cell rendering — red and bold when positive (any guard
// short), normal when zero or null.
function renderLacking(r: ClusterRow): React.ReactNode {
  const v = r.lacking_relievers
  if (v === null) return '—'
  return v > 0 ? <span className="text-red-600 font-semibold">{v}</span> : v
}

// ---------- Column / group definitions ----------
export const GROUPS: Group[] = [
  // ── MANPOWER ──────────────────────────────────────────────
  {
    key: 'manpower',
    title: 'Required Manpower',
    label: 'Required\nManpower',
    bg: {
      banner: 'bg-amber-100 text-amber-950 hover:bg-amber-200',
      subHeader: 'bg-amber-50 text-amber-900',
      body: 'bg-amber-50/40',
      bodyAlt: 'bg-amber-100/40',
    },
    collapsed: {
      sortKey: 'manpower_total',
      label: 'Manpower',
      shortLabel: 'Total',
      align: 'center',
      render: (r) => r.manpower_total,
      renderTotal: (t) => t.manpower_total,
    },
    expanded: [
      { sortKey: 'regular_ds_count', label: 'Reg DS', align: 'center',
        render: (r) => regCell(r, r.regular_ds_count, 'DS'), cardRender: (r) => r.regular_ds_count, renderTotal: (t) => t.regular_ds_count },
      { sortKey: 'regular_ns_count', label: 'Reg NS', align: 'center',
        render: (r) => regCell(r, r.regular_ns_count, 'NS'), cardRender: (r) => r.regular_ns_count, renderTotal: (t) => t.regular_ns_count },
      { sortKey: 'augment_ds_count', label: 'Aug DS', align: 'center',
        render: (r) => r.augment_ds_count, renderTotal: (t) => t.augment_ds_count },
      { sortKey: 'augment_ns_count', label: 'Aug NS', align: 'center',
        render: (r) => r.augment_ns_count, renderTotal: (t) => t.augment_ns_count },
      { sortKey: 'manpower_total', label: 'Total', align: 'center',
        render: (r) => r.manpower_total, renderTotal: (t) => t.manpower_total },
    ],
  },
  // ── LACK/DO (standalone, non-collapsible) ────────────────
  {
    key: 'lack_do',
    title: 'Lacking / On day-off',
    // Two-line colored label so the meaning reads at a glance:
    // negative values = lacking (red), positive = day-off cushion (green).
    label: (
      <span className="block leading-tight">
        <span className="text-red-700">Lacking</span>
        <br />
        <span className="text-emerald-700">On day-off</span>
      </span>
    ),
    nonCollapsible: true,
    bg: {
      banner: 'bg-orange-100 text-orange-950',
      subHeader: 'bg-orange-50 text-orange-900',
      body: 'bg-orange-50/50',
      bodyAlt: 'bg-orange-100/40',
    },
    collapsed: {
      sortKey: 'lacking_or_dayoff',
      label: 'Lack/DO',
      align: 'center',
      render: (r) => (r.lacking_or_dayoff === null ? <span className="text-muted-foreground">—</span> : signedFmt(r.lacking_or_dayoff)),
      renderTotal: (t) =>
        signedFmt(t.lacking_or_dayoff),
    },
    expanded: [],
  },
  // ── RELIEVERS ────────────────────────────────────────────
  {
    key: 'relievers',
    title: 'Required Reliever',
    label: 'Required\nReliever',
    bg: {
      banner: 'bg-yellow-100 text-yellow-950 hover:bg-yellow-200',
      subHeader: 'bg-yellow-50 text-yellow-900',
      body: 'bg-yellow-50/40',
      bodyAlt: 'bg-yellow-100/40',
    },
    collapsed: {
      sortKey: 'lacking_relievers',
      label: 'Relievers',
      shortLabel: 'Lacking',
      align: 'center',
      render: renderLacking,
      renderTotal: (t) => t.lacking_relievers > 0
        ? <span className="text-red-700">{t.lacking_relievers}</span>
        : t.lacking_relievers,
    },
    expanded: [
      { sortKey: 'required_relievers_count', label: 'Required', align: 'center',
        render: (r) => fmt(r.required_relievers_count), renderTotal: (t) => fmt(t.required_relievers_count) },
      { sortKey: 'reliever_dow_reductions', label: 'DOW Red', align: 'center',
        render: (r) => fmt(r.reliever_dow_reductions), renderTotal: (t) => fmt(t.reliever_dow_reductions) },
      { sortKey: 'reliever_total', label: 'Total', align: 'center',
        render: (r) => fmt(r.reliever_total), renderTotal: (t) => fmt(t.reliever_total) },
      { sortKey: 'lacking_relievers', label: 'Lacking', align: 'center',
        render: renderLacking,
        renderTotal: (t) => t.lacking_relievers > 0
          ? <span className="text-red-700">{t.lacking_relievers}</span>
          : t.lacking_relievers },
    ],
  },
  // ── MDDBDO (standalone, non-collapsible) ─────────────────
  {
    key: 'mddbdo',
    title: 'MDDBDO',
    label: 'MDDBDO',
    nonCollapsible: true,
    bg: {
      banner: 'bg-cyan-100 text-cyan-950',
      subHeader: 'bg-cyan-50 text-cyan-900',
      body: 'bg-cyan-50/50',
      bodyAlt: 'bg-cyan-100/40',
    },
    collapsed: {
      sortKey: 'theoretical_mddbdo',
      label: 'MDDBDO',
      align: 'center',
      render: (r) => fmt1(r.theoretical_mddbdo),
      // Section/grand totals show the AVERAGE across the section, not the sum
      // — averaging a ratio metric is meaningful, summing isn't.
      renderTotal: (t) => fmt1(t.theoretical_mddbdo),
      cellClass: mddbdoVerdictClass,
    },
    expanded: [],
  },
  // ── PENDING OUT ──────────────────────────────────────────
  {
    key: 'pending_out',
    title: 'Pending Out',
    label: 'Pending Out',
    bg: {
      banner: 'bg-sky-100 text-sky-950 hover:bg-sky-200',
      subHeader: 'bg-sky-50 text-sky-900',
      body: 'bg-sky-50/40',
      bodyAlt: 'bg-sky-100/40',
    },
    collapsed: {
      sortKey: 'pending_out_total',
      label: 'Pending Out',
      shortLabel: 'Total',
      align: 'center',
      render: (r) => r.pending_out_total,
      renderTotal: (t) => t.pending_out_total,
    },
    expanded: [
      { sortKey: 'status_int', label: 'INT', align: 'center',
        render: (r) => r.status_int, renderTotal: (t) => t.status_int },
      { sortKey: 'status_ojt', label: 'OJT', align: 'center',
        render: (r) => r.status_ojt, renderTotal: (t) => t.status_ojt },
      { sortKey: 'status_sl', label: 'SL', align: 'center',
        render: (r) => r.status_sl, renderTotal: (t) => t.status_sl },
      { sortKey: 'status_el', label: 'EL', align: 'center',
        render: (r) => r.status_el, renderTotal: (t) => t.status_el },
      { sortKey: 'status_vl', label: 'VL', align: 'center',
        render: (r) => r.status_vl, renderTotal: (t) => t.status_vl },
      { sortKey: 'status_201', label: '201', align: 'center',
        render: (r) => r.status_201, renderTotal: (t) => t.status_201 },
      { sortKey: 'status_trg', label: 'TRG', align: 'center',
        render: (r) => r.status_trg, renderTotal: (t) => t.status_trg },
      { sortKey: 'status_ptry_mtry', label: 'PTRY/MTRY', shortLabel: 'P/M', align: 'center',
        render: (r) => r.status_ptry_mtry, renderTotal: (t) => t.status_ptry_mtry },
      { sortKey: 'status_rtb', label: 'RTB', align: 'center',
        render: (r) => r.status_rtb, renderTotal: (t) => t.status_rtb },
      { sortKey: 'status_susp', label: 'SUSP', align: 'center',
        render: (r) => r.status_susp, renderTotal: (t) => t.status_susp },
      { sortKey: 'status_awol', label: 'AWOL', align: 'center',
        render: (r) => r.status_awol, renderTotal: (t) => t.status_awol },
      { sortKey: 'status_other', label: 'OTHER', shortLabel: 'OTH', align: 'center',
        render: (r) => r.status_other, renderTotal: (t) => t.status_other },
      { sortKey: 'pending_out_total', label: 'Total', align: 'center',
        render: (r) => r.pending_out_total, renderTotal: (t) => t.pending_out_total },
    ],
  },
  // ── TAGS ─────────────────────────────────────────────────
  {
    key: 'tags',
    title: 'Tags',
    label: 'Tags',
    bg: {
      banner: 'bg-border text-foreground hover:bg-muted-foreground/30',
      subHeader: 'bg-muted text-foreground',
      body: 'bg-muted/50',
      bodyAlt: 'bg-border/40',
    },
    collapsed: {
      sortKey: 'tags_total',
      label: 'Tags',
      shortLabel: 'Total',
      align: 'center',
      render: (r) => r.tags_total,
      renderTotal: (t) => t.tags_total,
    },
    expanded: [
      { sortKey: 'tag_pending_resignation', label: 'Pending Resignation', shortLabel: 'P.Res', align: 'center',
        render: (r) => r.tag_pending_resignation, renderTotal: (t) => t.tag_pending_resignation },
      { sortKey: 'tag_transfer_request', label: 'Transfer Request', shortLabel: 'T.Req', align: 'center',
        render: (r) => r.tag_transfer_request, renderTotal: (t) => t.tag_transfer_request },
      { sortKey: 'tag_incomplete', label: 'Incomplete', shortLabel: 'Inc.', align: 'center',
        render: (r) => r.tag_incomplete, renderTotal: (t) => t.tag_incomplete },
      { sortKey: 'tag_expired_201_files', label: 'Expired 201 Files', shortLabel: 'Exp.201', align: 'center',
        headerTooltip: (t) =>
          `Expired 201 Files breakdown:\n` +
          `  NBI: ${t.tag_expired_201_nbi}\n` +
          `  Police Clearance: ${t.tag_expired_201_police}\n` +
          `  Brgy. Clearance: ${t.tag_expired_201_brgy}\n` +
          `  NBI + Police + Brgy combined: ${t.tag_expired_201_combined}`,
        render: (r) => r.tag_expired_201_files,
        renderTotal: (t) => t.tag_expired_201_files,
      },
      { sortKey: 'tags_total', label: 'Total', align: 'center',
        render: (r) => r.tags_total, renderTotal: (t) => t.tags_total },
    ],
  },
]

// ---------- Locked left column ----------
// Only the Detachment column is sticky-left. City / Work-Rest Ratio /
// On Duty Guards used to be sticky too, but the alpha-tinted overlays
// of those 3 extra columns bled the scrolled content through during
// horizontal scroll — see screenshot 2026-05-06. They now scroll with
// the rest of the table; only Detachment stays anchored.
const LOCKED_LEFT = {
  detachment: 0,
}

// ---------- URL state ----------
function parseExpanded(raw: string | null): Set<GroupKey> {
  const s = new Set<GroupKey>()
  if (!raw) return s
  for (const part of raw.split(',')) {
    const k = part.trim()
    if (k === 'manpower' || k === 'relievers' || k === 'pending_out' || k === 'tags') s.add(k)
    // 'mddbdo' and 'lack_do' are non-collapsible; never expand state for them
  }
  return s
}

export type SortState = { key: keyof ClusterRow; dir: 'asc' | 'desc' } | null

// ---------- Main component ----------
export default function DemandTable(p: Props) {
  const { writeParams } = useUrlParams()

  const [expanded, setExpandedState] = useState<Set<GroupKey>>(
    () => new Set(p.initialExpanded),
  )
  const setExpanded = useCallback((next: Set<GroupKey>) => {
    setExpandedState(new Set(next))
    writeParams((sp) => {
      if (next.size === 0) sp.delete('expand')
      else sp.set('expand', Array.from(next).join(','))
    })
  }, [writeParams])
  const toggleGroup = useCallback((g: GroupKey) => {
    // Non-collapsible groups (e.g. MDDBDO) can't be toggled.
    const groupDef = GROUPS.find((x) => x.key === g)
    if (groupDef?.nonCollapsible) return
    const next = new Set(expanded)
    if (next.has(g)) next.delete(g)
    else next.add(g)
    setExpanded(next)
  }, [expanded, setExpanded])

  const [sort, setSort] = useState<SortState>(null)
  function toggleSort(key: keyof ClusterRow) {
    setSort((s) => {
      if (!s || s.key !== key) return { key, dir: 'asc' }
      if (s.dir === 'asc') return { key, dir: 'desc' }
      return null
    })
  }

  // Flatten visible columns: locked + per-group (collapsed=1 cell, expanded=N cells).
  // Non-collapsible groups always show their single `collapsed` cell.
  // Each row carries its parent group's bg config so body cells can render
  // with the matching column tint.
  type VisibleCell = { groupKey: GroupKey; cell: Cell; isLast: boolean; bg: Group['bg'] }
  const visibleCells: VisibleCell[] = useMemo(() => {
    const out: VisibleCell[] = []
    for (const g of GROUPS) {
      const isExpanded = !g.nonCollapsible && expanded.has(g.key)
      const cells = isExpanded ? g.expanded : [g.collapsed]
      cells.forEach((c, i) =>
        out.push({ groupKey: g.key, cell: c, isLast: i === cells.length - 1, bg: g.bg }),
      )
    }
    return out
  }, [expanded])

  const ncrGrouped = useMemo(
    () => groupAndSort(p.ncrRows, sort, p.citiesByDetachmentId, 'NCR'),
    [p.ncrRows, sort, p.citiesByDetachmentId],
  )
  const luzonGrouped = useMemo(
    () => groupAndSort(p.luzonRows, sort, p.citiesByDetachmentId, 'Luzon'),
    [p.luzonRows, sort, p.citiesByDetachmentId],
  )
  const visayasGrouped = useMemo(
    () => groupAndSort(p.visayasRows, sort, p.citiesByDetachmentId, 'Visayas'),
    [p.visayasRows, sort, p.citiesByDetachmentId],
  )
  const mindanaoGrouped = useMemo(
    () => groupAndSort(p.mindanaoRows, sort, p.citiesByDetachmentId, 'Mindanao'),
    [p.mindanaoRows, sort, p.citiesByDetachmentId],
  )

  const numCols = 4 + visibleCells.length // 4 locked + visible group cells

  // Collapse/expand state, persisted PER USER in localStorage (keyed by user id)
  // so each user's view is remembered on their device. Loaded after mount so the
  // SSR markup stays stable (no hydration mismatch).
  //  - collapsedSections: which area sections (NCR/Luzon/Visayas/Mindanao) are folded
  //  - expandedClusters: which multi-store cluster rows are expanded to member detachments
  const sectionsKey = `ew-demand-collapsed-sections:${p.userId}`
  const clustersKey = `ew-demand-expanded-clusters:${p.userId}`
  const hiddenKey = `ew-demand-hidden-rows:${p.userId}`
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set())
  const [expandedClusters, setExpandedClusters] = useState<Set<string>>(new Set())
  // Individually hidden rows (declutter). Hiding never affects subtotals — it's
  // purely a per-user view preference. Restore via "Show N hidden" per region.
  const [hiddenRows, setHiddenRows] = useState<Set<string>>(new Set())
  useEffect(() => {
    try {
      const s = localStorage.getItem(sectionsKey)
      if (s) setCollapsedSections(new Set(JSON.parse(s) as string[]))
      const c = localStorage.getItem(clustersKey)
      if (c) setExpandedClusters(new Set(JSON.parse(c) as string[]))
      const h = localStorage.getItem(hiddenKey)
      if (h) setHiddenRows(new Set(JSON.parse(h) as string[]))
    } catch { /* ignore malformed/absent storage */ }
  }, [sectionsKey, clustersKey, hiddenKey])
  const persist = (key: string, set: Set<string>) => {
    try { localStorage.setItem(key, JSON.stringify([...set])) } catch { /* ignore */ }
  }
  const hideRow = useCallback((key: string) => {
    setHiddenRows((prev) => {
      const next = new Set(prev)
      next.add(key)
      persist(hiddenKey, next)
      return next
    })
  }, [hiddenKey])
  const showAllRows = useCallback(() => {
    const next = new Set<string>()
    setHiddenRows(next)
    persist(hiddenKey, next)
  }, [hiddenKey])
  const showRegionRows = useCallback((keys: string[]) => {
    setHiddenRows((prev) => {
      const next = new Set(prev)
      for (const k of keys) next.delete(k)
      persist(hiddenKey, next)
      return next
    })
  }, [hiddenKey])
  const toggleSection = useCallback((title: string) => {
    setCollapsedSections((prev) => {
      const next = new Set(prev)
      if (next.has(title)) next.delete(title)
      else next.add(title)
      persist(sectionsKey, next)
      return next
    })
  }, [sectionsKey])
  const toggleCluster = useCallback((key: string) => {
    setExpandedClusters((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      persist(clustersKey, next)
      return next
    })
  }, [clustersKey])
  const setRegionStores = useCallback((keys: string[], expand: boolean) => {
    setExpandedClusters((prev) => {
      const next = new Set(prev)
      for (const k of keys) { if (expand) next.add(k); else next.delete(k) }
      persist(clustersKey, next)
      return next
    })
  }, [clustersKey])

  // Rows hidden on this computer that are still in today's data. Totals count them, so say so above the grid.
  const hiddenCount = [p.ncrRows, p.luzonRows, p.visayasRows, p.mindanaoRows]
    .flat()
    .filter((r) => hiddenRows.has(r.cluster.key)).length

  // Phone (below md): the cards; md and up: the grid. Hydrated, only one is mounted; the server render has both, each CSS-hidden at
  // the other width (useDemandLayout).
  const layout = useDemandLayout()

  return (
    <div className="space-y-4">
      <DemandLegend />
      {hiddenCount > 0 && (
        <Alert role="status" className="flex flex-wrap items-center gap-3 bg-info-bg text-info-fg">
          <Info aria-hidden="true" />
          <AlertDescription className="min-w-0 flex-1 break-words text-info-fg">
            {hiddenCount} {hiddenCount === 1 ? 'row' : 'rows'} hidden on this computer. Totals still count {hiddenCount === 1 ? 'it' : 'them'}.
          </AlertDescription>
          <Button type="button" variant="outline" className={TAP_MD} onClick={showAllRows}>Show all</Button>
        </Alert>
      )}
    {layout !== 'grid' && (
      <div className="md:hidden">
        <DemandCards
          regions={[
            { title: 'NCR', label: 'NCR', grouped: ncrGrouped, total: p.ncrTotal },
            { title: 'LUZON', label: 'Luzon', grouped: luzonGrouped, total: p.luzonTotal },
            { title: 'VISAYAS', label: 'Visayas', grouped: visayasGrouped, total: p.visayasTotal },
            { title: 'MINDANAO', label: 'Mindanao', grouped: mindanaoGrouped, total: p.mindanaoTotal },
          ]}
          grandTotal={p.grandTotal}
          groups={GROUPS}
          sort={sort}
          setSort={setSort}
          collapsedSections={collapsedSections}
          onToggleSection={toggleSection}
          expandedClusters={expandedClusters}
          onToggleCluster={toggleCluster}
          hiddenRows={hiddenRows}
          onHideRow={hideRow}
          onShowRegionRows={showRegionRows}
        />
      </div>
    )}
    {layout !== 'cards' && (
    <div className="hidden overflow-auto overscroll-contain border rounded-lg max-h-[calc(100dvh-12rem)] md:block">
      <table className="min-w-full text-xs">
        <Header
          expanded={expanded}
          toggleGroup={toggleGroup}
          sort={sort}
          toggleSort={toggleSort}
          headerTotal={p.grandTotal}
        />
        <Section
          title="NCR"
          label="NCR"
          grouped={ncrGrouped}
          visibleCells={visibleCells}
          numCols={numCols}
          collapsed={collapsedSections.has('NCR')}
          onToggle={() => toggleSection('NCR')}
          expandedClusters={expandedClusters}
          onToggleCluster={toggleCluster}
          onToggleRegionStores={setRegionStores}
          hiddenRows={hiddenRows}
          onHideRow={hideRow}
          onShowRegionRows={showRegionRows}
        />
        <TotalRow label="NCR Subtotal" total={p.ncrTotal} visibleCells={visibleCells} />
        <Section
          title="LUZON"
          label="Luzon"
          grouped={luzonGrouped}
          visibleCells={visibleCells}
          numCols={numCols}
          collapsed={collapsedSections.has('LUZON')}
          onToggle={() => toggleSection('LUZON')}
          expandedClusters={expandedClusters}
          onToggleCluster={toggleCluster}
          onToggleRegionStores={setRegionStores}
          hiddenRows={hiddenRows}
          onHideRow={hideRow}
          onShowRegionRows={showRegionRows}
        />
        <TotalRow label="Luzon Subtotal" total={p.luzonTotal} visibleCells={visibleCells} />
        <Section
          title="VISAYAS"
          label="Visayas"
          grouped={visayasGrouped}
          visibleCells={visibleCells}
          numCols={numCols}
          collapsed={collapsedSections.has('VISAYAS')}
          onToggle={() => toggleSection('VISAYAS')}
          expandedClusters={expandedClusters}
          onToggleCluster={toggleCluster}
          onToggleRegionStores={setRegionStores}
          hiddenRows={hiddenRows}
          onHideRow={hideRow}
          onShowRegionRows={showRegionRows}
        />
        <TotalRow label="Visayas Subtotal" total={p.visayasTotal} visibleCells={visibleCells} />
        <Section
          title="MINDANAO"
          label="Mindanao"
          grouped={mindanaoGrouped}
          visibleCells={visibleCells}
          numCols={numCols}
          collapsed={collapsedSections.has('MINDANAO')}
          onToggle={() => toggleSection('MINDANAO')}
          expandedClusters={expandedClusters}
          onToggleCluster={toggleCluster}
          onToggleRegionStores={setRegionStores}
          hiddenRows={hiddenRows}
          onHideRow={hideRow}
          onShowRegionRows={showRegionRows}
        />
        <TotalRow label="Mindanao Subtotal" total={p.mindanaoTotal} visibleCells={visibleCells} />
        <TotalRow label="Grand Total" total={p.grandTotal} visibleCells={visibleCells} bold />
      </table>
    </div>
    )}
    </div>
  )
}

// ---------- Header ----------
function Header({
  expanded,
  toggleGroup,
  sort,
  toggleSort,
  headerTotal,
}: {
  expanded: Set<GroupKey>
  toggleGroup: (g: GroupKey) => void
  sort: SortState
  toggleSort: (k: keyof ClusterRow) => void
  headerTotal: SectionTotal
}) {
  // Two-row header.
  // Row 1: 4 LOCKED cells (rowSpan=2) + per-group banner (colSpan = group's
  //        visible cell count). Banner is clickable to toggle the group.
  // Row 2: leaf labels (one cell per visible group cell).

  // Sortable header click target — only enabled on cells with a non-null sortKey.
  // Key is a unique composite (groupKey + cell index) since multiple groups have
  // a "Total" leaf and React requires unique sibling keys. The cell's parent
  // group bg tints both the sub-header and (later) the body cells so each
  // column visually clusters with its group.
  const sortHeader = (cell: Cell, uniqueKey: string, bg: Group['bg'], extra?: string) => {
    const k = cell.sortKey
    const isSorted = k && sort && sort.key === k
    const arrow = isSorted ? (sort!.dir === 'asc' ? ' ↑' : ' ↓') : ''
    return (
      // tap-ok: a sortable sub-header of the dense demand grid — min-height does
      // not apply to a table-cell, and an h-11 floor would double a two-row
      // sticky header 20 columns wide. See the note at the top of this file.
      <th
        key={uniqueKey}
        scope="col"
        aria-sort={isSorted ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : (k ? 'none' : undefined)}
        onClick={k ? () => toggleSort(k) : undefined}
        title={cell.headerTooltip?.(headerTotal)}
        className={[
          'px-2 py-1.5 font-semibold whitespace-nowrap text-xs tracking-wide',
          'border-r-2 border-foreground/20', // every column gets a visible right border
          bg.subHeader,
          cell.align === 'right' ? 'text-right'
            : cell.align === 'center' ? 'text-center'
            : 'text-left',
          k ? 'cursor-pointer select-none' : '',
          extra ?? '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {cell.shortLabel ?? cell.label}{arrow}
        {cell.headerTooltip && (
          // tap-ok: inside a sortable header of the dense grid, same reason as the header above.
          <Popover>
            <PopoverTrigger
              aria-label={`${cell.label} breakdown`}
              onClick={(e) => e.stopPropagation()}
              className="ml-1 inline-flex align-middle text-muted-foreground hover:text-foreground"
            >
              <Info className="size-3.5" aria-hidden="true" />
            </PopoverTrigger>
            {/* Portalled content still bubbles React clicks to the <th>, which would sort the column. */}
            <PopoverContent className="whitespace-pre-line text-xs" onClick={(e) => e.stopPropagation()}>
              {cell.headerTooltip(headerTotal)}
            </PopoverContent>
          </Popover>
        )}
      </th>
    )
  }

  const row1: React.ReactNode[] = []
  const row2: React.ReactNode[] = []

  // Header rowSpan=2 cells for the four left columns. Only Detachment is
  // sticky-left; City / Work-Rest Ratio / On Duty Guards scroll horizontally
  // with the rest of the table. The Detachment column casts a subtle shadow
  // when content scrolls beneath.
  const onDutySorted = sort?.key === 'on_duty_count'
  const baseHeaderCls = 'bg-emerald-100 px-2 py-2 font-semibold text-emerald-950 whitespace-nowrap text-xs text-center border-r-2 border-foreground/20'
  const stickyDetachmentHeaderCls = `sticky z-30 ${baseHeaderCls} shadow-[2px_0_4px_-2px_rgba(15,23,42,0.12)]`
  row1.push(
    <th key="lk-det" rowSpan={2} scope="col" style={{ left: LOCKED_LEFT.detachment }}
      className={`${stickyDetachmentHeaderCls} left-0 w-48 min-w-[12rem]`}>
      Detachment
    </th>,
    <th key="lk-city" rowSpan={2} scope="col"
      className={`${baseHeaderCls} w-24 min-w-[6rem]`}>
      City
    </th>,
    <th key="lk-ratio" rowSpan={2} scope="col"
      className={`${baseHeaderCls} w-24 min-w-[6rem] whitespace-pre-line leading-tight`}>
      {'Work-Rest\nRatio'}
    </th>,
    // tap-ok: the same dense-grid sticky header, in its locked-column half.
    <th key="lk-onduty" rowSpan={2} scope="col"
      aria-sort={onDutySorted ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
      onClick={() => toggleSort('on_duty_count')}
      className={[
        baseHeaderCls,
        'w-22 min-w-[5.5rem] cursor-pointer hover:bg-emerald-200 select-none whitespace-pre-line leading-tight',
      ].join(' ')}>
      {'On Duty\nGuards'}{onDutySorted ? (sort.dir === 'asc' ? ' ↑' : ' ↓') : ''}
    </th>,
  )

  // Per-group banner + leaf cells.
  // Non-collapsible groups (LACK/DO, MDDBDO) render as a single rowSpan=2 cell
  // — same pattern as the locked-left columns — so the banner doubles as the
  // sortable, tooltip-bearing column header. Collapsible groups split their
  // banner (row 1) from their sub-headers (row 2) and the banner clicks
  // toggle expansion.
  for (const g of GROUPS) {
    if (g.nonCollapsible) {
      const cell = g.collapsed
      const isSorted = cell.sortKey && sort && sort.key === cell.sortKey
      const arrow = isSorted ? (sort!.dir === 'asc' ? ' ↑' : ' ↓') : ''
      row1.push(
        // tap-ok: the same dense-grid sticky header, group-banner half.
        <th
          key={`g-${g.key}`}
          rowSpan={2}
          scope="col"
          aria-sort={isSorted ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
          onClick={cell.sortKey ? () => toggleSort(cell.sortKey as keyof ClusterRow) : undefined}
          className={[
            'px-2 py-2 font-semibold text-center select-none align-middle',
            'whitespace-pre-line leading-tight border-b border-r-2 border-foreground/20',
            g.bg.banner,
            cell.sortKey ? 'cursor-pointer' : '',
          ].join(' ')}
        >
          {g.label}{arrow}
        </th>,
      )
      continue
    }
    const isExpanded = expanded.has(g.key)
    const cells = isExpanded ? g.expanded : [g.collapsed]
    row1.push(
      <th
        key={`g-${g.key}`}
        colSpan={cells.length}
        scope="colgroup"
        className={[
          'p-0 font-semibold text-center select-none',
          'whitespace-pre-line leading-tight border-b border-r-2 border-foreground/20',
          g.bg.banner,
        ].join(' ')}
      >
        {/* A real button, so Tab/Enter/Space reach the groups that hold the per-site split and the Exp.201 info button (#2678). */}
        {/* tap-ok: the same dense-grid sticky header, expand/collapse-group half. */}
        <button
          type="button"
          onClick={() => toggleGroup(g.key)}
          aria-expanded={isExpanded}
          className="w-full cursor-pointer whitespace-pre-line px-2 py-2 font-semibold leading-tight"
          title={isExpanded ? 'Click to collapse' : 'Click to expand'}
        >
          {g.label} {isExpanded ? '▾' : '▸'}
        </button>
      </th>,
    )
    cells.forEach((c, i) => {
      const isLast = i === cells.length - 1
      row2.push(sortHeader(c, `${g.key}-${i}`, g.bg, isLast ? 'border-r-2 border-foreground/20' : ''))
    })
  }

  return (
    <thead className="bg-muted sticky top-0 z-20">
      <tr>{row1}</tr>
      <tr>{row2}</tr>
    </thead>
  )
}

// ---------- Section / rows ----------
export type GroupedRow = { row: ClusterRow; cityRowSpan: number | null; cityLabel: string }

function cityForRow(row: ClusterRow, citiesByDetachmentId: Record<string, string>): string {
  const firstId = row.cluster.detachmentIds[0]
  if (!firstId) return ''
  return citiesByDetachmentId[firstId] ?? ''
}

function groupAndSort(
  rows: ClusterRow[],
  sort: SortState,
  citiesByDetachmentId: Record<string, string>,
  section: DemandSection,
): GroupedRow[] {
  const buckets = new Map<string, ClusterRow[]>()
  for (const r of rows) {
    const city = cityForRow(r, citiesByDetachmentId)
    const list = buckets.get(city)
    if (list) list.push(r)
    else buckets.set(city, [r])
  }
  const sortedCityKeys = [...buckets.keys()].sort((a, b) => {
    const ra = cityRank(section, a)
    const rb = cityRank(section, b)
    if (ra !== rb) return ra - rb
    return a.localeCompare(b)
  })
  const out: GroupedRow[] = []
  for (const city of sortedCityKeys) {
    const groupRows = buckets.get(city) ?? []
    const sorted = applySort(groupRows, sort)
    if (!sort) sorted.sort((a, b) => a.cluster.label.localeCompare(b.cluster.label))
    sorted.forEach((row, i) => {
      out.push({
        row,
        cityRowSpan: i === 0 ? sorted.length : null,
        cityLabel: city || '—',
      })
    })
  }
  return out
}

function applySort(rows: ClusterRow[], sort: SortState): ClusterRow[] {
  if (!sort) return [...rows]
  const k = sort.key
  return [...rows].sort((a, b) => {
    const av = a[k] as unknown as number | string | null
    const bv = b[k] as unknown as number | string | null
    if (av === null && bv === null) return 0
    if (av === null) return 1
    if (bv === null) return -1
    if (av === bv) return 0
    const cmp = av < bv ? -1 : 1
    return sort.dir === 'asc' ? cmp : -cmp
  })
}

// Type shared by Section/Row/TotalRow — each visible column carries its
// parent group's bg config so body cells render with the matching tint.
type VisibleCellProp = { groupKey: GroupKey; cell: Cell; isLast: boolean; bg: Group['bg'] }

function Section({
  title,
  label,
  grouped,
  visibleCells,
  numCols,
  collapsed,
  onToggle,
  expandedClusters,
  onToggleCluster,
  onToggleRegionStores,
  hiddenRows,
  onHideRow,
  onShowRegionRows,
}: {
  /** The saved-state key (also the old upper-case name), never shown. */
  title: string
  label: string
  grouped: GroupedRow[]
  visibleCells: VisibleCellProp[]
  numCols: number
  collapsed: boolean
  onToggle: () => void
  expandedClusters: Set<string>
  onToggleCluster: (key: string) => void
  onToggleRegionStores: (keys: string[], expand: boolean) => void
  hiddenRows: Set<string>
  onHideRow: (key: string) => void
  onShowRegionRows: (keys: string[]) => void
}) {
  // Cluster keys in this region that have a multi-store member breakdown.
  const expandableKeys = grouped
    .filter((g) => (g.row.memberRows?.length ?? 0) > 0)
    .map((g) => g.row.cluster.key)
  const anyExpanded = expandableKeys.some((k) => expandedClusters.has(k))
  // Rows hidden in this region (for the "Show N hidden" restore control).
  const hiddenInRegion = grouped
    .map((g) => g.row.cluster.key)
    .filter((k) => hiddenRows.has(k))

  // Rebuild city groups from the cityRowSpan markers (first row of each city
  // carries a non-null cityRowSpan), so we can recompute the City cell's
  // rowSpan to include any expanded member rows.
  type CityGrp = { label: string; items: GroupedRow[] }
  const cityGrps: CityGrp[] = []
  for (const g of grouped) {
    if (g.cityRowSpan !== null || cityGrps.length === 0) {
      cityGrps.push({ label: g.cityLabel, items: [g] })
    } else {
      cityGrps[cityGrps.length - 1].items.push(g)
    }
  }

  return (
    <tbody>
      <tr className="bg-muted border-y-2 border-foreground/35">
        <td colSpan={numCols} className="p-0">
          <div className="sticky left-0 flex items-center gap-2 bg-muted pr-3">
            <button
              type="button"
              onClick={onToggle}
              aria-expanded={!collapsed}
              className={cn(
                TAP_MD,
                'flex items-center gap-1.5 px-3 py-2 text-left font-bold text-foreground text-xs hover:bg-foreground/10 transition-colors',
              )}
            >
              <svg className={`h-3 w-3 flex-shrink-0 transition-transform ${collapsed ? '' : 'rotate-90'}`} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                <path fillRule="evenodd" d="M7.293 4.293a1 1 0 0 1 1.414 0l5 5a1 1 0 0 1 0 1.414l-5 5a1 1 0 0 1-1.414-1.414L11.586 10 7.293 5.707a1 1 0 0 1 0-1.414z" clipRule="evenodd" />
              </svg>
              {label}
              <span className="text-muted-foreground font-medium">({grouped.length})</span>
            </button>
            {!collapsed && expandableKeys.length > 0 && (
              <button
                type="button"
                onClick={() => onToggleRegionStores(expandableKeys, !anyExpanded)}
                className={cn(
                  TAP_MD,
                  'inline-flex items-center text-xs font-semibold rounded border bg-card px-2 py-1 text-foreground hover:bg-muted transition-colors whitespace-nowrap',
                )}
                title={anyExpanded ? 'Collapse every multi-store row in this area' : 'Expand every multi-store row in this area'}
              >
                {anyExpanded ? 'Collapse stores' : 'Expand stores'}
              </button>
            )}
            {!collapsed && hiddenInRegion.length > 0 && (
              <button
                type="button"
                onClick={() => onShowRegionRows(hiddenInRegion)}
                className={cn(
                  TAP_MD,
                  'inline-flex items-center text-xs font-semibold rounded border border-warning-border bg-warning-surface px-2 py-1 text-warning-fg hover:bg-warning-bg transition-colors whitespace-nowrap',
                )}
                title="Restore rows hidden in this area"
              >
                Show {hiddenInRegion.length} hidden
              </button>
            )}
          </div>
        </td>
      </tr>
      {!collapsed && cityGrps.map((cg, cgIdx) => {
        // City cell must span every rendered row in the city — cluster rows PLUS
        // any expanded member rows — or the freeze-pane columns misalign.
        const totalRendered = cg.items.reduce((n, gr) => {
          if (hiddenRows.has(gr.row.cluster.key)) return n
          const exp = expandedClusters.has(gr.row.cluster.key) && (gr.row.memberRows?.length ?? 0) > 0
          return n + 1 + (exp ? gr.row.memberRows!.length : 0)
        }, 0)
        if (totalRendered === 0) return null
        const trs: React.ReactNode[] = []
        cg.items.forEach((gr, idx) => {
          if (hiddenRows.has(gr.row.cluster.key)) return
          const expandable = (gr.row.memberRows?.length ?? 0) > 0
          const expanded = expandable && expandedClusters.has(gr.row.cluster.key)
          trs.push(
            <Row
              key={gr.row.cluster.key}
              row={gr.row}
              rowIdx={idx}
              cityCell={trs.length === 0 ? { label: cg.label, rowSpan: totalRendered } : null}
              visibleCells={visibleCells}
              expandable={expandable}
              expanded={expanded}
              onToggle={() => onToggleCluster(gr.row.cluster.key)}
              onHide={() => onHideRow(gr.row.cluster.key)}
            />,
          )
          if (expanded && gr.row.memberRows) {
            gr.row.memberRows.forEach((mr, mi) => {
              trs.push(
                <Row
                  key={`${gr.row.cluster.key}::m${mi}`}
                  row={mr}
                  rowIdx={idx}
                  cityCell={null}
                  visibleCells={visibleCells}
                  isMember
                />,
              )
            })
          }
        })
        return <Fragment key={`${cg.label}-${cgIdx}`}>{trs}</Fragment>
      })}
    </tbody>
  )
}

function Row({
  row,
  rowIdx,
  cityCell,
  visibleCells,
  expandable,
  expanded,
  onToggle,
  onHide,
  isMember,
}: {
  row: ClusterRow
  rowIdx: number
  cityCell: { label: string; rowSpan: number } | null
  visibleCells: VisibleCellProp[]
  expandable?: boolean
  expanded?: boolean
  onToggle?: () => void
  onHide?: () => void
  isMember?: boolean
}) {
  const isAlt = rowIdx % 2 === 1
  // Detachment is sticky-left, so its bg MUST be fully opaque (no alpha) or
  // scrolled content bleeds through. Member sub-rows get a distinct muted tint
  // so they read as nested under their cluster.
  const stickyDetBg = isMember ? 'bg-muted' : isAlt ? 'bg-emerald-100' : 'bg-emerald-50'
  const rowBg = isMember ? 'bg-muted/60' : isAlt ? 'bg-emerald-50/60' : ''
  return (
    <tr
      className={`group h-9 border-t ${rowBg} hover:!bg-accent transition-colors tabular-nums`}
    >
      {/* Detachment — sticky-left, always visible. Solid bg so it covers
          scrolled content underneath. Multi-store cluster rows get an expand
          chevron; member sub-rows are indented. */}
      <td
        style={{ left: LOCKED_LEFT.detachment }}
        className={[
          `sticky z-10 ${stickyDetBg} group-hover:bg-accent`,
          'px-3 py-1.5 w-48 min-w-[12rem] border-r-2 border-foreground/20 transition-colors',
          'shadow-[2px_0_4px_-2px_rgba(15,23,42,0.12)]',
        ].join(' ')}
      >
        <div className={`flex items-center gap-1 ${isMember ? 'pl-5' : ''}`}>
          {expandable && (
            // tap-ok: inside the Detachment cell of a DATA row — the row's height
            // is the tallest of its twenty-odd sibling cells, so a floor here
            // grows every one of several hundred rows. Top-of-file note.
            <button
              type="button"
              onClick={onToggle}
              aria-expanded={expanded}
              aria-label={expanded ? 'Collapse member stores' : 'Expand member stores'}
              className="-ml-1 flex-shrink-0 p-0.5 text-muted-foreground hover:text-foreground"
            >
              <svg className={`h-3 w-3 transition-transform ${expanded ? 'rotate-90' : ''}`} viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                <path fillRule="evenodd" d="M7.293 4.293a1 1 0 0 1 1.414 0l5 5a1 1 0 0 1 0 1.414l-5 5a1 1 0 0 1-1.414-1.414L11.586 10 7.293 5.707a1 1 0 0 1 0-1.414z" clipRule="evenodd" />
              </svg>
            </button>
          )}
          {row.cluster.detachmentIds.length > 0 ? (
            // tap-ok: the row label in the same dense data row, and an anchor
            // that fills its 12rem cell already — widening is what it has, and
            // 44px of height would grow the row. Top-of-file note.
            <Link
              href={`/dashboard/supervisors-portal/roster?dets=${row.cluster.detachmentIds.join(',')}`}
              className={`flex-1 min-w-0 no-underline hover:text-link hover:underline cursor-pointer ${isMember ? 'text-foreground' : 'font-medium text-foreground'}`}
            >
              {row.cluster.label}
            </Link>
          ) : (
            <span className={`flex-1 min-w-0 ${isMember ? 'text-foreground' : 'font-medium text-foreground'}`}>{row.cluster.label}</span>
          )}
          {onHide && !isMember && (
            // tap-ok: the third control in the same dense data row. Top-of-file note.
            <button
              type="button"
              onClick={onHide}
              aria-label="Hide this row"
              title="Hide this row"
              className="flex-shrink-0 ml-1 p-0.5 text-muted-foreground/50 hover:text-rose-600 transition-colors"
            >
              <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                <path fillRule="evenodd" d="M4.293 4.293a1 1 0 0 1 1.414 0L10 8.586l4.293-4.293a1 1 0 1 1 1.414 1.414L11.414 10l4.293 4.293a1 1 0 0 1-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 0 1-1.414-1.414L8.586 10 4.293 5.707a1 1 0 0 1 0-1.414z" clipRule="evenodd" />
              </svg>
            </button>
          )}
        </div>
      </td>
      {/* City — emitted on the first rendered row of each city group with a
          rowSpan covering every cluster + expanded member row in the city. */}
      {cityCell !== null && (
        <td
          rowSpan={cityCell.rowSpan}
          className="px-2 py-1.5 w-24 min-w-[6rem] align-middle text-center text-foreground text-xs border-r-2 border-foreground/20 transition-colors"
        >
          {cityCell.label}
        </td>
      )}
      {/* Work-Rest Ratio — scrolls horizontally. */}
      <td className="px-2 py-1.5 w-24 min-w-[6rem] text-center text-foreground border-r-2 border-foreground/20 transition-colors">
        {rowRatioLabel(row) ?? <span className="text-muted-foreground">—</span>}
      </td>
      {/* On Duty Guards — scrolls horizontally. */}
      <td className="px-2 py-1.5 w-22 min-w-[5.5rem] text-center font-semibold text-foreground border-r-2 border-foreground/20 transition-colors">
        {row.on_duty_count ?? <span className="text-muted-foreground">—</span>}
        {row.incoming_count > 0 && <IncomingNote count={row.incoming_count} />}
      </td>
      {/* Group cells with per-group column tinting + visible separators */}
      {visibleCells.map(({ cell, bg }, i) => (
        <td
          key={`v-${i}`}
          className={[
            'px-2 py-1.5 text-foreground transition-colors border-r-2 border-foreground/20',
            isAlt ? bg.bodyAlt : bg.body,
            cell.align === 'right' ? 'text-right'
              : cell.align === 'center' ? 'text-center'
              : 'text-left',
            cell.cellClass?.(row) ?? '',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          {cell.render(row)}
        </td>
      ))}
    </tr>
  )
}

function TotalRow({
  label,
  total,
  visibleCells,
  bold,
}: {
  label: string
  total: SectionTotal
  visibleCells: VisibleCellProp[]
  bold?: boolean
}) {
  // Total rows preserve column tinting but mix in a stronger band so they read
  // as a row-level summary. Only the Detachment cell is sticky-left; the
  // other three left cells scroll with the rest of the table.
  const lockedBg = bold ? 'bg-indigo-100' : 'bg-emerald-100'
  const rowText = bold ? 'font-bold text-indigo-950' : 'font-semibold text-foreground'
  const rowBorder = bold
    ? 'border-y-2 border-indigo-400'
    : 'border-y-2 border-foreground/35'
  return (
    <tbody>
      <tr className={`${rowText} ${rowBorder} tabular-nums`}>
        <td style={{ left: LOCKED_LEFT.detachment }}
          className={`sticky z-10 ${lockedBg} px-3 py-2 w-48 min-w-[12rem] text-xs border-r-2 border-foreground/20 shadow-[2px_0_4px_-2px_rgba(15,23,42,0.12)]`}>
          {label}
        </td>
        <td className={`${lockedBg} px-2 py-2 w-24 min-w-[6rem] border-r-2 border-foreground/20`}></td>
        <td className={`${lockedBg} px-2 py-2 w-24 min-w-[6rem] border-r-2 border-foreground/20`}></td>
        <td className={`${lockedBg} px-2 py-2 w-22 min-w-[5.5rem] text-center border-r-2 border-foreground/20`}>
          {total.on_duty_count}
          {total.incoming_count > 0 && <IncomingNote count={total.incoming_count} />}
        </td>
        {visibleCells.map(({ cell, bg }, i) => (
          <td
            key={`tv-${i}`}
            className={[
              'px-2 py-2',
              // Use the saturated banner tint for total rows so they pop
              // out against body cells.
              bold ? bg.banner.replace(/hover:[^\s]+/g, '') : bg.subHeader,
              cell.align === 'right' ? 'text-right'
              : cell.align === 'center' ? 'text-center'
              : 'text-left',
              'border-r-2 border-foreground/20',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {cell.renderTotal(total)}
          </td>
        ))}
      </tr>
    </tbody>
  )
}
