'use client'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { SegmentedScroller } from '@/components/stats/SegmentedScroller'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import PeriodFilterChips from '@/components/PeriodFilterChips'
import SaFilterSelect from '@/components/reports/SaFilterSelect'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { compareHasNoPriorData, periodChangePatch } from '@/lib/stats/all-range'
import { PRESETS, autoGroupBy, type UirStatsParams } from '@/lib/uir-stats/params'
import { UIR_STATUSES, RISK_KEYS, type UirStatus, type RiskKey, type GroupBy, type Basis } from '@/lib/uir-stats/types'
import { STATUS_LABEL } from '@/lib/uir-stats/format'
import type { UirStatsOptions } from '@/lib/uir-stats/options'
import { FilterChips, activeFilterChips, type ChipKey } from './FilterChips'
import { Label, Tri, SimpleSelect, TypeMultiSelect, RISK_LABEL, RISK_SWATCH } from '@/components/stats/filter-primitives'

type Props = {
  params: UirStatsParams
  options: UirStatsOptions
  isAdmin: boolean
  selfSaId: string | null
  today: string
  /** PHT date of the earliest visible UIR: enables the All chip. Null/unset: no chip. */
  allStart?: string | null
  counts?: Partial<Record<UirStatus, number>>
  isPending: boolean
  onChange: (patch: Partial<UirStatsParams>) => void
  onRemove: (k: ChipKey) => void
  onReset: () => void
}

function Rows(p: Props) {
  const { params, options, isAdmin, selfSaId, onChange, today } = p
  const isMcdo = !!options.mcdoClientId && params.client === options.mcdoClientId
  return (
    <div className="grid grid-cols-1 gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Label>Period</Label>
        <PeriodFilterChips periodStart={params.from} periodEnd={params.to} onChange={(from, to) => onChange(periodChangePatch(from, to, { allStart: p.allStart, today, current: params }, autoGroupBy))} isPending={p.isPending} today={today} allStart={p.allStart} />
        {PRESETS.map((pr) => (
          <a key={pr.id} href={`?preset=${pr.id}`} className={cn(TAP_MD, 'inline-flex items-center rounded-full border px-3 text-xs text-gray-600 hover:border-blue-300')}>{pr.label}</a>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Label>Group by</Label>
          <SegmentedScroller>
            <ToggleGroup type="single" value={params.by} onValueChange={(v) => v && onChange({ by: v as GroupBy })} aria-label="Group by">
              {(['day', 'week', 'month'] as GroupBy[]).map((g) => <ToggleGroupItem key={g} value={g} className={cn(TAP_MD, 'capitalize')}>{g}</ToggleGroupItem>)}
            </ToggleGroup>
          </SegmentedScroller>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <Label>Date basis</Label>
          <SegmentedScroller>
            <ToggleGroup type="single" value={params.basis} onValueChange={(v) => v && onChange({ basis: v as Basis })} aria-label="Date basis">
              {(['incident', 'submitted', 'decided'] as Basis[]).map((b) => <ToggleGroupItem key={b} value={b} className={cn(TAP_MD, 'capitalize')}>{b}</ToggleGroupItem>)}
            </ToggleGroup>
          </SegmentedScroller>
        </div>
        <button type="button" aria-pressed={params.cmp} onClick={() => onChange({ cmp: !params.cmp })}
          className={cn(TAP_MD, 'rounded-full border px-3 text-xs', params.cmp ? 'border-blue-200 bg-blue-50 font-semibold text-blue-700' : 'text-gray-600')}>
          Compare with previous period{params.cmp ? ' ✓' : ''}
          {params.cmp && compareHasNoPriorData(params.from, p.allStart) && <span className="ml-1 font-normal text-gray-500">(no earlier data)</span>}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Label>Status</Label>
          <SegmentedScroller>
            <ToggleGroup type="multiple" value={params.status} onValueChange={(v) => v.length && onChange({ status: v as UirStatus[] })} aria-label="Status">
              {UIR_STATUSES.map((s) => (
                <ToggleGroupItem key={s} value={s} disabled={params.basis === 'decided' && s === 'pending'} className={TAP_MD}>
                  {STATUS_LABEL[s]}{p.counts?.[s] !== undefined && <b className="ml-1">{p.counts[s]?.toLocaleString('en-PH')}</b>}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </SegmentedScroller>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <Label>Risk code</Label>
          <SegmentedScroller>
            <ToggleGroup type="multiple" value={params.risk ?? [...RISK_KEYS]} onValueChange={(v) => onChange({ risk: v.length === RISK_KEYS.length || v.length === 0 ? null : (v as RiskKey[]) })} aria-label="Risk code">
              {RISK_KEYS.map((r) => (
                <ToggleGroupItem key={r} value={r} className={TAP_MD}><span className={cn('mr-1.5 inline-block h-2.5 w-2.5 rounded-sm', RISK_SWATCH[r])} />{RISK_LABEL[r]}</ToggleGroupItem>
              ))}
            </ToggleGroup>
          </SegmentedScroller>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Label>Where</Label>
        {isAdmin && <SimpleSelect label="Client" value={params.client} placeholder="All clients" items={options.clients.map((c) => ({ value: c.id, label: c.name }))} onChange={(v) => onChange({ client: v, region: null, pc: null })} />}
        <SimpleSelect label="Area" value={params.area} placeholder="All areas" items={options.areas.map((a) => ({ value: a, label: a }))} onChange={(v) => onChange({ area: v })} />
        <SimpleSelect label="City" value={params.city} placeholder="All cities" items={options.cities.map((c) => ({ value: c, label: c }))} onChange={(v) => onChange({ city: v })} />
        {isMcdo && <SimpleSelect label="McDo region" value={params.region} placeholder="All regions" items={options.regions.map((r) => ({ value: r, label: r }))} onChange={(v) => onChange({ region: v })} />}
        {isMcdo && <SimpleSelect label="PC" value={params.pc} placeholder="All PCs" items={options.pcs.map((r) => ({ value: r, label: r }))} onChange={(v) => onChange({ pc: v })} />}
        <DetachmentPicker name="stats_det" defaultValue={params.det ?? ''} placeholder="Store / detachment" searchOpts={{ activeOnly: false }} onChange={(d) => onChange({ det: d?.id ?? null })} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Label>Who</Label>
        <SaFilterSelect value={params.sa ?? ''} onChange={(id) => onChange({ sa: id || null })} options={options.sas} selfId={selfSaId} />
        <EmployeePicker name="stats_guard" defaultValue={params.guard ?? ''} placeholder="Guard" searchOpts={{ activeOnly: false }} onChange={(e) => onChange({ guard: e?.id ?? null })} />
        {isAdmin && <SimpleSelect label="Reviewer" value={params.reviewer} placeholder="Any reviewer" items={options.reviewers.map((r) => ({ value: r.id, label: r.name }))} onChange={(v) => onChange({ reviewer: v })} />}
        <TypeMultiSelect value={params.type} items={options.incidentTypes} onChange={(v) => onChange({ type: v })} />
      </div>
      <div className="flex flex-wrap items-center gap-4">
        <Tri label="Agency notified" value={params.agency} onChange={(v) => onChange({ agency: v })} />
        <Tri label="Guard controllable" value={params.ctrl} onChange={(v) => onChange({ ctrl: v })} />
        <Tri label="Photos" value={params.photos} onChange={(v) => onChange({ photos: v })} />
      </div>
    </div>
  )
}

export function StatsFilterBar(p: Props) {
  // Spec §4: the sheet trigger must show the number of ACTIVE FILTERS the chips
  // row renders — not a raw count of every set param (which always includes
  // from/to/by/basis and is never shown to a sighted user). Deviation from the
  // plan's `chipCount`; see task report.
  const chipCount = activeFilterChips(p.params, p.options, p.today).length
  const filtersLabel = chipCount > 0 ? `Filters (${chipCount})` : 'Filters'
  return (
    <div className="rounded-xl border bg-white p-4 shadow-sm">
      <div className="hidden md:block"><Rows {...p} /></div>
      <div className="md:hidden">
        <Sheet>
          <SheetTrigger asChild><Button variant="outline" className={TAP_MD}>{filtersLabel}</Button></SheetTrigger>
          <SheetContent side="bottom" className="max-h-[85dvh] overflow-y-auto">
            <SheetHeader><SheetTitle>Filters</SheetTitle></SheetHeader>
            <div className="mt-3"><Rows {...p} /></div>
          </SheetContent>
        </Sheet>
      </div>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-dashed pt-3">
        <FilterChips params={p.params} options={p.options} today={p.today} onRemove={p.onRemove} />
        <button type="button" onClick={p.onReset} className={cn(TAP_MD, 'text-xs text-blue-700 hover:underline')}>Reset all</button>
      </div>
      <span className="sr-only">{chipCount} filter{chipCount === 1 ? '' : 's'} active</span>
    </div>
  )
}
