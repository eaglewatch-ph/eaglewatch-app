'use client'

import { ChevronDown, Eye, EyeOff } from 'lucide-react'
import Link from 'next/link'
import { StatusChip } from '@/components/ui/status-chip'
import type { NumberDelta } from '@/lib/sa-territories/proposals'
import type { SaGroup } from '@/lib/sa-territories/store-list'
import { TAP_ALWAYS, TAP_ICON_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { countText, figureText, kmChangeText, kmValue, regionBreakdown, rollupState, type RollupState } from './figures'
import NotInAppNote from './NotInAppNote'
import { profileHref, type StoreListCtx } from './StoreDetail'
import StoreRow from './StoreRow'

/** One group of the SA list, with its today-vs-proposed figures in Proposed. */
export interface SaRowModel {
  group: SaGroup
  /** Proposed mode; null in Current. */
  count: { current: number; proposed: number; delta: number } | null
  avgKm: NumberDelta | null
  maxKm: NumberDelta | null
  changed: boolean | null
  /** This SA's group today, for the before / after strip of an SA whose stores change. */
  before: SaGroup | null
}

const ROW_TEST_ID: Record<SaGroup['kind'], string> = {
  sa: 'stats-row',
  label: 'stats-row',
  unassigned: 'unassigned-row',
  needs_review: 'group-row',
  not_in_territories: 'group-row',
}

function strip(before: SaGroup, row: SaRowModel, state: RollupState): [string, string][] {
  const now = row.group.totals
  const fromTo = (a: string, b: string) => `${a} → ${b}`
  return [
    ['Stores', fromTo(String(before.totals.stores), String(now.stores))],
    ['Unfilled posts (roster)', fromTo(figureText(before.totals.unfilled, state), figureText(now.unfilled, state))],
    ['Man-hours / day', fromTo(figureText(before.totals.manHours, state), figureText(now.manHours, state))],
    ['Average km', fromTo(kmValue(before.avgKm), kmValue(row.group.avgKm))],
    ['Farthest km', fromTo(kmValue(before.maxKm), kmValue(row.group.maxKm))],
  ]
}

function Figures({ items }: { items: [string, string][] }) {
  return (
    <dl className="grid grid-cols-3 gap-x-3 gap-y-2 text-sm">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className="break-words font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

export default function SaRow({
  row,
  ctx,
  color,
  shown,
  onToggleShown,
  open,
  onToggle,
  canCreateEmployee,
}: {
  row: SaRowModel
  ctx: StoreListCtx
  color: string
  /** Shown on the map (the eye). */
  shown: boolean
  onToggleShown: (key: string) => void
  open: boolean
  onToggle: (key: string) => void
  canCreateEmployee: boolean
}) {
  const { group, count, before } = row
  const state = rollupState(ctx.rollup)
  const totals = group.totals
  const isSa = group.kind === 'sa' || group.kind === 'label'
  const dq = open && ctx.rollup?.ok ? ctx.rollup.dq.filter((d) => group.stores.some((s) => s.id === d.detId)) : []
  const regions = regionBreakdown(group.byRegion)

  return (
    <li
      data-testid={ROW_TEST_ID[group.kind]}
      data-sa-key={group.key}
      data-changed={row.changed === null ? undefined : String(row.changed)}
      className={cn('border-b', open && 'bg-accent/50')}
    >
      <div className="flex items-start gap-1 pl-1">
        {group.kind === 'not_in_territories' ? (
          <span className="w-11 shrink-0" />
        ) : (
          <button
            type="button"
            data-testid="legend-entry"
            data-legend-key={group.key}
            aria-pressed={shown}
            aria-label={`Show ${group.name} on the map`}
            onClick={() => onToggleShown(group.key)}
            className={cn(TAP_ICON_ALWAYS, 'flex shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent')}
          >
            {shown ? <Eye className="size-4" aria-hidden="true" /> : <EyeOff className="size-4" aria-hidden="true" />}
          </button>
        )}
        <button
          type="button"
          aria-expanded={open}
          onClick={() => onToggle(group.key)}
          className={cn(TAP_ALWAYS, 'grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2 py-2 pr-2 text-left text-sm')}
        >
          <span aria-hidden="true" className="size-3 rounded-full" style={{ backgroundColor: color }} />
          <span className="min-w-0 break-words font-semibold">
            {group.name}{' '}
            <span className="font-normal text-muted-foreground">
              <span data-testid="store-count">{count ? countText(count) : totals.stores}</span> {totals.stores === 1 && !count?.delta ? 'store' : 'stores'}
            </span>
          </span>
          <span>
            {totals.unfilled ? (
              <StatusChip tone="warning" icon="attention">
                {totals.unfilled} unfilled
              </StatusChip>
            ) : null}
          </span>
          <ChevronDown className={cn('size-4 transition-transform', open && 'rotate-180')} aria-hidden="true" />
          <span className="col-start-2 col-end-[-1] min-w-0 break-words text-xs text-muted-foreground">
            {isSa ? (
              <>
                Average <span data-testid="avg-km">{row.avgKm ? kmChangeText(row.avgKm) : kmValue(group.avgKm)}</span>, farthest{' '}
                <span data-testid="max-km">{row.maxKm ? kmChangeText(row.maxKm) : kmValue(group.maxKm)}</span>
              </>
            ) : null}
            {regions ? `${isSa ? ' · ' : ''}${regions}` : ''}
          </span>
        </button>
      </div>
      {group.kind === 'label' ? (
        <p className="pb-1 pl-12" data-testid="stats-create-employee">
          <NotInAppNote canCreate={canCreateEmployee} />
        </p>
      ) : null}
      {before ? (
        <div className="px-3 pb-2" data-testid="before-after">
          <p className="mb-1 text-xs font-medium">Today → proposed</p>
          <Figures items={strip(before, row, state)} />
        </div>
      ) : null}
      {open ? (
        <>
          {isSa ? (
            <div className="space-y-2 border-t px-3 py-2">
              <Figures
                items={[
                  ['Day posts', figureText(totals.dayPosts, state)],
                  ...(ctx.client.dayOnly ? [] : [['Night posts', figureText(totals.nightPosts, state)] as [string, string]]),
                  [`${ctx.client.manHoursBasis === 'scheduled' ? 'Scheduled' : 'Authorized'} man-hours / day`, figureText(totals.manHours, state)],
                  ['Relievers', figureText(totals.relievers, state)],
                  ['Unfilled posts (roster)', figureText(totals.unfilled, state)],
                  ['To fix', figureText(totals.dqCount, state)],
                ]}
              />
              {ctx.canViewEmployees && group.employeeId ? (
                <Link href={profileHref(group.employeeId)} className={cn(TAP_MD, 'inline-flex items-center text-sm text-link underline')}>
                  SA profile
                </Link>
              ) : null}
              {dq.length > 0 ? (
                // Folded: a long list would push the stores below it out of sight.
                <details className="group/fix text-xs text-warning-fg" data-testid="sa-to-fix">
                  <summary className={cn(TAP_ALWAYS, 'flex cursor-pointer items-center gap-1 font-medium [&::-webkit-details-marker]:hidden')}>
                    <ChevronDown className="size-4 -rotate-90 transition-transform group-open/fix:rotate-0" aria-hidden="true" />
                    {dq.length} to fix
                  </summary>
                  <ul className="space-y-1 pb-1">
                    {dq.map((d, i) => (
                      <li key={`${d.detId}-${d.kind}-${d.shift}-${i}`}>
                        <span className="font-medium">{d.store}</span>: {d.detail}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </div>
          ) : null}
          <ul>
            {group.stores.map((s) => (
              <StoreRow key={s.id} store={s} ctx={ctx} showSa={group.kind === 'needs_review'} />
            ))}
          </ul>
        </>
      ) : null}
    </li>
  )
}
