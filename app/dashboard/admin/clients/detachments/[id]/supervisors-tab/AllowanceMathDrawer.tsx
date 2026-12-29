'use client'

import type { RefObject } from 'react'
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'
import type { DetachmentHeadcount, TierRow } from '@/lib/allowance/types'
import { SUPPORT_POSITIONS } from '@/lib/allowance/types'
import { formatAllowance } from '@/lib/allowance/format'
import AllowanceHistoryChart from '@/components/admin/AllowanceHistoryChart'
import { PhtDate } from '@/components/datetime/PhtDate'
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet'

interface Props {
  row: ComputedSupervisorRow
  headcount: DetachmentHeadcount
  tiers: TierRow[]
  onClose: () => void
  /**
   * Element that opened the drawer. When set, focus is restored to this
   * element on close (Escape, click-outside, X button). Radix's default
   * focus restoration only works when the dialog is opened via a
   * SheetTrigger child; this drawer is opened by parent state, so the
   * caller must wire the ref. Capture in the parent with
   * `triggerRef.current = document.activeElement` right before flipping
   * the open state.
   */
  triggerRef?: RefObject<HTMLElement | null>
  /** The date the headcount is for, when it is not today; omit for a live view. */
  asOf?: string
}

// Sheet handles focus trap, inert background, Escape, click-outside, and
// overscroll-behavior. Open is driven by the parent passing/not-passing a
// row. Focus restoration is wired explicitly via triggerRef + the
// onCloseAutoFocus handler below.
export default function AllowanceMathDrawer({ row, headcount, tiers, onClose, triggerRef, asOf }: Props) {
  const sortedTiers = [...tiers].sort((a, b) => a.threshold - b.threshold)
  const matchedThreshold = row.handled !== null
    ? sortedTiers.filter(t => t.threshold <= (row.handled ?? -Infinity)).slice(-1)[0]?.threshold ?? null
    : null

  // Pool context (plan E2): the figure a main's DC/ADC/Supervisor is judged on is the whole pool's, not this detachment's own.
  const pooledMain = row.pool?.kind === 'main-pooled' ? row.pool : null
  const countedOn = row.pool?.kind === 'counted-on-main' ? row.pool : null
  const subNote = row.pool?.kind === 'sub-own-scope' ? row.pool : null
  const hc = pooledMain ? pooledMain.pooled : headcount
  const subWord = (n: number) => `${n} sub-detachment${n === 1 ? '' : 's'}`

  const scopeExplainer = (() => {
    const note = subNote ? ` This sub-detachment's guards are also counted in ${subNote.mainName}'s pool.` : ''
    if (countedOn) return `This person's allowance is judged once, on ${countedOn.mainName}, against the whole pool's headcount. Anything recorded here is added to that row's Actual (pool).`
    if (row.position === 'Detachment Commander') {
      if (pooledMain) return 'Pool-wide: permanent headcount of this detachment plus its live sub-detachments (both shifts), minus self, minus every other on-DAR supervisor in the pool. A person assigned here and on a sub-detachment counts once.'
      return `Detachment-wide: total headcount across both shifts, minus self, minus every other on-DAR supervisor.${note}`
    }
    if (row.position === 'Assistant Detachment Commander') {
      if (pooledMain) return 'Pool night shift: NS headcount of the pool, minus self, minus every other NS on-DAR supervisor in the pool (each person counts once).'
      return `Own-shift (${row.shift ?? '—'}): headcount on this supervisor's shift, minus self, minus same-shift on-DAR siblings.${note}`
    }
    if (row.position === 'Supervisor') {
      if (pooledMain) return `Pool own-shift (${row.shift ?? '—'}): the pool's headcount on this supervisor's shift, minus self, minus same-shift on-DAR supervisors in the pool (each person counts once).`
      return `Own-shift (${row.shift ?? '—'}): headcount on this supervisor's shift, minus self, minus same-shift on-DAR siblings.${note}`
    }
    if (SUPPORT_POSITIONS.has(row.position)) return `A ${row.position} is a support role: it holds a fixed post rather than supervising a headcount, so there is no Handled count and no tier lookup. Its allowance is a custom amount set per detachment (the rate is negotiated site by site) — type it into the Standard cell. It is not on DAR, so it never reduces anyone else's Handled count.`
    if (row.position === 'Supervisor Reliever') return `Own-shift (${row.shift ?? '—'}): headcount on this supervisor's shift, minus self, minus same-shift on-DAR siblings. Standard is always Pro-Rated (per agency policy).`
    if (row.position === 'Security Assistant') return 'Security Assistants are not on DAR — Handled and Standard are not applicable. Actuals (Client + Agency) are still tracked.'
    return ''
  })()

  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose() }}>
      <SheetContent
        side="right"
        className="w-[480px] sm:max-w-[480px] max-w-[90vw] overflow-y-auto overscroll-contain p-6"
        onCloseAutoFocus={(e) => {
          const el = triggerRef?.current
          if (el && typeof el.focus === 'function') {
            e.preventDefault()
            el.focus()
          }
        }}
      >
        <SheetHeader className="p-0 mb-4">
          <p className="text-xs uppercase tracking-wide text-gray-500">{row.position}</p>
          <SheetTitle className="text-lg text-gray-900">{row.full_name}</SheetTitle>
          <SheetDescription className="text-xs text-gray-500">
            {row.shift ? `Shift: ${row.shift} · ` : ''}
            {SUPPORT_POSITIONS.has(row.position)
              ? 'Support role — custom allowance'
              : row.position === 'Detachment Commander' ? 'Detachment-wide scope' : 'Own-shift scope'}
          </SheetDescription>
        </SheetHeader>

        {/* Headcount */}
        <section className="mb-5">
          <h4 className="text-xs font-semibold uppercase text-gray-500 mb-2">
            {asOf ? <>Headcount on <PhtDate ymd={asOf} /></> : 'Live headcount (from IDOF, today)'}{pooledMain ? ` — pooled with ${subWord(pooledMain.subCount)}` : ''}
          </h4>
          <div className="bg-gray-50 border border-gray-200 rounded px-3 py-2 text-sm">
            <span className="text-gray-700">{hc.ds_count} DS + {hc.ns_count} NS = </span>
            <span className="font-semibold text-gray-900">{hc.ds_count + hc.ns_count} guards</span>
          </div>
          {pooledMain && (
            <ul className="mt-2 space-y-0.5 text-xs text-gray-600">
              {pooledMain.members.map((m, i) => (
                <li key={m.id}>{i === 0 ? 'This detachment' : m.name}: {m.ds_count} DS + {m.ns_count} NS</li>
              ))}
            </ul>
          )}
        </section>

        {/* Scope rule */}
        <section className="mb-5">
          <h4 className="text-xs font-semibold uppercase text-gray-500 mb-2">Scope rule</h4>
          <p className="text-sm text-gray-700">{scopeExplainer}</p>
        </section>

        {/* Handled */}
        {row.handled !== null && !countedOn && (
          <section className="mb-5">
            <h4 className="text-xs font-semibold uppercase text-gray-500 mb-2">Handled</h4>
            <div className="text-2xl font-semibold text-gray-900">{row.handled}</div>
            <p className="text-xs text-gray-500 mt-1">guards supervised</p>
          </section>
        )}

        {/* Tier table excerpt */}
        {row.position !== 'Security Assistant' && !countedOn && (
          <section className="mb-5">
            <h4 className="text-xs font-semibold uppercase text-gray-500 mb-2">Tier schedule</h4>
            <table className="w-full text-xs border border-gray-200 rounded overflow-hidden">
              <thead className="bg-gray-50 text-gray-500">
                <tr>
                  <th className="text-left px-2 py-1">Guards ≥</th>
                  <th className="text-right px-2 py-1">Amount</th>
                </tr>
              </thead>
              <tbody>
                {sortedTiers.map(t => (
                  <tr
                    key={t.threshold}
                    className={t.threshold === matchedThreshold ? 'bg-amber-50 font-semibold' : ''}
                  >
                    <td className="px-2 py-1">{t.threshold}</td>
                    <td className="text-right px-2 py-1">₱{t.amount.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {row.position === 'Supervisor Reliever' && (
              <p className="text-xs text-amber-700 mt-2 italic">SIC Relievers receive Pro-Rated allowance regardless of tier.</p>
            )}
          </section>
        )}

        {/* Actuals */}
        <section className="mb-5">
          <h4 className="text-xs font-semibold uppercase text-gray-500 mb-2">Actuals</h4>
          <table className="w-full text-sm">
            <tbody className="divide-y divide-gray-100">
              <tr>
                <td className="py-1 text-gray-500">Client Subsidized</td>
                <td className="py-1 text-right font-mono">{formatAllowance(row.client_subsidized)}</td>
              </tr>
              <tr>
                <td className="py-1 text-gray-500">Agency Subsidized</td>
                <td className="py-1 text-right font-mono">{formatAllowance(row.agency_subsidized)}</td>
              </tr>
              {pooledMain?.included.map((i) => (
                <tr key={i.detachment_id}>
                  <td className="py-1 text-gray-500">Recorded on {i.name}</td>
                  <td className="py-1 text-right font-mono">{formatAllowance(String(i.total_actual))}</td>
                </tr>
              ))}
              {!countedOn && (
                <tr className="font-semibold">
                  <td className="py-1 text-gray-700">{pooledMain ? 'Total Actual (pool)' : 'Total Actual'}</td>
                  <td className="py-1 text-right font-mono text-gray-900">
                    {row.total_actual !== null ? formatAllowance(String(row.total_actual)) : '—'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {countedOn && (
            <p className="text-xs text-gray-500 mt-2">Added to {countedOn.mainName}&apos;s Actual (pool).</p>
          )}
        </section>

        {/* Excess / Lacking */}
        {row.excess_lacking !== null && !countedOn && (
          <section className="mb-5">
            <h4 className="text-xs font-semibold uppercase text-gray-500 mb-2">Excess / Lacking</h4>
            <div className={`text-xl font-semibold ${row.excess_lacking < 0 ? 'text-red-600' : row.excess_lacking > 0 ? 'text-green-600' : 'text-gray-700'}`}>
              {row.excess_lacking >= 0 ? '+' : ''}{formatAllowance(String(row.excess_lacking))}
            </div>
            <p className="text-xs text-gray-500 mt-1">{pooledMain ? 'Total Actual (pool) − Standard' : 'Total Actual − Standard'}</p>
          </section>
        )}

        {/* 12-month history */}
        <section>
          <h4 className="text-xs font-semibold uppercase text-gray-500 mb-2">12-month history</h4>
          {row.pool && (
            <p className="text-xs text-gray-500 mb-1">Shows amounts recorded on this detachment only.</p>
          )}
          <AllowanceHistoryChart detachmentId={row.detachment_id} employeeId={row.employee_id} />
        </section>
      </SheetContent>
    </Sheet>
  )
}
