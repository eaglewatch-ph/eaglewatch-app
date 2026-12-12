'use client'

// Compliance tab client shell: filters (URL-synced), stat tiles, matrix,
// scorecards, CSV export, and the submission drawer.

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { ColumnDef } from '@/lib/dashboard/csv-export'
import {
  aggregateTiles, buildScorecards, cellAttributionLabel, cellPct, formatCreditedChecks, groupCellsByAssignment,
  NO_DAR_KEY,
} from '@/lib/post-inspections/compliance'
import { isCellDue, type DueClock } from '@/lib/post-inspections/coverage'
import type { ComplianceDashboard } from '@/lib/post-inspections/load-compliance'
import type { InspectionShift } from '@/lib/post-inspections/types'
import type { SaPeriod } from '@/lib/sa-payroll/periods'
import ComplianceMatrix from './ComplianceMatrix'
import Scorecards from './Scorecards'
import SubmissionDrawer, { type DrawerTarget } from './SubmissionDrawer'

export type ComplianceClientProps = {
  dashboard: ComplianceDashboard
  configs: { id: string; name: string; enabled: boolean }[]
  periods: SaPeriod[]
  selectedPeriodId: string | null
  range: { start: string; end: string }
  today: string
  /** Request instant (server clock) — with the round windows it decides which shifts have ended. */
  nowMs: number
  canEdit: boolean
  initialShift: InspectionShift | null
  initialSupervisor: string | null
  initialSubmissionId: string | null
}

type CsvRow = {
  date: string
  shift: InspectionShift
  area: string
  supervisor: string
  filed: number
  required: number
  pct: number | ''
}

// ListExportMenu's csv.columns is `{label, field}` (lib/dashboard/csv-export.ts
// ColumnDef), not `{key, label}`.
const CSV_COLUMNS: ColumnDef<CsvRow>[] = [
  { label: 'Date', field: 'date' },
  { label: 'Shift', field: 'shift' },
  { label: 'Area', field: 'area' },
  { label: 'Supervisor', field: 'supervisor' },
  { label: 'Filed', field: 'filed' },
  { label: 'Required', field: 'required' },
  { label: 'Compliance %', field: 'pct' },
]

export default function ComplianceClient({
  dashboard, configs, periods, selectedPeriodId, range, today, nowMs, canEdit,
  initialShift, initialSupervisor, initialSubmissionId,
}: ComplianceClientProps) {
  const safeRefresh = useSafeRefresh()
  const pathname = usePathname()
  const { readParams, writeParams } = useUrlParams()
  const [shift, setShift] = useState<InspectionShift | null>(initialShift)
  const [supervisor, setSupervisor] = useState<string | null>(initialSupervisor)
  const [drawer, setDrawer] = useState<DrawerTarget | null>(
    initialSubmissionId ? { kind: 'submission', submissionId: initialSubmissionId } : null,
  )

  // `det`/`period` change the server-loaded dashboard payload, so they need
  // a real Next navigation (router.replace re-runs the RSC page load).
  // `shift`/`sup`/`submission` are purely client-side view state (filtered
  // in-memory from `cells`, or drive the drawer) — but the page is
  // force-dynamic, so routing them through router.replace would re-run the
  // full server fetch on every toggle for no reason. Update the URL via the
  // History API instead (Next 14.2+ keeps useSearchParams in sync with
  // history.replaceState) so deep-linking still works without the round
  // trip.
  function setServerParam(key: string, value: string | null) {
    writeParams((sp) => {
      if (value) sp.set(key, value); else sp.delete(key)
    })
  }
  function setClientParam(key: string, value: string | null) {
    const params = readParams()
    if (value) params.set(key, value); else params.delete(key)
    window.history.replaceState(null, '', `${pathname}?${params.toString()}`)
  }
  // Switching detachments changes the server-loaded dashboard payload (like
  // `period`), but unlike `period`, the supervisor filter and open drawer are
  // scoped to the OLD detachment's data — a bare setServerParam('det', …)
  // leaves `sup`/`submission` in the URL and in live component state (no
  // remount happens; this is the same page), so detachment B's matrix opens
  // dimmed by detachment A's supervisor id, and A's drawer can float over B's
  // dashboard. Clear both, in the URL and in state, on every detachment
  // switch. `shift` is detachment-agnostic (DS/NS applies everywhere) so it
  // is deliberately left alone.
  function onDetachmentChange(newDet: string) {
    writeParams((sp) => {
      sp.set('det', newDet)
      sp.delete('sup')
      sp.delete('submission')
    })
    setSupervisor(null)
    setDrawer(null)
  }

  const { cells } = dashboard
  const shiftCells = useMemo(
    () => (shift ? cells.filter((c) => c.shift === shift) : cells), [cells, shift])
  // A cell counts only once its shift has ended (isCellDue); today's NS and a day shift still running are pending.
  const clock = useMemo<DueClock>(() => ({ nowMs, windows: dashboard.windows }), [nowMs, dashboard.windows])
  const tiles = useMemo(() => aggregateTiles(shiftCells, clock), [shiftCells, clock])
  const checks = formatCreditedChecks(tiles.totalCredited, tiles.totalRequired, tiles.totalFiled)
  const scorecards = useMemo(() => buildScorecards(shiftCells, clock), [shiftCells, clock])
  const rows = useMemo(() => groupCellsByAssignment(shiftCells), [shiftCells])
  const supervisors = useMemo(() => {
    const seen = new Map<string, string>()
    for (const c of cells) if (c.supervisor_employee_id) seen.set(c.supervisor_employee_id, c.supervisor_name ?? 'Unknown')
    return [...seen.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [cells])

  // Must match the matrix's dimming predicate (ComplianceMatrix.tsx) exactly
  // — the export is expected to reflect whatever's visibly highlighted on
  // screen, not the unfiltered period.
  const csvRows = useMemo<CsvRow[]>(() =>
    shiftCells.filter((c) => isCellDue(c, clock.nowMs, clock.windows)).filter((c) => {
      if (!supervisor) return true
      if (supervisor === NO_DAR_KEY) return !c.dar_filed || !c.supervisor_employee_id
      return c.supervisor_employee_id === supervisor
    }).map((c) => ({
      date: c.day, shift: c.shift, area: `${c.area_code} — ${c.area_name}`,
      supervisor: cellAttributionLabel(c),
      filed: c.filed, required: c.required,
      pct: cellPct(c.filed, c.required) ?? '',
    })), [shiftCells, clock, supervisor])

  const selectClass = cn('rounded-md border px-2 py-1.5 text-base md:text-sm bg-white', TAP_SELECT_MD)

  // PR8 PDF exports. Client Report = always the full period; Internal Ops
  // Record carries the live shift/supervisor filters. Offered whenever the
  // detachment can produce a non-empty report (enabled, or disabled with
  // auditable history) — never an empty-report link.
  const exportPdfBase =
    `/dashboard/admin/reports/post-inspections/compliance/export-pdf` +
    `?detachment=${dashboard.detachment.id}&from=${range.start}&to=${range.end}`
  const internalQs =
    (shift ? `&shift=${shift}` : '') +
    (supervisor ? `&supervisor=${encodeURIComponent(supervisor)}` : '')
  const pdfLinks = (dashboard.enabled || cells.length > 0)
    ? [
        { label: 'Client Report (PDF)', href: `${exportPdfBase}&variant=client` },
        { label: 'Internal Ops Record (PDF)', href: `${exportPdfBase}&variant=internal${internalQs}` },
      ]
    : undefined

  return (
    <div className="space-y-4">
      {!dashboard.enabled && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Post inspections are currently disabled for this detachment — history stays auditable.
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2">
        <select
          className={selectClass} value={dashboard.detachment.id}
          onChange={(e) => onDetachmentChange(e.target.value)} aria-label="Detachment"
        >
          {configs.map((c) => (
            <option key={c.id} value={c.id}>{c.name}{c.enabled ? '' : ' (disabled)'}</option>
          ))}
        </select>
        <select
          className={selectClass} value={selectedPeriodId ?? ''}
          onChange={(e) => setServerParam('period', e.target.value || null)} aria-label="Period"
        >
          {!selectedPeriodId && <option value="">{range.start} – {range.end}</option>}
          {periods.map((p) => (
            <option key={p.id} value={p.id}>{p.start_date} – {p.end_date}</option>
          ))}
        </select>
        <div className="flex rounded-md border p-0.5" role="group" aria-label="Shift filter">
          {([null, 'DS', 'NS'] as const).map((s) => (
            <button
              key={s ?? 'all'} type="button"
              className={cn(`rounded px-2.5 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${shift === s ? 'bg-gray-900 text-white' : 'text-gray-600 hover:bg-gray-100'}`, TAP_MD)}
              onClick={() => { setShift(s); setClientParam('shift', s) }}
              aria-pressed={shift === s}
            >
              {s ?? 'All'}
            </button>
          ))}
        </div>
        <select
          className={selectClass} value={supervisor ?? ''}
          onChange={(e) => { const v = e.target.value || null; setSupervisor(v); setClientParam('sup', v) }}
          aria-label="Supervisor"
        >
          <option value="">All supervisors</option>
          {supervisors.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          <option value={NO_DAR_KEY}>Unattributed</option>
        </select>
        <div className="ml-auto">
          <ListExportMenu
            label="Post Inspections Compliance"
            csv={{
              filename: `post-inspections-${dashboard.detachment.name}-${range.start}-${range.end}.csv`,
              columns: CSV_COLUMNS,
              rows: csvRows,
            }}
            pdfLinks={pdfLinks}
          />
        </div>
      </div>

      {/* Stat tiles */}
      <section className="grid grid-cols-2 gap-3 md:grid-cols-5" aria-label="Compliance summary">
        <Tile value={tiles.overallPct === null ? '—' : `${tiles.overallPct}%`} label="Overall compliance"
          tone={tiles.overallPct !== null && tiles.overallPct >= dashboard.targetPct ? 'ok' : 'warn'}
          hint={`target ${dashboard.targetPct}%`} />
        <Tile value={checks.text} label="Checks filed" tone="neutral"
          hint={checks.extra > 0 ? `period to date · +${checks.extra} extra (not scored)` : 'period to date'} />
        <Tile value={String(tiles.zeroAreaDays)} label="Zero-check area-days"
          tone={tiles.zeroAreaDays > 0 ? 'danger' : 'ok'} hint="required > 0, nothing filed" />
        <Tile value={`${dashboard.flaggedCounts.serious} · ${dashboard.flaggedCounts.warning}`}
          label="Flagged answers" tone={dashboard.flaggedCounts.serious > 0 ? 'danger' : 'neutral'}
          hint="serious · warning" />
        <Link href={`/dashboard/admin/reports/post-inspections?tab=findings&det=${dashboard.detachment.id}`} className={cn('block', TAP_MD)}>
          <Tile value={String(dashboard.openFindings)} label="Open findings"
            tone={dashboard.openFindings > 0 ? 'danger' : 'ok'} hint="needs review" />
        </Link>
      </section>

      <ComplianceMatrix
        rows={rows} today={today} clock={clock} supervisorFilter={supervisor}
        onCellClick={(assignmentId, day) => setDrawer({
          kind: 'cell', detachmentId: dashboard.detachment.id, assignmentId, day,
        })}
      />

      <Scorecards cards={scorecards} targetPct={dashboard.targetPct} supervisorFilter={supervisor} />

      <SubmissionDrawer
        target={drawer} canEdit={canEdit}
        onClose={() => { setDrawer(null); setClientParam('submission', null) }}
        onOpenSubmission={(id) => setClientParam('submission', id)}
        // SubmissionDrawer calls this after an ok resolve AND from its rejection catch (the status may have landed): the recovery repaint goes through the probe.
        onMutated={() => void safeRefresh()}
      />
    </div>
  )
}

function Tile({ value, label, hint, tone }: {
  value: string; label: string; hint?: string; tone: 'ok' | 'warn' | 'danger' | 'neutral'
}) {
  const tones = {
    ok: 'border-emerald-200 bg-emerald-50',
    warn: 'border-amber-200 bg-amber-50',
    danger: 'border-rose-200 bg-rose-50',
    neutral: 'border-gray-200 bg-white',
  } as const
  return (
    <div className={`rounded-lg border p-4 ${tones[tone]}`}>
      <div className="text-2xl font-semibold tabular-nums">{value}</div>
      <div className="mt-1 text-xs uppercase tracking-wide text-gray-600">{label}</div>
      {hint && <div className="mt-0.5 text-xs text-gray-500">{hint}</div>}
    </div>
  )
}
