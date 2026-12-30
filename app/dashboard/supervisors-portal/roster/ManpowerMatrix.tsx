'use client'

import { useState } from 'react'
import CollapsibleSection from './CollapsibleSection'
import { computeMddbdo, mddbdoState, type MddbdoState } from '@/lib/demand/mddbdo'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { POOLED_IDOF_SOURCE_LABEL } from './constants'

export type ManpowerMatrixData = {
  weekly: Array<{
    day: 'Monday'|'Tuesday'|'Wednesday'|'Thursday'|'Friday'|'Saturday'|'Sunday'
    guardNoDs: number
    guardNoNs: number
    reductionDs: number
    reductionNs: number
    // v2: source IDOF labels per cell. Empty array → no annotation.
    idofSources: {
      ds: string[]
      ns: string[]
      reductionDs: string[]
      reductionNs: string[]
    }
  }>
  totalReductionDs: number
  totalReductionNs: number

  requiredRegularDs: number
  requiredRegularNs: number
  totalRequiredRegular: number

  augmentationDs: number
  augmentationNs: number
  augmentationReductionDs: number      // v2: per-day reduction overlay (DS)
  augmentationReductionNs: number      // v2: per-day reduction overlay (NS)
  totalAugmentation: number
  requiredRegularManpower: number      // totalRequiredRegular + totalAugmentation

  regRelieverDs: number                // requiredRegularDs / ratio
  regRelieverNs: number
  regRelieverTotal: number
  redRelieverDs: number                // totalReductionDs / ratio
  redRelieverNs: number
  redRelieverTotal: number
  netRequiredRelievers: number         // round(regRelieverTotal − redRelieverTotal)

  totalActiveOnDuty: number            // full on-duty roster (guards + supervisors/SAs) — coverage + Section II card
  displayOnDuty: number                // = totalActiveOnDuty; the Section II "On Duty Guards" card value
  totalActiveRelievers: number         // on_duty guards whose position contains 'reliever'

  // Section III state — any positive lackingOrDayoff means "with day-off"
  // (those guards are presumed to be off today, not over-staffed).
  lackingOrDayoff: number              // totalActiveOnDuty − requiredRegularManpower
  lackingOrDayoffLabel: 'LACKING' | 'COMPLETE' | 'WITH_DAY_OFF'
  guardsOnDayOffToday: number          // today's DOW reductionDs + reductionNs (IDOF only, no augment)

  // Section V state (v2 three-state, signed)
  relieverDelta: number                // max(0, lackingOrDayoff) − netRequiredRelievers
  relieverDeltaLabel: 'LACKING' | 'COMPLETE' | 'EXCESS'

  relieverRatio: number                // e.g. 4 for '4:1' (a multi-pool unit shows the page's display ratio)

  // Pooled staffing (spec §4 / §8). requiredRegularManpower is neededToday (Σ_S max(0, perm+temp)); the
  // augmentation* fields are the pooled signed per-shift values (a temporary reduction is negative).
  neededTodayDs: number                // Σ max(0, permDs+tempDs) — Section I today, DS
  neededTodayNs: number
  incoming: number                     // issued_assignment_order at the pool members (D4) — never on duty
  verdictHidden: boolean               // true when the scope holds only sub-only pools (no verdict here)
  poolLabel: string | null             // e.g. "Pooled: Accenture Cyber Park + 1 sub-detachment"
  pooledNotes: Array<{ subName: string; mainName: string }>   // sub-only members (§8) shown as a banner
}

// Semantic color tokens — single source of truth for state recognition.
// Each state maps to a tint (card bg) + pill (badge) + text accent.
export const STATE_TOKENS = {
  LACKING:      { tint: 'bg-rose-50',    pill: 'bg-rose-100 text-rose-700 ring-1 ring-rose-200',       accent: 'text-rose-700'    },
  COMPLETE:     { tint: 'bg-emerald-50', pill: 'bg-emerald-100 text-emerald-700 ring-1 ring-emerald-200', accent: 'text-emerald-700' },
  WITH_DAY_OFF: { tint: 'bg-emerald-50', pill: 'bg-emerald-100 text-emerald-700 ring-1 ring-emerald-200', accent: 'text-emerald-700' },
  EXCESS:       { tint: 'bg-sky-50',     pill: 'bg-sky-100 text-sky-700 ring-1 ring-sky-200',           accent: 'text-sky-700'     },
} as const

export const SECTION_III_LABEL: Record<ManpowerMatrixData['lackingOrDayoffLabel'], string> = {
  LACKING:      'LACKING',
  COMPLETE:     'COMPLETE',
  WITH_DAY_OFF: 'WITH DAY-OFF',
}

// Section VI state tokens — same 3-tier color rule as the demand chart's
// MDDBDO column (lib/demand/totals.ts + DemandTable.tsx:91).
// compliant   = green   (MDDBDO ≤ K)
// warning     = amber   (K < MDDBDO ≤ K + 0.5)
// noncompliant = red    (MDDBDO > K + 0.5)
// undefined   = slate   (denominator was 0 — understaffed or no ratio)
// (MddbdoState + the formula now live in lib/demand/mddbdo.ts — shared with
// the detachment overview card so both surfaces show the same number.)
export const MDDBDO_TOKENS: Record<MddbdoState, { tint: string; pill: string; accent: string; label: string }> = {
  compliant:    { tint: 'bg-emerald-50', pill: 'bg-emerald-100 text-emerald-700 ring-1 ring-emerald-200', accent: 'text-emerald-700', label: 'COMPLIANT' },
  warning:      { tint: 'bg-amber-50',   pill: 'bg-amber-100 text-amber-700 ring-1 ring-amber-200',       accent: 'text-amber-700',   label: 'WARNING' },
  noncompliant: { tint: 'bg-rose-50',    pill: 'bg-rose-100 text-rose-700 ring-1 ring-rose-200',          accent: 'text-rose-700',    label: 'NON-COMPLIANT' },
  undefined:    { tint: 'bg-slate-50',   pill: 'bg-slate-100 text-slate-600 ring-1 ring-slate-200',       accent: 'text-slate-500',   label: 'INSUFFICIENT DATA' },
}

export function fmt(n: number) {
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, '')
}

export const formatDelta = (n: number) => (n > 0 ? `+${n}` : `${n}`)

/** MDDBDO's inputs, shared with the summary strip so the two figures cannot drift. Formula mirrors
 *  lib/demand/totals.ts: R / (A + W/K), R = req. regulars, A = positive cushion, W = today's DOW
 *  post-reductions, K = work-rest ratio. */
export function mddbdoInputs(matrix: ManpowerMatrixData) {
  return {
    R: matrix.totalRequiredRegular,
    A: Math.max(0, matrix.lackingOrDayoff),
    W: matrix.guardsOnDayOffToday,
    K: matrix.relieverRatio,
  }
}

/** The main detachment a sub-only scope's verdict lives on (§8). */
export function pooledMainName(matrix: ManpowerMatrixData) {
  return Array.from(new Set(matrix.pooledNotes.map((n) => n.mainName))).join(' / ') || 'its main detachment'
}

/** The pool label and the "pooled with X" notes, shown above both the strip and the table. */
export function PoolBanners({ matrix }: { matrix: ManpowerMatrixData }) {
  return (
    <>
      {matrix.poolLabel && (
        <div className="rounded-lg border border-blue-100 bg-blue-50/60 px-3 py-1.5 text-[12px] font-medium text-blue-800">
          {matrix.poolLabel}
        </div>
      )}
      {matrix.pooledNotes.map((n) => (
        <div key={n.subName} className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-1.5 text-[12px] text-amber-900">
          {n.subName} is pooled with {n.mainName} — its staffing verdict is on {n.mainName}&apos;s roster.
        </div>
      ))}
    </>
  )
}

function Num({ value, bold = false }: { value: number; bold?: boolean }) {
  return (
    <span className={`tabular-nums text-gray-900 ${bold ? 'font-semibold' : 'font-medium'}`}>
      {fmt(value)}
    </span>
  )
}

// Inline IDOF source annotation — single-line, low-emphasis, dot-separated.
// Multi-source cells collapse to a count; full list is in the hover tooltip.
function IdofSrc({ value, sources }: { value: number; sources: string[] }) {
  if (value <= 0 || sources.length === 0) return null
  const tag = (s: string) => (s === POOLED_IDOF_SOURCE_LABEL ? s : `#${s}`)
  const text = sources.length === 1
    ? tag(sources[0])
    : `×${sources.length}`
  const title = sources.length > 1 ? sources.map(tag).join(', ') : (sources[0] === POOLED_IDOF_SOURCE_LABEL ? sources[0] : `IDOF #${sources[0]}`)
  return (
    <span
      className="ml-1.5 text-[10px] text-slate-400 font-medium whitespace-nowrap"
      title={title}
    >
      · {text}
    </span>
  )
}

// Map JS Date.getUTCDay() (0=Sun..6=Sat) into the matrix.weekly index (0=Mon..6=Sun).
function todayDowIndex(reportDate: string): number {
  const dow = new Date(reportDate + 'T12:00:00Z').getUTCDay()
  // weekly is ordered Mon..Sun; convert: Sun(0)→6, Mon(1)→0, ... Sat(6)→5
  return (dow + 6) % 7
}

export default function ManpowerMatrix({
  matrix,
  detachmentId,
  reportDate,
  combinedMode = false,
  incomingApplies = false,
}: {
  matrix: ManpowerMatrixData
  detachmentId: string
  reportDate: string
  combinedMode?: boolean
  /** True on the pooled roster, where an issued assignment order is "incoming" (D4); the admin panel has no such figure. */
  incomingApplies?: boolean
}) {
  const formattedDate = new Date(reportDate + 'T12:00:00')
    .toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })

  // Today's Total row: the pooled posts needed today per shift (Σ max(0, perm + temp), spec §4) — not the
  // gross increase column, so a decrease line is already netted and a shift never goes negative.
  const todayIdx = todayDowIndex(reportDate)
  const todayRow = matrix.weekly[todayIdx]
  const todayDs    = matrix.neededTodayDs
  const todayNs    = matrix.neededTodayNs
  const todayRedDs = (todayRow?.reductionDs  ?? 0) + matrix.augmentationReductionDs
  const todayRedNs = (todayRow?.reductionNs  ?? 0) + matrix.augmentationReductionNs

  const sec3 = STATE_TOKENS[matrix.lackingOrDayoffLabel]
  const sec5 = STATE_TOKENS[matrix.relieverDeltaLabel]

  // Section VI — MDDBDO (see mddbdoInputs).
  const { R: mddbdoR, A: mddbdoA, W: mddbdoW, K: mddbdoK } = mddbdoInputs(matrix)
  const mddbdo = computeMddbdo({ R: mddbdoR, A: mddbdoA, W: mddbdoW, K: mddbdoK })
  const sec6 = MDDBDO_TOKENS[mddbdoState(mddbdo, mddbdoK)]
  const [showMddbdoMath, setShowMddbdoMath] = useState(false)

  // Sub-only scope (§8): the verdict (III / V / VI) lives on the main's roster, not here.
  const hiddenMainName = pooledMainName(matrix)
  const noVerdict = (
    <div className="mt-2 pt-2 border-t border-slate-200/60 text-[12px] text-slate-500 italic">
      Pooled with {hiddenMainName} — no verdict here.
    </div>
  )

  return (
    <section className="space-y-3">
      <div className="flex items-baseline gap-3">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-slate-800">
          Manpower Roster Computation Table
        </h3>
        <span className="text-xs text-slate-400 font-medium">{formattedDate}</span>
      </div>

      <PoolBanners matrix={matrix} />

      {/* Section I — REQUIRED REGULAR + AUGMENT */}
      <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
        <div className="px-4 pt-3 pb-2">
          <CollapsibleSection
            id="matrix-required-regular"
            title="I. Required Regular + Augment"
            defaultCollapsed
            rightSlot={
              <span className="flex items-baseline gap-2">
                <span className="text-[11px] text-slate-500 uppercase tracking-wide font-medium">Total Required</span>
                <span className="tabular-nums font-bold text-blue-700 text-2xl leading-none">{matrix.requiredRegularManpower}</span>
              </span>
            }
          >
            <div className="-mx-4 mt-2 overflow-auto overscroll-contain max-h-[75dvh]">
              <table className="text-[13px] w-full">
                <colgroup>
                  <col style={{ width: '7.5rem' }} />
                  <col style={{ width: '5rem' }} />
                  <col style={{ width: '5rem' }} />
                  <col style={{ width: '5rem' }} />
                  <col style={{ width: '5rem' }} />
                </colgroup>
                <thead className="sticky top-0 z-10 [&_th]:bg-slate-50 [&_th]:shadow-[inset_0_-1px_0_#e5e7eb]">
                  <tr className="bg-slate-50 text-slate-600 border-y border-slate-200">
                    <th rowSpan={2} className="px-4 py-1.5 text-left font-semibold align-bottom text-[11px] uppercase tracking-wide">By Day</th>
                    <th colSpan={2} className="px-2 py-1 text-center font-semibold border-l border-slate-200 text-[11px] uppercase tracking-wide">Regular</th>
                    <th colSpan={2} className="px-2 py-1 text-center font-semibold border-l border-slate-200 text-[11px] uppercase tracking-wide">Reduction</th>
                  </tr>
                  <tr className="bg-slate-50 text-slate-500 text-[10px] uppercase tracking-wide border-b border-slate-200">
                    <th className="px-2 py-0.5 text-right font-semibold border-l border-slate-200">DS</th>
                    <th className="px-2 py-0.5 text-right font-semibold">NS</th>
                    <th className="px-2 py-0.5 text-right font-semibold border-l border-slate-200">DS</th>
                    <th className="px-2 py-0.5 text-right font-semibold">NS</th>
                  </tr>
                </thead>
                <tbody>
                  {matrix.weekly.map((row, i) => {
                    const isToday = i === todayIdx
                    return (
                      <tr key={row.day} className={`border-b border-slate-100 last:border-b-0 ${isToday ? 'bg-blue-50/50' : ''}`}>
                        <td className="px-4 py-1 text-slate-700">
                          <span className={isToday ? 'font-semibold text-blue-900' : ''}>{row.day}</span>
                          {isToday && (
                            <span className="ml-1.5 inline-flex items-center px-1.5 py-px text-[9px] uppercase tracking-wide font-bold rounded-sm bg-blue-100 text-blue-700">
                              Today
                            </span>
                          )}
                        </td>
                        <td className="px-2 py-1 text-right border-l border-slate-100 whitespace-nowrap">
                          <Num value={row.guardNoDs} />
                          <IdofSrc value={row.guardNoDs} sources={row.idofSources.ds} />
                        </td>
                        <td className="px-2 py-1 text-right whitespace-nowrap">
                          <Num value={row.guardNoNs} />
                          <IdofSrc value={row.guardNoNs} sources={row.idofSources.ns} />
                        </td>
                        <td className="px-2 py-1 text-right border-l border-slate-100 whitespace-nowrap">
                          <Num value={row.reductionDs} />
                          <IdofSrc value={row.reductionDs} sources={row.idofSources.reductionDs} />
                        </td>
                        <td className="px-2 py-1 text-right whitespace-nowrap">
                          <Num value={row.reductionNs} />
                          <IdofSrc value={row.reductionNs} sources={row.idofSources.reductionNs} />
                        </td>
                      </tr>
                    )
                  })}

                  {/* Augmentation row — read-only, sourced from IDOF temporary lines effective today */}
                  <tr className="border-y border-slate-200 bg-amber-50/40">
                    <td className="px-4 py-1.5 text-slate-700 font-medium whitespace-nowrap">
                      Augmentation
                    </td>
                    <td className="px-2 py-1.5 text-right border-l border-slate-100">
                      <Num value={matrix.augmentationDs} />
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      <Num value={matrix.augmentationNs} />
                    </td>
                    <td className="px-2 py-1.5 text-right border-l border-slate-100">
                      <Num value={matrix.augmentationReductionDs} />
                    </td>
                    <td className="px-2 py-1.5 text-right">
                      <Num value={matrix.augmentationReductionNs} />
                    </td>
                  </tr>

                  {/* Today's Total */}
                  <tr className="bg-slate-50 border-b border-slate-200">
                    <td className="px-4 py-1 font-semibold text-slate-800 text-[12px] uppercase tracking-wide">
                      Today&apos;s Total
                    </td>
                    <td className="px-2 py-1 text-right border-l border-slate-200"><Num value={todayDs} bold /></td>
                    <td className="px-2 py-1 text-right"><Num value={todayNs} bold /></td>
                    <td className="px-2 py-1 text-right border-l border-slate-200"><Num value={todayRedDs} bold /></td>
                    <td className="px-2 py-1 text-right"><Num value={todayRedNs} bold /></td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Augmentation helper text — outside the table for clarity */}
            <div className="mt-2 flex items-center justify-between gap-3 text-[11px]">
              <span className="text-slate-500 italic">
                Augmentation sourced from IDOF temporary lines effective today
              </span>
            </div>

            {/* Compact Total Required band */}
            <div className="-mx-4 -mb-2 mt-3 px-4 py-2.5 bg-blue-50 border-t border-blue-100 flex items-baseline justify-between gap-3">
              <div>
                <span className="text-[11px] uppercase tracking-wide font-bold text-blue-900">Total Required</span>
                <span className="ml-2 text-[11px] text-blue-700/70 italic tabular-nums">
                  Today&apos;s DS {fmt(todayDs)} + NS {fmt(todayNs)} = {matrix.requiredRegularManpower}
                </span>
              </div>
              <span className="tabular-nums font-bold text-blue-700 text-2xl leading-none">{matrix.requiredRegularManpower}</span>
            </div>
          </CollapsibleSection>
        </div>
      </div>

      {/* Section II — ON DUTY GUARDS (stat card) */}
      <div className="bg-white border border-slate-200 rounded-xl shadow-sm px-4 py-3 flex items-center justify-between gap-3 min-h-[64px]">
        <div>
          <div className="text-sm uppercase tracking-wide font-semibold text-slate-700">II. On Duty Guards</div>
          <div className="text-xs text-slate-500 mt-0.5">{incomingApplies ? 'On duty now · assignment orders in transit are shown as incoming' : 'On duty now'}</div>
        </div>
        <span className="flex items-baseline gap-2">
          <span className="text-[11px] text-slate-500 uppercase tracking-wide font-medium">Today</span>
          <span className="tabular-nums font-bold text-slate-900 text-2xl leading-none">{matrix.displayOnDuty}</span>
          {matrix.incoming > 0 && (
            <span className="text-xs font-medium text-slate-500 tabular-nums">· incoming {matrix.incoming}</span>
          )}
        </span>
      </div>

      {/* Section III — LACKING / WITH DAY-OFF (state-tinted stat card) */}
      <div className={`border border-slate-200 rounded-xl shadow-sm px-4 py-3 min-h-[64px] ${matrix.verdictHidden ? 'bg-slate-50' : sec3.tint}`}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-sm uppercase tracking-wide font-semibold text-slate-700">
              III. Lacking Regular Guards / With Day-Off
            </div>
            <div className="text-xs text-slate-500 mt-0.5">On Duty − Today&apos;s Required</div>
          </div>
          {!matrix.verdictHidden && (
            <div className="flex items-center gap-2.5">
              <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${sec3.pill}`}>
                {SECTION_III_LABEL[matrix.lackingOrDayoffLabel]}
              </span>
              <span className={`tabular-nums font-bold text-2xl leading-none ${sec3.accent}`}>
                {formatDelta(matrix.lackingOrDayoff)}
              </span>
            </div>
          )}
        </div>
        {matrix.verdictHidden ? noVerdict : (
          <div className="mt-2 pt-2 border-t border-slate-200/60 text-[11px] text-slate-500 italic tabular-nums">
            {matrix.totalActiveOnDuty} on-duty − {matrix.requiredRegularManpower} required = {formatDelta(matrix.lackingOrDayoff)}
            {' · '}
            day-off threshold: {matrix.guardsOnDayOffToday}
          </div>
        )}
      </div>

      {/* Section IV — REQUIRED RELIEVER (hidden for a sub-only scope: reliever demand is the pool's, at the main's K) */}
      {matrix.verdictHidden ? (
        <div className="bg-slate-50 border border-slate-200 rounded-xl shadow-sm px-4 py-3 min-h-[64px]">
          <div className="text-sm uppercase tracking-wide font-semibold text-slate-700">IV. Required Reliever</div>
          {noVerdict}
        </div>
      ) : (
      <div className="bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden">
        <div className="px-4 pt-3 pb-2">
          <CollapsibleSection
            id="matrix-required-relievers"
            title={`IV. Required Reliever · ${matrix.relieverRatio}:1 work-rest`}
            defaultCollapsed
            rightSlot={
              <span className="flex items-baseline gap-2">
                <span className="text-[11px] text-slate-500 uppercase tracking-wide font-medium">Net Required</span>
                <span className="tabular-nums font-bold text-blue-700 text-2xl leading-none">{matrix.netRequiredRelievers}</span>
              </span>
            }
          >
            <div className="-mx-4 mt-2 overflow-auto overscroll-contain max-h-[75dvh]">
              <table className="text-[13px] w-full">
                <colgroup>
                  <col style={{ width: 'auto' }} />
                  <col style={{ width: '5rem' }} />
                  <col style={{ width: '5rem' }} />
                  <col style={{ width: '6rem' }} />
                </colgroup>
                <thead className="sticky top-0 z-10 [&_th]:bg-slate-50 [&_th]:shadow-[inset_0_-1px_0_#e5e7eb]">
                  <tr className="bg-slate-50 text-slate-500 border-y border-slate-200 text-[10px] uppercase tracking-wide">
                    <th className="px-4 py-1 text-left font-semibold">Category</th>
                    <th className="px-2 py-1 text-right font-semibold">DS</th>
                    <th className="px-2 py-1 text-right font-semibold">NS</th>
                    <th className="px-2 py-1 text-right font-semibold">Total</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td className="px-4 py-1 text-slate-700">Regular Reliever</td>
                    <td className="px-2 py-1 text-right"><Num value={matrix.regRelieverDs} /></td>
                    <td className="px-2 py-1 text-right"><Num value={matrix.regRelieverNs} /></td>
                    <td className="px-2 py-1 text-right"><Num value={matrix.regRelieverTotal} bold /></td>
                  </tr>
                  <tr className="border-b border-slate-100">
                    <td colSpan={4} className="px-4 pb-1.5 text-[11px] text-slate-500 italic tabular-nums">
                      Required Regular ÷ {matrix.relieverRatio}:1 →{' '}
                      DS: {fmt(matrix.requiredRegularDs)}/{matrix.relieverRatio} = {fmt(matrix.regRelieverDs)}
                      {' · '}
                      NS: {fmt(matrix.requiredRegularNs)}/{matrix.relieverRatio} = {fmt(matrix.regRelieverNs)}
                    </td>
                  </tr>
                  <tr>
                    <td className="px-4 py-1 text-slate-700">Reliever Reductions</td>
                    <td className="px-2 py-1 text-right"><Num value={matrix.redRelieverDs} /></td>
                    <td className="px-2 py-1 text-right"><Num value={matrix.redRelieverNs} /></td>
                    <td className="px-2 py-1 text-right"><Num value={matrix.redRelieverTotal} bold /></td>
                  </tr>
                  <tr className="border-b border-slate-200">
                    <td colSpan={4} className="px-4 pb-1.5 text-[11px] text-slate-500 italic tabular-nums">
                      Total Reductions ÷ {matrix.relieverRatio}:1 →{' '}
                      DS: {fmt(matrix.totalReductionDs)}/{matrix.relieverRatio} = {fmt(matrix.redRelieverDs)}
                      {' · '}
                      NS: {fmt(matrix.totalReductionNs)}/{matrix.relieverRatio} = {fmt(matrix.redRelieverNs)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Compact Net Required band */}
            <div className="-mx-4 -mb-2 mt-1 px-4 py-2.5 bg-blue-50 border-t border-blue-100 flex items-baseline justify-between gap-3">
              <div>
                <span className="text-[11px] uppercase tracking-wide font-bold text-blue-900">Net Required Reliever</span>
                <span className="ml-2 text-[11px] text-blue-700/70 italic tabular-nums">
                  {fmt(matrix.regRelieverTotal)} − {fmt(matrix.redRelieverTotal)} → ⌊{fmt(matrix.regRelieverTotal - matrix.redRelieverTotal)}⌋ = {matrix.netRequiredRelievers}
                </span>
              </div>
              <span className="tabular-nums font-bold text-blue-700 text-2xl leading-none">{matrix.netRequiredRelievers}</span>
            </div>
          </CollapsibleSection>
        </div>
      </div>

      )}

      {/* Section V — LACKING / EXCESS RELIEVERS (state-tinted stat card, 3-state) */}
      <div className={`border border-slate-200 rounded-xl shadow-sm px-4 py-3 min-h-[64px] ${matrix.verdictHidden ? 'bg-slate-50' : sec5.tint}`}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-sm uppercase tracking-wide font-semibold text-slate-700">
              V. Lacking / Excess Relievers
            </div>
            <div className="text-xs text-slate-500 mt-0.5">Reliever Delta</div>
          </div>
          {!matrix.verdictHidden && (
            <div className="flex items-center gap-2.5">
              <span className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide ${sec5.pill}`}>
                {matrix.relieverDeltaLabel}
              </span>
              <span className={`tabular-nums font-bold text-2xl leading-none ${sec5.accent}`}>
                {formatDelta(matrix.relieverDelta)}
              </span>
            </div>
          )}
        </div>
        {matrix.verdictHidden ? noVerdict : (
          <div className="mt-2 pt-2 border-t border-slate-200/60 text-[11px] text-slate-500 italic tabular-nums">
            max(0, on-duty excess {Math.max(0, matrix.lackingOrDayoff)}) − net required reliever {matrix.netRequiredRelievers} = {formatDelta(matrix.relieverDelta)}
          </div>
        )}
      </div>

      {/* Section VI — MDDBDO (state-tinted stat card, 3-tier color rule from demand chart) */}
      <div className={`border border-slate-200 rounded-xl shadow-sm px-4 py-3 min-h-[64px] ${matrix.verdictHidden ? 'bg-slate-50' : sec6.tint}`}>
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-sm uppercase tracking-wide font-semibold text-slate-700">
              VI. MDDBDO
            </div>
            <div className="text-xs text-slate-500 mt-0.5">
              Mean Days Between Day-offs · target ≤ {mddbdoK}
            </div>
          </div>
          {!matrix.verdictHidden && (
            <div className="flex items-center gap-2.5">
              <span className={`tabular-nums font-bold text-2xl leading-none ${sec6.accent}`}>
                {mddbdo === null ? '—' : `${fmt(mddbdo)} Days`}
              </span>
            </div>
          )}
        </div>
        {matrix.verdictHidden ? noVerdict : (
        <div className="mt-2 pt-2 border-t border-slate-200/60">
          <button
            type="button"
            onClick={() => setShowMddbdoMath((v) => !v)}
            className={`text-[11px] text-slate-500 hover:text-slate-700 flex items-center gap-1 ${TAP_ALWAYS}`}
            aria-expanded={showMddbdoMath}
          >
            <span className={`transition-transform ${showMddbdoMath ? 'rotate-90' : ''}`} aria-hidden>▸</span>
            {showMddbdoMath ? 'Hide math' : 'Show math'}
          </button>
          {showMddbdoMath && (
            <div className="mt-2 text-[11px] text-slate-600 tabular-nums space-y-0.5">
              <div><span className="font-semibold text-slate-700">R</span> = required regulars = <span className="font-semibold">{mddbdoR}</span></div>
              <div><span className="font-semibold text-slate-700">A</span> = max(0, on-duty {matrix.totalActiveOnDuty} − required {matrix.requiredRegularManpower}) = <span className="font-semibold">{mddbdoA}</span></div>
              <div><span className="font-semibold text-slate-700">W</span> = today's DOW post-reductions = <span className="font-semibold">{mddbdoW}</span></div>
              <div><span className="font-semibold text-slate-700">K</span> = work-rest ratio = <span className="font-semibold">{mddbdoK}</span></div>
              <div className="font-semibold text-slate-800 mt-1.5 pt-1.5 border-t border-slate-200/60">
                {mddbdo === null
                  ? 'MDDBDO is undefined: denominator A + W/K = 0 (detachment understaffed or missing work-rest ratio)'
                  : <>MDDBDO = R / (A + W/K) = {mddbdoR} / ({mddbdoA} + {mddbdoW}/{mddbdoK}) = <span className="text-slate-900">{fmt(mddbdo)} days</span></>}
              </div>
              <div className="text-slate-500 text-[10px] italic pt-1">
                Color rule: green ≤ K · amber ≤ K+0.5 · red &gt; K+0.5
              </div>
            </div>
          )}
        </div>
        )}
      </div>
    </section>
  )
}
