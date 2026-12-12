'use client'

import { useState, useTransition } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import Link from 'next/link'
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'
import { POSITION_SHORT, SUPPORT_POSITIONS } from '@/lib/allowance/types'
import { formatAllowance } from '@/lib/allowance/format'
import { classifyAllowanceStatus, standardToNumber } from '@/lib/allowance/status-rule'
import AllowanceStatusBadge from '@/components/admin/AllowanceStatusBadge'
import DerivedCell from './DerivedCell'
import { upsertAllowance } from './actions'
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { HeadSaChip } from '@/components/sa-home/HeadSaChip'
import { TAP_MD } from '@/lib/ui/tap-target'

interface Props {
  row: ComputedSupervisorRow
  onOpenDrawer: (employeeId: string) => void
  /** Clients this person is head SA of (plain data from the tab loader). Omit / [] = no chip. */
  headClientNames?: string[]
  /** The grant exists but has no effect (not an SA / permanently out) — chip renders greyed. */
  headInactive?: boolean
}

/** Inline-editable cells on this row (+ the derived "Apply Std" action). */
type Field = 'client' | 'agency' | 'standard' | 'apply'

function positionPill(position: ComputedSupervisorRow['position']) {
  const label = POSITION_SHORT[position]
  switch (position) {
    case 'Detachment Commander':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-blue-100 text-blue-800">{label}</span>
    case 'Assistant Detachment Commander':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-purple-100 text-purple-800">{label}</span>
    case 'Supervisor':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-teal-100 text-teal-800">{label}</span>
    case 'Supervisor Reliever':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-amber-100 text-amber-800">{label}</span>
    case 'Safety Marshal':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-orange-100 text-orange-800">{label}</span>
    case 'CCTV':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-sky-100 text-sky-800">{label}</span>
    case 'Security Assistant':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-green-100 text-green-800">{label}</span>
  }
}

function buildHandledTooltip(row: ComputedSupervisorRow): string {
  if (row.handled === null) return ''
  // The tooltip approximation — full sibling math is in compute-pure.ts
  // We show a succinct derivation based on position / shift
  const pooled = row.pool?.kind === 'main-pooled'
  if (row.position === 'Detachment Commander') {
    return pooled
      ? `Pooled headcount (this detachment + its sub-detachments) − 1 (self) − distinct on-DAR supervisors in the pool = ${row.handled}`
      : `Total headcount − 1 (self) − on-DAR siblings = ${row.handled}`
  }
  const shiftLabel = row.shift === 'DS' ? 'DS count' : row.shift === 'NS' ? 'NS count' : 'shift count'
  return pooled
    ? `${shiftLabel} (pooled) − 1 (self) − same-shift supervisors in the pool = ${row.handled}`
    : `${shiftLabel} − 1 (self) − same-shift supervisors = ${row.handled}`
}

function buildStandardTooltip(row: ComputedSupervisorRow): string {
  if (!row.standard || row.standard === 'Pro-Rated') return ''
  return `tier-derived → ${formatAllowance(row.standard)}`
}

function buildTotalTooltip(row: ComputedSupervisorRow): string {
  if (row.pool?.kind === 'main-pooled') {
    return `${formatAllowance(String(row.total_actual))} = this row + ${formatAllowance(String(row.pool.included_total))} recorded on sub-detachments`
  }
  const c = row.client_subsidized ?? '0'
  const a = row.agency_subsidized ?? '0'
  return `${formatAllowance(c)} client + ${formatAllowance(a)} agency = ${formatAllowance(String(row.total_actual))}`
}

function buildExcessTooltip(row: ComputedSupervisorRow): string {
  const total = formatAllowance(String(row.total_actual))
  const std = formatAllowance(row.standard)
  const diff = row.excess_lacking
  const sign = diff !== null && diff > 0 ? '+' : ''
  return `${total} actual − ${std} standard = ${sign}${formatAllowance(String(diff))}`
}

function excessColor(val: number | null): string {
  if (val === null) return 'text-gray-400'
  if (val < 0) return 'text-red-600'
  if (val > 0) return 'text-green-600'
  return 'text-gray-700'
}

export default function AllowanceRow({ row, onOpenDrawer, headClientNames = [], headInactive = false }: Props) {
  const isSA = row.position === 'Security Assistant'
  const isSIC = row.position === 'Supervisor Reliever'
  // Support roles (Safety Marshal / CCTV) hold a fixed post, so there is no
  // headcount to tier off. Their Standard is a custom per-detachment amount
  // typed straight into this row — the only place standard_override is
  // editable, because for every other position it would silently mask the
  // tier math.
  const isSupport = SUPPORT_POSITIONS.has(row.position)
  const openDrawer = () => onOpenDrawer(row.employee_id)
  // Pool context (plan E2): which of the three pooled shapes this row is, if any.
  const pool = row.pool ?? null
  const countedOn = pool?.kind === 'counted-on-main' ? pool : null
  const pooledMain = pool?.kind === 'main-pooled' ? pool : null
  const poolNote = pool?.kind === 'sub-own-scope' ? pool : null
  const mainHref = (id: string) => `/dashboard/admin/clients/detachments/${id}?tab=supervisors`

  const [client, setClient] = useState(row.client_subsidized ?? '')
  const [agency, setAgency] = useState(row.agency_subsidized ?? '')
  const [customStd, setCustomStd] = useState(row.standard_override ?? '')
  const [savingField, setSavingField] = useState<Field | null>(null)
  const [saveMsg, setSaveMsg] = useState<{ kind: 'ok' | 'error'; field: Field; text: string } | null>(null)
  const flashTimer = useResetTimer()
  const [, startTransition] = useTransition()

  // Apply Standard: visible when standard is numeric, client is numeric, and excess != 0
  const stdNum = parseFloat((row.standard ?? '').replace(/[^\d.-]/g, ''))
  const clientNum = parseFloat(client.replace(/[^\d.-]/g, ''))
  // On a pooled main the subs' recorded money is part of the Actual, so Apply Std only fills the remainder.
  const otherActual = pooledMain?.included_total ?? 0
  const canApply = Number.isFinite(stdNum) && Number.isFinite(clientNum) && row.excess_lacking !== 0 && !countedOn

  // The agency amount that makes Excess = 0, rounded to centavos so float noise (1499.6000000000001) never reaches the input or the DB.
  const targetAgency = Math.round((stdNum - clientNum - otherActual) * 100) / 100
  // Money already recorded (client here + subs' amounts) above the Standard: there is nothing to top up, and a negative agency is never valid.
  const applyBlocked = targetAgency < 0
  const applyBlockedId = `apply-blocked-${row.employee_id}`

  const handleApplyStandard = () => {
    if (applyBlocked) return
    const targetAgencyStr = String(targetAgency)
    setSavingField('apply')
    flashTimer.cancel()
    setSaveMsg(null)
    startTransition(async () => {
      const result = await upsertAllowance({
        detachment_id: row.detachment_id,
        employee_id: row.employee_id,
        client_subsidized: row.client_subsidized ?? null,
        agency_subsidized: targetAgencyStr,
        count_override: row.count_override,
        standard_override: row.standard_override,
      })
      setSavingField(null)
      if ('error' in result) {
        flashTimer.cancel()
        setSaveMsg({ kind: 'error', field: 'apply', text: result.error })
      } else {
        setAgency(targetAgencyStr)
        setSaveMsg({ kind: 'ok', field: 'apply', text: 'Applied' })
        flashTimer.after(() => setSaveMsg(null), 2000)
      }
    })
  }

  const normalize = (s: string): string | null => {
    const trimmed = s.trim()
    return trimmed === '' ? null : trimmed
  }

  const handleBlur = (field: 'client' | 'agency' | 'standard', newValue: string) => {
    const initial =
      field === 'client' ? (row.client_subsidized ?? '')
      : field === 'agency' ? (row.agency_subsidized ?? '')
      : (row.standard_override ?? '')
    if (newValue.trim() === initial.trim()) return // no change

    setSavingField(field)
    flashTimer.cancel()
    setSaveMsg(null)
    startTransition(async () => {
      const result = await upsertAllowance({
        detachment_id: row.detachment_id,
        employee_id: row.employee_id,
        client_subsidized: field === 'client' ? normalize(newValue) : (row.client_subsidized ?? null),
        agency_subsidized: field === 'agency' ? normalize(newValue) : (row.agency_subsidized ?? null),
        count_override: row.count_override,
        standard_override: field === 'standard' ? normalize(newValue) : row.standard_override,
      })
      setSavingField(null)
      if ('error' in result) {
        flashTimer.cancel()
        setSaveMsg({ kind: 'error', field, text: result.error })
        // Revert local state on error
        if (field === 'client') setClient(row.client_subsidized ?? '')
        else if (field === 'agency') setAgency(row.agency_subsidized ?? '')
        else setCustomStd(row.standard_override ?? '')
      } else {
        setSaveMsg({ kind: 'ok', field, text: 'Saved' })
        // Clear ok message after 2s
        flashTimer.after(() => setSaveMsg(null), 2000)
      }
    })
  }

  const badgeStatus = classifyAllowanceStatus(row.excess_lacking, standardToNumber(row.standard))
  const badgeTooltip = (() => {
    if (countedOn) return `Allowance health: graded on ${countedOn.mainName}`
    if (badgeStatus === 'gray') {
      if (isSupport && !row.standard) return 'Allowance health: set a custom Standard for this support role to grade it'
      if (row.excess_lacking === null) return 'Allowance health: no data yet (fill Client/Agency to grade)'
      if (row.standard === 'Pro-Rated') return 'Allowance health: Pro-Rated row, not graded'
      return 'Allowance health: standard not available'
    }
    const pct = row.excess_lacking !== null && standardToNumber(row.standard)
      ? `${Math.round(Math.abs(row.excess_lacking) / standardToNumber(row.standard)! * 100)}%`
      : ''
    const labels = { green: 'Healthy', yellow: 'Watch', red: 'Off-target' } as const
    return `Allowance health: ${labels[badgeStatus]} (${pct} off standard)`
  })()

  return (
    <tr className={isSA ? 'bg-gray-50/40' : undefined}>
      {/* Position */}
      <td className="px-3 py-2">{positionPill(row.position)}</td>

      {/* Person + health badge */}
      <td className={`px-3 py-2 text-gray-800 sticky left-0 z-10 border-r border-gray-100 ${isSA ? 'bg-gray-50' : 'bg-white'}`}>
        <span className="inline-flex items-center gap-2">
          <AllowanceStatusBadge status={badgeStatus} tooltip={badgeTooltip} />
          {row.full_name}
          <HeadSaChip clientNames={headClientNames} inactive={headInactive} />
        </span>
        {poolNote && (
          <span className="block text-[11px] text-amber-700">
            This sub&apos;s guards are also counted in {poolNote.mainName}&apos;s pool
            {poolNote.reason === 'has-override' ? ' (this row has its own override, so it is judged here)' : ''}.
          </span>
        )}
      </td>

      {/* Handled */}
      <td className="px-3 py-2 text-right">
        {isSA || isSupport ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="text-gray-400 italic text-xs cursor-help">n/a</span>
            </TooltipTrigger>
            <TooltipContent side="top">
              {isSupport
                ? `A ${row.position} holds a fixed post, not a guard headcount — nothing to count or tier.`
                : 'Security Assistants are not on DAR — Handled is not applicable.'}
            </TooltipContent>
          </Tooltip>
        ) : countedOn ? (
          <span className="text-gray-400">—</span>
        ) : row.handled !== null && row.handled < 0 ? (
          <DerivedCell
            display={<span className="font-semibold text-gray-400">—</span>}
            tooltip="Shift not set — headcount can't be scoped."
            onClickDrawer={openDrawer}
          />
        ) : row.handled !== null ? (
          <DerivedCell
            display={<span className="font-semibold">{row.handled}</span>}
            tooltip={buildHandledTooltip(row)}
            onClickDrawer={openDrawer}
          />
        ) : (
          <span className="text-gray-400">—</span>
        )}
      </td>

      {/* Standard */}
      <td className="px-3 py-2 text-right">
        {countedOn ? (
          <Link
            href={mainHref(countedOn.mainId)}
            className={cn(TAP_MD, 'inline-flex items-center text-xs italic text-blue-700 hover:underline')}
          >
            Counted on {countedOn.mainName}
          </Link>
        ) : isSA ? (
          <span className="text-gray-400 italic text-xs">n/a</span>
        ) : isSupport ? (
          // Custom per-detachment amount — the rate is negotiated site by site,
          // so there is nothing to derive. This writes standard_override, which
          // then feeds Excess/Lacking exactly like a tier-derived Standard.
          <>
            <label htmlFor={`standard-${row.employee_id}`} className="sr-only">
              Custom standard allowance for {row.full_name}
            </label>
            <input
              id={`standard-${row.employee_id}`}
              name="standard_override"
              type="text"
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              value={customStd}
              onChange={(e) => setCustomStd(e.target.value)}
              onBlur={(e) => handleBlur('standard', e.target.value)}
              // When nothing is typed, row.standard still carries the house rate
              // from Settings → show it as the placeholder so the cell reads as
              // "this is what applies" rather than "empty".
              placeholder={row.standard ? formatAllowance(row.standard) : 'Set amount…'}
              title={
                row.standard_override
                  ? `Custom allowance for this ${row.position} at this detachment (overrides the default rate in Settings).`
                  : row.standard
                    ? `Using the default ${row.position} rate from Settings → Allowance Tiers. Type an amount to override it here.`
                    : `No default rate set for ${row.position}. Type an amount, or set a house rate in Settings → Allowance Tiers.`
              }
              aria-busy={savingField === 'standard'}
              className={cn(TAP_MD, 'w-full text-right border border-dashed border-gray-300 rounded px-2 py-1 text-base md:text-sm placeholder:text-gray-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
            />
            {!row.standard_override && row.standard && (
              <span className="block text-[10px] text-gray-400 text-right mt-0.5">default rate</span>
            )}
            <RowStatus saving={savingField === 'standard'} msg={saveMsg?.field === 'standard' ? saveMsg : null} />
          </>
        ) : isSIC ? (
          <span className="text-amber-700 italic text-xs">Pro-Rated</span>
        ) : row.standard !== null ? (
          <DerivedCell
            display={<span className="font-semibold">{formatAllowance(row.standard)}</span>}
            tooltip={buildStandardTooltip(row)}
            onClickDrawer={openDrawer}
          />
        ) : (
          <span className="text-gray-400">—</span>
        )}
      </td>

      {/* Client Subsidized */}
      <td className="px-3 py-2">
        <label htmlFor={`client-${row.employee_id}`} className="sr-only">
          Client subsidized amount for {row.full_name}
        </label>
        <input
          id={`client-${row.employee_id}`}
          name="client_subsidized"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={client}
          onChange={(e) => setClient(e.target.value)}
          onBlur={(e) => handleBlur('client', e.target.value)}
          placeholder="e.g. 1500…"
          aria-busy={savingField === 'client'}
          className={cn(TAP_MD, 'w-full text-right border border-gray-200 rounded px-2 py-1 text-base md:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
        />
        <RowStatus saving={savingField === 'client'} msg={saveMsg?.field === 'client' ? saveMsg : null} />
      </td>

      {/* Agency Subsidized */}
      <td className="px-3 py-2">
        <div className="flex items-center gap-1">
          <label htmlFor={`agency-${row.employee_id}`} className="sr-only">
            Agency subsidized amount for {row.full_name}
          </label>
          <input
            id={`agency-${row.employee_id}`}
            name="agency_subsidized"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            value={agency}
            onChange={(e) => setAgency(e.target.value)}
            onBlur={(e) => handleBlur('agency', e.target.value)}
            placeholder="e.g. 1500…"
            aria-busy={savingField === 'agency'}
            className={cn(TAP_MD, 'w-full text-right border border-gray-200 rounded px-2 py-1 text-base md:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
          />
          {canApply && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={handleApplyStandard}
                  disabled={savingField === 'apply'}
                  aria-disabled={applyBlocked || undefined}
                  aria-describedby={applyBlocked ? applyBlockedId : undefined}
                  className={cn(TAP_MD, 'text-xs text-blue-600 hover:underline whitespace-nowrap disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded px-1', applyBlocked && 'opacity-50 cursor-not-allowed no-underline hover:no-underline')}
                >
                  {savingField === 'apply' ? 'Applying…' : 'Apply Std'}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">
                {applyBlocked
                  ? `Nothing to apply: the amounts already recorded${otherActual > 0 ? ' (including the sub-detachments)' : ''} are above the Standard, so agency would have to be negative.`
                  : `Set agency to ${formatAllowance(String(targetAgency))} so Excess = 0`}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
        {/* The tooltip above is hover/focus only; a phone or a screen reader needs the reason as permanent text. */}
        {canApply && applyBlocked && (
          <p id={applyBlockedId} data-testid="apply-blocked-hint" className="mt-0.5 text-[11px] text-amber-700">
            Nothing to apply: the recorded amounts{otherActual > 0 ? ' (including the sub-detachments)' : ''} are already above the Standard.
          </p>
        )}
        <RowStatus
          saving={savingField === 'agency' || savingField === 'apply'}
          msg={saveMsg?.field === 'agency' || saveMsg?.field === 'apply' ? saveMsg : null}
        />
      </td>

      {/* Total Actual */}
      <td className="px-3 py-2 text-right">
        {countedOn ? (
          <span className="text-gray-500" title={`Added to ${countedOn.mainName}'s Actual (pool)`}>
            {countedOn.own_total_actual !== null ? formatAllowance(String(countedOn.own_total_actual)) : '—'}
          </span>
        ) : row.total_actual !== null ? (
          <>
            <DerivedCell
              display={<span className="font-semibold">{formatAllowance(String(row.total_actual))}</span>}
              tooltip={buildTotalTooltip(row)}
              onClickDrawer={openDrawer}
            />
            {pooledMain && pooledMain.included_total > 0 && (
              <span className="block text-[10px] text-gray-500">
                {`Actual (pool) · includes ${formatAllowance(String(pooledMain.included_total))} recorded on ${pooledMain.included.map((i) => i.name).join(', ')}`}
              </span>
            )}
          </>
        ) : (
          <span className="text-gray-400">—</span>
        )}
      </td>

      {/* Excess / Lacking */}
      <td className="px-3 py-2 text-right">
        {row.excess_lacking !== null ? (
          <DerivedCell
            display={<span className={`font-semibold ${excessColor(row.excess_lacking)}`}>{formatAllowance(String(row.excess_lacking))}</span>}
            tooltip={buildExcessTooltip(row)}
            onClickDrawer={openDrawer}
            className={excessColor(row.excess_lacking)}
          />
        ) : (
          <span className="text-gray-400">—</span>
        )}
      </td>
    </tr>
  )
}

// Inline save-status with proper live regions.
// role="status" + aria-live="polite" for success ("Saved"),
// role="alert" for errors (assertive announce).
function RowStatus({
  saving,
  msg,
}: {
  saving: boolean
  msg: { kind: 'ok' | 'error'; text: string } | null
}) {
  if (saving) {
    return (
      <span role="status" aria-live="polite" className="text-xs text-gray-400 ml-1">
        Saving…
      </span>
    )
  }
  if (!msg) {
    // Empty live region so future updates get announced
    return <span role="status" aria-live="polite" className="sr-only" />
  }
  if (msg.kind === 'ok') {
    return (
      <span role="status" aria-live="polite" className="text-xs text-green-600 ml-1">
        {msg.text}
      </span>
    )
  }
  return (
    <span role="alert" className="text-xs text-red-600 ml-1">
      Error: {msg.text}
    </span>
  )
}
