'use client'

import { photoHref } from '@/lib/storage/media-href'
import { useState, useMemo, useTransition, useEffect, type ReactNode } from 'react'
import { justifyViolation, bulkJustifyAudit } from './actions'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { deriveAuditState, slaDeadline } from '@/lib/manhour/audits'
import { TYPE_LABELS, describeViolation } from '@/lib/manhour/violation-labels'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import type { AuditWithExtra, ViolationWithRelations, DarRow, BioRow } from './page'
import { TAP_MD, TAP_SM, TAP_ALWAYS } from '@/lib/ui/tap-target'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

// ── Violation-type severity (mirrors admin ReconcileQueue) ──────────────────
const SEVERITY: Record<string, 'red' | 'amber' | 'neutral'> = {
  no_time_in: 'red', no_time_out: 'red', wrong_io_setting: 'red',
  tardiness_mounting: 'amber', tardiness_duty: 'amber', undertime: 'amber',
  relief_late_arrival: 'amber', equitable_day_off_violation: 'amber',
  successive_do: 'neutral', workday_pattern: 'neutral', excessive_io: 'neutral',
}

const ALL_TYPES = Object.keys(TYPE_LABELS)

function severityClasses(severity: 'red' | 'amber' | 'neutral' | undefined, selected: boolean): string {
  if (selected) return 'bg-slate-800 text-white border-slate-800 hover:bg-slate-700'
  if (severity === 'red') return 'bg-rose-50 border-rose-200 text-rose-700 hover:bg-rose-100'
  if (severity === 'amber') return 'bg-amber-50 border-amber-200 text-amber-700 hover:bg-amber-100'
  return 'bg-white border-stone-300 text-stone-600 hover:bg-stone-50'
}

// ── Read-only DAR-vs-Biometric side-by-side panel ──────────────────────────

function DarSidePanel({ dar }: { dar: DarRow | null }) {
  return (
    <section className="rounded-lg border border-stone-200 p-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-stone-400 mb-3">
        DAR (supervisor sign-off)
      </h3>
      {dar ? (
        <dl className="text-sm space-y-1.5">
          <CompRow label="Status code" value={dar.status_code} />
          <CompRow label="Time in" value={dar.time_in ? formatPhtDateTime(new Date(dar.time_in), 'numeric') : '—'} />
          <CompRow label="Time out" value={dar.time_out ? formatPhtDateTime(new Date(dar.time_out), 'numeric') : '—'} />
          {dar.unmanned_reason && <CompRow label="Unmanned reason" value={dar.unmanned_reason} />}
          {dar.notes && (
            <div className="pt-1 text-stone-600 text-xs italic">{dar.notes}</div>
          )}
          {dar.photo_urls.length > 0 && (
            <div className="flex gap-2 flex-wrap pt-2">
              {dar.photo_urls.map((p) => photoHref(p)).filter((u): u is string => u !== null).map((u) => (
                <a key={u} href={u} target="_blank" rel="noreferrer" className={`block rounded overflow-hidden border border-stone-200 hover:opacity-80 ${TAP_ALWAYS}`}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={u} alt="DAR photo" className="object-cover w-[72px] h-[72px]" />
                </a>
              ))}
            </div>
          )}
        </dl>
      ) : (
        <p className="text-sm text-stone-400">No DAR row for this guard/date/shift.</p>
      )}
    </section>
  )
}

function BioSidePanel({ bio }: { bio: BioRow | null }) {
  return (
    <section className="rounded-lg border border-stone-200 p-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-stone-400 mb-3">
        Biometric (deduped event)
      </h3>
      {bio ? (
        <dl className="text-sm space-y-1.5">
          <CompRow label="Event type" value={bio.event_type} />
          <CompRow label="In at" value={bio.in_at ? formatPhtDateTime(new Date(bio.in_at), 'numeric') : '—'} />
          <CompRow label="Out at" value={bio.out_at ? formatPhtDateTime(new Date(bio.out_at), 'numeric') : '—'} />
          <CompRow label="Cluster in" value={String(bio.cluster_size_in)} />
          <CompRow label="Cluster out" value={String(bio.cluster_size_out)} />
        </dl>
      ) : (
        <p className="text-sm text-stone-400">No scan event for this guard/date/shift.</p>
      )}
    </section>
  )
}

function CompRow({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="inline text-stone-500">{label}: </dt>
      <dd className="inline font-medium">{value}</dd>
    </div>
  )
}

// ── Single violation row inside an audit ─────────────────────────────────

function ViolationRow({
  violation,
  darByKey,
  bioByKey,
  isReadOnly,
}: {
  violation: ViolationWithRelations
  darByKey: Record<string, DarRow>
  bioByKey: Record<string, BioRow>
  isReadOnly: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const [justifyText, setJustifyText] = useState('')
  const [result, setResult] = useState<{ ok: true } | { ok: false; error: string } | null>(null)
  const [isPending, startTransition] = useTransition()

  const state = deriveAuditState(violation)
  const lookupKey = `${violation.guard_id}|${violation.work_date}|${violation.shift}`
  const dar = darByKey[lookupKey] ?? null
  const bio = bioByKey[lookupKey] ?? null

  const severity = SEVERITY[violation.violation_type]

  function handleJustify() {
    const text = justifyText.trim()
    if (!text) return
    startTransition(async () => {
      const res = await justifyViolation(violation.id, text)
      if ('error' in res && res.error === 'rate_limit_exceeded') {
        setResult({ ok: false, error: 'Too many requests — please wait a moment.' })
      } else {
        const narrowed = res as { ok: true } | { ok: false; error: string }
        setResult(narrowed)
        if (narrowed.ok) {
          setJustifyText('')
          setExpanded(false)
        }
      }
    })
  }

  const typeBadgeCls = severity === 'red'
    ? 'bg-rose-50 border-rose-200 text-rose-700'
    : severity === 'amber'
      ? 'bg-amber-50 border-amber-200 text-amber-700'
      : 'bg-stone-100 border-stone-200 text-stone-600'

  const stateBadgeCls =
    state === 'awaiting_supervisor'
      ? 'bg-amber-100 border-amber-200 text-amber-700'
      : state === 'responded'
        ? 'bg-emerald-100 border-emerald-200 text-emerald-700'
        : 'bg-stone-100 border-stone-200 text-stone-500'

  const stateLabel =
    state === 'awaiting_supervisor' ? 'Awaiting' :
    state === 'responded' ? 'Responded' : 'Dispositioned'

  return (
    <div className="border border-stone-200 rounded-lg overflow-hidden">
      {/* One-line scannable row */}
      <button
        type="button"
        aria-expanded={expanded}
        className={`w-full flex items-center gap-2 px-3 py-2.5 text-left hover:bg-stone-50 transition-colors ${TAP_ALWAYS}`}
        onClick={() => setExpanded((v) => !v)}
      >
        {/* Guard name + code */}
        <span className="flex-1 min-w-0">
          <span className="text-sm font-medium truncate block sm:inline">
            {violation.employee_name ?? '(unknown)'}
            {violation.employee_code ? (
              <span className="ml-1 text-stone-400 font-normal">· {violation.employee_code}</span>
            ) : null}
          </span>
          <span className="ml-2 text-xs text-stone-500">
            {violation.work_date} · {violation.shift}
          </span>
          {Object.keys(violation.violation_data ?? {}).length > 0 && (
            <span className="ml-2 text-[10px] text-stone-400 hidden sm:inline">
              {describeViolation(violation.violation_type, violation.violation_data)}
            </span>
          )}
        </span>

        {/* Type badge (severity-tinted) */}
        <span className={`hidden sm:inline-flex px-1.5 py-0.5 rounded text-[10px] font-semibold border ${typeBadgeCls} shrink-0`}>
          {TYPE_LABELS[violation.violation_type] ?? violation.violation_type}
        </span>

        {/* Payroll period code badge */}
        {violation.payrollPeriodCode && (
          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-50 border border-blue-200 text-blue-700 shrink-0">
            {violation.payrollPeriodCode}
          </span>
        )}

        {/* State badge */}
        <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border shrink-0 ${stateBadgeCls}`}>
          {stateLabel}
        </span>

        <span className="text-stone-400 text-xs shrink-0">{expanded ? '▲' : '▼'}</span>
      </button>

      {expanded && (
        <div className="border-t border-stone-100 p-3 space-y-3">
          {/* Type on mobile (hidden in the header above) */}
          <div className="flex flex-wrap gap-1.5 sm:hidden">
            <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${typeBadgeCls}`}>
              {TYPE_LABELS[violation.violation_type] ?? violation.violation_type}
            </span>
            {violation.payrollPeriodCode && (
              <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-blue-50 border border-blue-200 text-blue-700">
                Period {violation.payrollPeriodCode}
              </span>
            )}
          </div>
          {violation.payrollPeriodStart && violation.payrollPeriodEnd && (
            <p className="text-xs text-stone-500">
              Payroll period {violation.payrollPeriodCode}: {violation.payrollPeriodStart} – {violation.payrollPeriodEnd}
            </p>
          )}
          {/* Evidence detail (mobile) */}
          {Object.keys(violation.violation_data ?? {}).length > 0 && (
            <p className="text-[11px] text-stone-500 sm:hidden">{describeViolation(violation.violation_type, violation.violation_data)}</p>
          )}

          {/* DAR-vs-Biometric comparison (read-only) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <DarSidePanel dar={dar} />
            <BioSidePanel bio={bio} />
          </div>

          {/* Existing supervisor response */}
          {violation.supervisor_response && (
            <div className="rounded-lg bg-emerald-50 border border-emerald-200 p-3 text-sm">
              <div className="text-xs font-semibold text-emerald-700 mb-1">Your justification</div>
              <p className="text-emerald-900">{violation.supervisor_response}</p>
              {violation.supervisor_responded_at && (
                <p className="text-xs text-emerald-600 mt-1">
                  Recorded <PhtDateTime value={new Date(violation.supervisor_responded_at)} preset="numeric" />
                </p>
              )}
            </div>
          )}

          {/* Justify form (awaiting_supervisor only, not read-only) */}
          {!isReadOnly && state === 'awaiting_supervisor' && (
            <div className="space-y-2">
              <Label htmlFor={`justify-${violation.id}`} className="text-xs font-semibold text-stone-600">
                Justify this discrepancy
              </Label>
              <Textarea
                id={`justify-${violation.id}`}
                value={justifyText}
                onChange={(e) => setJustifyText(e.target.value)}
                placeholder="Explain why the biometric record differs from the DAR (e.g., guard was deployed elsewhere, machine error)…"
                className="resize-none"
                disabled={isPending}
              />
              {result && !result.ok && (
                <p className="text-xs text-rose-700">{(result as { ok: false; error: string }).error}</p>
              )}
              {result && result.ok && (
                <p className="text-xs text-emerald-700">Justification recorded.</p>
              )}
              <Button
                type="button"
                size="sm"
                className={TAP_ALWAYS}
                onClick={handleJustify}
                disabled={isPending || !justifyText.trim()}
              >
                {isPending ? 'Saving…' : 'Submit Justification'}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ── Audit card ─────────────────────────────────────────────────────────────

function AuditCard({
  audit,
  isReadOnly,
  filteredViolations,
}: {
  audit: AuditWithExtra
  isReadOnly: boolean
  /** The currently-filtered subset of violations to render (respects global filters). */
  filteredViolations: ViolationWithRelations[]
}) {
  const [expanded, setExpanded] = useState(false)
  const [bulkText, setBulkText] = useState('')
  const [bulkResult, setBulkResult] = useState<{ ok: true } | { ok: false; error: string } | null>(null)
  const [isBulkPending, startBulkTransition] = useTransition()
  const [showAll, setShowAll] = useState(false)
  // Relative SLA time is computed post-mount only — calling Date.now() during render
  // would diverge between the server and client render and break hydration (which in
  // turn regenerates Radix useId values, mismatching the whole client subtree).
  const [nowMs, setNowMs] = useState<number | null>(null)
  useEffect(() => { setNowMs(Date.now()) }, [])

  const ROW_CAP = 50

  // "Justify all" operates only on the currently-filtered awaiting rows.
  const filteredAwaitingIds = filteredViolations
    .filter((v) => deriveAuditState(v) === 'awaiting_supervisor')
    .map((v) => v.id)

  function handleBulkJustify() {
    const text = bulkText.trim()
    if (!text || filteredAwaitingIds.length === 0) return
    startBulkTransition(async () => {
      const res = await bulkJustifyAudit(filteredAwaitingIds, text)
      if ('error' in res && res.error === 'rate_limit_exceeded') {
        setBulkResult({ ok: false, error: 'Too many requests — please wait a moment.' })
      } else {
        const narrowed = res as { ok: true } | { ok: false; error: string }
        setBulkResult(narrowed)
        if (narrowed.ok) setBulkText('')
      }
    })
  }

  const deadline = audit.reconciledAt
    ? slaDeadline(audit.reconciledAt, audit.slaHours)
    : null
  const hoursLeft = deadline && nowMs != null
    ? Math.round((new Date(deadline).getTime() - nowMs) / 3_600_000)
    : null

  const slaBadge = !audit.reconciledAt ? null : audit.isOverdue ? (
    <Badge className="bg-rose-100 text-rose-700 border-rose-200 text-[10px]" variant="outline">
      SLA overdue
    </Badge>
  ) : hoursLeft !== null && hoursLeft <= 24 ? (
    <Badge className="bg-amber-100 text-amber-700 border-amber-200 text-[10px]" variant="outline">
      {hoursLeft}h left
    </Badge>
  ) : hoursLeft !== null ? (
    <Badge className="bg-stone-100 text-stone-500 border-stone-200 text-[10px]" variant="outline">
      {hoursLeft}h left
    </Badge>
  ) : null

  const visibleViolations = showAll ? filteredViolations : filteredViolations.slice(0, ROW_CAP)
  const hiddenCount = filteredViolations.length - visibleViolations.length

  return (
    <div data-testid="audit-card" className="bg-white border border-stone-200 rounded-xl overflow-hidden">
      {/* Audit header */}
      <button
        type="button"
        aria-expanded={expanded}
        className={`w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-stone-50 transition-colors ${TAP_ALWAYS}`}
        onClick={() => setExpanded((v) => !v)}
      >
        <div className="flex-1 min-w-0">
          {/* Primary: detachment name */}
          {/* Wraps (never truncates): a phone has no hover, so the full site name must be readable. */}
          <div data-testid="audit-card-site" className="font-semibold text-sm break-words" title={audit.detachmentName ?? audit.detachmentId}>
            {audit.detachmentName ?? audit.detachmentId}
          </div>
          {/* Secondary: batch label + payroll periods + dates */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5">
            {audit.batchLabel && (
              <span className="text-xs text-stone-500 font-medium">{audit.batchLabel}</span>
            )}
            {audit.payrollPeriodCodes.length > 0 && (
              <span className="text-xs text-stone-500">
                Period{audit.payrollPeriodCodes.length > 1 ? 's' : ''}{' '}
                <span className="font-medium text-stone-700">
                  {audit.payrollPeriodCodes.join(', ')}
                </span>
              </span>
            )}
            {audit.payrollPeriodStart && audit.payrollPeriodEnd && (
              <span className="text-xs text-stone-400">
                ({audit.payrollPeriodStart} – {audit.payrollPeriodEnd})
              </span>
            )}
          </div>
          {/* Tertiary: biometric batch scan period */}
          <div className="text-xs text-stone-400 mt-0.5">
            Scan period: {audit.periodStart} – {audit.periodEnd}
            {audit.reconciledAt && (
              <> · Reconciled <PhtDateTime value={new Date(audit.reconciledAt)} preset="short" /></>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {audit.awaitingCount > 0 && (
            <Badge className="bg-amber-100 text-amber-700 border-amber-200 text-[10px]" variant="outline">
              {audit.awaitingCount} awaiting
            </Badge>
          )}
          {audit.respondedCount > 0 && (
            <Badge className="bg-emerald-100 text-emerald-700 border-emerald-200 text-[10px]" variant="outline">
              {audit.respondedCount} responded
            </Badge>
          )}
          {slaBadge}
          <span className="text-stone-400 text-xs">{expanded ? '▲' : '▼'}</span>
        </div>
      </button>

      {expanded && (
        <div className="border-t border-stone-100 px-4 py-3 space-y-3">
          {/* DAR cross-link — quick jump to the DAR dashboard for this detachment + period */}
          <div className="flex justify-end">
            <a
              href={`/dashboard/admin/manhour/dar?detachment=${audit.detachmentId}&date=${audit.periodStart}`}
              className={`inline-flex items-center text-xs text-blue-600 hover:underline ${TAP_ALWAYS}`}
              target="_blank"
              rel="noreferrer"
            >
              Open full DAR ↗
            </a>
          </div>
          {/* Bulk justify (Present audits, filtered awaiting rows > 1 only) */}
          {!isReadOnly && filteredAwaitingIds.length > 1 && (
            <div className="bg-stone-50 border border-stone-200 rounded-lg p-3 space-y-2">
              <Label htmlFor={`bulk-justify-${audit.batchId}`} className="text-xs font-semibold text-stone-600">
                Bulk justify {filteredAwaitingIds.length} awaiting discrepancies (matching current filters)
              </Label>
              <Textarea
                id={`bulk-justify-${audit.batchId}`}
                value={bulkText}
                onChange={(e) => setBulkText(e.target.value)}
                placeholder="Single justification applied to all filtered awaiting discrepancies in this audit period…"
                className="resize-none"
                disabled={isBulkPending}
              />
              {bulkResult && !bulkResult.ok && (
                <p className="text-xs text-rose-700">{(bulkResult as { ok: false; error: string }).error}</p>
              )}
              {bulkResult && bulkResult.ok && (
                <p className="text-xs text-emerald-700">All {filteredAwaitingIds.length} discrepancies justified.</p>
              )}
              <Button
                type="button"
                size="sm"
                className={TAP_ALWAYS}
                onClick={handleBulkJustify}
                disabled={isBulkPending || !bulkText.trim()}
              >
                {isBulkPending ? 'Saving…' : `Justify All (${filteredAwaitingIds.length})`}
              </Button>
            </div>
          )}

          {/* Violation list */}
          <div className="space-y-2">
            {filteredViolations.length === 0 ? (
              <p className="text-sm text-stone-400 py-2 text-center">No discrepancies match the active filters.</p>
            ) : (
              <>
                {visibleViolations.map((v) => (
                  <ViolationRow
                    key={v.id}
                    violation={v}
                    darByKey={audit.darByKey}
                    bioByKey={audit.bioByKey}
                    isReadOnly={isReadOnly}
                  />
                ))}
                {hiddenCount > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={`w-full text-xs mt-1 ${TAP_ALWAYS}`}
                    onClick={() => setShowAll(true)}
                  >
                    Show {hiddenCount} more discrepanc{hiddenCount === 1 ? 'y' : 'ies'}
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ── Root client component ───────────────────────────────────────────────────

type StatusFilter = 'awaiting' | 'responded' | 'dispositioned' | 'all'
type ShiftFilter = 'all' | 'DS' | 'NS'

function mapStatusToAuditState(sf: StatusFilter) {
  if (sf === 'awaiting') return 'awaiting_supervisor'
  if (sf === 'responded') return 'responded'
  if (sf === 'dispositioned') return 'dispositioned'
  return null
}

export function AuditsClient({
  presentAudits,
  pastAudits,
  slaHours,
  nav,
}: {
  presentAudits: AuditWithExtra[]
  pastAudits: AuditWithExtra[]
  slaHours: number
  /** Audits/Trends switcher, rendered as the first child of the page-width root so it lines up with the content
   *  (the root's space-y spaces it from the header). */
  nav?: ReactNode
}) {
  const allAudits = useMemo(() => [...presentAudits, ...pastAudits], [presentAudits, pastAudits])

  // ── Filter state ──────────────────────────────────────────────────────────
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('awaiting')
  const [periodFilter, setPeriodFilter] = useState<string>('all')
  const [shiftFilter, setShiftFilter] = useState<ShiftFilter>('all')
  // Multi-select type chips (empty = all types)
  const [typeFilters, setTypeFilters] = useState<Set<string>>(new Set())
  const [guardSearch, setGuardSearch] = useState('')
  // Phone only: period / shift / type chips sit behind a "Filters" toggle so the
  // bar stays a few lines tall instead of covering the list. From `sm` up they
  // are always shown and this state is ignored.
  const [filtersOpen, setFiltersOpen] = useState(false)
  const activeFilterCount =
    (periodFilter !== 'all' ? 1 : 0) + (shiftFilter !== 'all' ? 1 : 0) + typeFilters.size

  // ── Derived data for filter bar ───────────────────────────────────────────

  // Collect all violations across all audits once
  const allViolations = useMemo(
    () => allAudits.flatMap((a) => a.violations),
    [allAudits],
  )

  // Distinct payroll periods with date ranges for the Select
  const periodOptions = useMemo(() => {
    const map = new Map<string, { start: string; end: string }>()
    for (const v of allViolations) {
      if (v.payrollPeriodCode && v.payrollPeriodStart && v.payrollPeriodEnd) {
        if (!map.has(v.payrollPeriodCode)) {
          map.set(v.payrollPeriodCode, { start: v.payrollPeriodStart, end: v.payrollPeriodEnd })
        }
      }
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  }, [allViolations])

  // Type counts across all violations (before any filter except type itself)
  const typeCounts = useMemo(() => {
    const m: Record<string, number> = {}
    for (const v of allViolations) {
      m[v.violation_type] = (m[v.violation_type] ?? 0) + 1
    }
    return m
  }, [allViolations])

  // Per-status total violation counts for the summary line
  const statusCounts = useMemo(() => {
    let awaiting = 0, responded = 0, dispositioned = 0
    for (const v of allViolations) {
      const s = deriveAuditState(v)
      if (s === 'awaiting_supervisor') awaiting++
      else if (s === 'responded') responded++
      else dispositioned++
    }
    return { awaiting, responded, dispositioned, total: allViolations.length }
  }, [allViolations])

  function toggleType(type: string) {
    setTypeFilters((prev) => {
      const next = new Set(prev)
      if (next.has(type)) next.delete(type)
      else next.add(type)
      return next
    })
  }

  // ── Per-audit filtered violations (for rendering + counts) ────────────────
  const filteredAuditData = useMemo(() => {
    const targetState = mapStatusToAuditState(statusFilter)
    const searchLower = guardSearch.trim().toLowerCase()

    return allAudits.map((audit) => {
      const filtered = audit.violations.filter((v) => {
        // Status filter
        const vState = deriveAuditState(v)
        if (targetState && vState !== targetState) return false
        // Period filter
        if (periodFilter !== 'all' && v.payrollPeriodCode !== periodFilter) return false
        // Shift filter
        if (shiftFilter !== 'all' && v.shift !== shiftFilter) return false
        // Type filter (multi-select; empty = all)
        if (typeFilters.size > 0 && !typeFilters.has(v.violation_type)) return false
        // Guard search
        if (searchLower) {
          const nameMatch = (v.employee_name ?? '').toLowerCase().includes(searchLower)
          const codeMatch = (v.employee_code ?? '').toLowerCase().includes(searchLower)
          if (!nameMatch && !codeMatch) return false
        }
        return true
      })
      return { audit, filtered }
    }).filter(({ filtered }) => filtered.length > 0)
  }, [allAudits, statusFilter, periodFilter, shiftFilter, typeFilters, guardSearch])

  const totalFiltered = useMemo(
    () => filteredAuditData.reduce((sum, { filtered }) => sum + filtered.length, 0),
    [filteredAuditData],
  )

  // isReadOnly: a violation is read-only if the containing audit is "past"
  // (all-dispositioned). We check by batchId lookup.
  const pastBatchIds = useMemo(() => new Set(pastAudits.map((a) => a.batchId)), [pastAudits])

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div className={cn(WIDE_PAGE, 'py-2 space-y-3 sm:py-4 sm:space-y-5')}>
      {nav}
      {/* Header */}
      <div>
        <h1 className="text-lg font-semibold">Manhour Audits</h1>
        {/* Phone: just the SLA (the first audit card has to reach the first screen); sm+: the full line. */}
        <p className="text-xs text-zinc-500 mt-0.5">
          <span className="hidden sm:inline">Crosscheck discrepancies across all your covered detachments. </span>
          Response SLA: {slaHours}h from reconciliation.
        </p>
      </div>

      {/* ── Filter bar (sticky from `sm`; a flowing block on phones) ──────── */}
      <div data-testid="audit-filter-bar" className="sm:sticky sm:top-0 z-10 bg-white/95 backdrop-blur-sm border border-stone-200 rounded-xl p-3 space-y-2 sm:p-4 sm:space-y-3 shadow-sm">
        {/* Row 1: Status tabs + Payroll period + Shift.
            Stacks vertically on mobile so the three controls never collide;
            the status tabs scroll horizontally if they overflow a narrow screen.
            Below `sm` the period / shift controls and the type chips (row 2)
            collapse behind the Filters button. */}
        <div className="flex flex-col gap-2 sm:gap-3 sm:flex-row sm:flex-wrap sm:items-center">
          {/* Status */}
          <div className="min-w-0 overflow-x-auto sm:flex-1">
            <Tabs value={statusFilter} onValueChange={(v) => setStatusFilter(v as StatusFilter)}>
              <TabsList className="h-8">
                <TabsTrigger value="awaiting" className="text-xs px-3 h-6">
                  Awaiting
                  {statusCounts.awaiting > 0 && (
                    <span className="ml-1 px-1 py-0.5 text-[10px] rounded-full bg-amber-100 text-amber-700">
                      {statusCounts.awaiting}
                    </span>
                  )}
                </TabsTrigger>
                <TabsTrigger value="responded" className="text-xs px-3 h-6">
                  Responded
                  {statusCounts.responded > 0 && (
                    <span className="ml-1 px-1 py-0.5 text-[10px] rounded-full bg-emerald-100 text-emerald-700">
                      {statusCounts.responded}
                    </span>
                  )}
                </TabsTrigger>
                <TabsTrigger value="dispositioned" className="text-xs px-3 h-6">
                  Dispositioned
                </TabsTrigger>
                <TabsTrigger value="all" className="text-xs px-3 h-6">All</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          {/* Phone-only disclosure for period / shift / type chips */}
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-expanded={filtersOpen}
            aria-controls="audit-filter-controls audit-type-chips"
            onClick={() => setFiltersOpen((v) => !v)}
            className={cn(TAP_SM, 'sm:hidden justify-between text-xs')}
          >
            <span>{filtersOpen ? 'Hide filters' : 'Filters'}</span>
            {activeFilterCount > 0 && (
              <span className="ml-2 rounded-full bg-slate-800 px-1.5 py-0.5 text-[10px] text-white">
                {activeFilterCount}
              </span>
            )}
          </Button>

          {/* `sm:contents` dissolves this wrapper at sm+ so the controls keep
              flowing in the row exactly as before. */}
          <div
            id="audit-filter-controls"
            className={cn('flex-col gap-3 sm:contents', filtersOpen ? 'flex' : 'hidden')}
          >
          {/* Payroll period */}
          {periodOptions.length > 0 && (
            <Select value={periodFilter} onValueChange={setPeriodFilter}>
              <SelectTrigger className={cn(TAP_MD, 'h-8 w-full sm:w-[160px] text-base md:text-xs')}>
                <SelectValue placeholder="All periods" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all" className="text-xs">All periods</SelectItem>
                {periodOptions.map(([code, { start, end }]) => (
                  <SelectItem key={code} value={code} className="text-xs">
                    {code} ({start} – {end})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          {/* Shift segmented control */}
          <ToggleGroup
            type="single"
            value={shiftFilter}
            onValueChange={(v) => setShiftFilter((v || 'all') as ShiftFilter)}
            variant="outline"
            size="sm"
            spacing={0}
            className="h-auto md:h-8"
          >
            <ToggleGroupItem value="all" className={cn(TAP_MD, 'text-xs px-2.5 h-8')}>All</ToggleGroupItem>
            <ToggleGroupItem value="DS" className={cn(TAP_MD, 'text-xs px-2.5 h-8')}>DS</ToggleGroupItem>
            <ToggleGroupItem value="NS" className={cn(TAP_MD, 'text-xs px-2.5 h-8')}>NS</ToggleGroupItem>
          </ToggleGroup>
          </div>
        </div>

        {/* Row 2: Violation type chips (mirrors admin ReconcileQueue) */}
        <div
          id="audit-type-chips"
          className={cn('flex-wrap gap-1.5 sm:flex', filtersOpen ? 'flex' : 'hidden')}
        >
          <button
            type="button"
            onClick={() => setTypeFilters(new Set())}
            className={`px-2.5 py-1 text-xs rounded-full border transition-colors ${TAP_ALWAYS} ${
              typeFilters.size === 0
                ? 'bg-slate-800 border-slate-800 text-white'
                : 'bg-white border-stone-300 text-stone-600 hover:bg-stone-50'
            }`}
          >
            All ({allViolations.length})
          </button>
          {ALL_TYPES.filter((t) => (typeCounts[t] ?? 0) > 0).map((t) => {
            const severity = SEVERITY[t]
            const selected = typeFilters.has(t)
            return (
              <button
                key={t}
                type="button"
                onClick={() => toggleType(t)}
                className={`px-2.5 py-1 text-xs rounded-full border transition-colors ${TAP_ALWAYS} ${severityClasses(severity, selected)}`}
              >
                {TYPE_LABELS[t]} ({typeCounts[t] ?? 0})
              </button>
            )
          })}
        </div>

        {/* Row 3: Guard search + summary */}
        <div className="flex flex-wrap items-center gap-3">
          <Input
            type="search"
            placeholder="Search by guard name or code…"
            enterKeyHint="search"
            value={guardSearch}
            onChange={(e) => setGuardSearch(e.target.value)}
            className={`h-8 text-base md:text-xs w-64 ${TAP_ALWAYS}`}
          />
          <Separator orientation="vertical" className="h-5 hidden sm:block" />
          <p className="text-xs text-stone-500">
            Showing{' '}
            <span className="font-medium text-stone-800">{totalFiltered}</span>
            {' '}of{' '}
            <span className="font-medium text-stone-800">{statusCounts.total}</span>
            {' '}discrepancies
            <span className="ml-2 text-stone-400">
              ({statusCounts.awaiting} awaiting · {statusCounts.responded} responded · {statusCounts.dispositioned} dispositioned)
            </span>
          </p>
        </div>
      </div>

      {/* ── Audit cards ───────────────────────────────────────────────────── */}
      {filteredAuditData.length === 0 ? (
        <div className="bg-white border border-stone-200 rounded-xl p-8 text-center">
          <p className="text-sm text-stone-500">
            {statusFilter === 'awaiting' && statusCounts.awaiting === 0
              ? 'No open discrepancies. All caught up.'
              : 'No discrepancies match the active filters.'}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {filteredAuditData.map(({ audit, filtered }) => (
            <AuditCard
              key={audit.batchId}
              audit={audit}
              isReadOnly={pastBatchIds.has(audit.batchId)}
              filteredViolations={filtered}
            />
          ))}
        </div>
      )}
    </div>
  )
}
