'use client'
import { useState } from 'react'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { Button } from '@/components/ui/button'
import PeriodFilterChips from '@/components/PeriodFilterChips'
import SaFilterSelect from '@/components/reports/SaFilterSelect'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
// Ruling 2: import the shared primitives instead of redeclaring RISK_LABEL /
// RISK_SWATCH / ALL — Task 1 moved them into filter-primitives.tsx.
import { Label, Tri, SimpleSelect, TypeMultiSelect, RISK_LABEL, RISK_SWATCH } from '@/components/stats/filter-primitives'
import { SegmentedScroller } from '@/components/stats/SegmentedScroller'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { compareHasNoPriorData, periodChangePatch } from '@/lib/stats/all-range'
import { PRESETS, allowedStages, autoGroupBy, type CiStatsParams } from '@/lib/ci-stats/params'
import { STAGES, RISK_KEYS, CCTV_FILTERS, type Stage, type RiskKey, type GroupBy, type Basis, type CctvFilter } from '@/lib/ci-stats/types'
import { STAGE_LABEL, CCTV_LABEL } from '@/lib/ci-stats/format'
import type { CiStatsOptions } from '@/lib/ci-stats/options'
import { CiFilterChips, activeCiChips, type CiChipKey } from './CiFilterChips'

type Props = {
  params: CiStatsParams; options: CiStatsOptions; isAdmin: boolean; today: string
  /** PHT date of the earliest visible incident: enables the All chip. Null/unset: no chip. */
  allStart?: string | null
  counts?: Partial<Record<Stage, number>>; isPending: boolean
  onChange: (patch: Partial<CiStatsParams>) => void; onRemove: (k: CiChipKey) => void; onReset: () => void
}

function Rows(p: Props) {
  const { params, options, isAdmin, onChange, today } = p
  const isMcdo = params.client === null || (!!options.mcdoClientId && params.client === options.mcdoClientId)
  const allowed = allowedStages(params.basis)
  // Two halves of one fix, both required — measured at 390px with a headless
  // browser, not assumed:
  //   1. A bare `grid` has no column template, so its implicit `auto` track is
  //      sized to the MIN-CONTENT of its widest child. This is the top-level
  //      container of the side="bottom" mobile Filters sheet, so the Stage
  //      group's 404px stretched ALL FIVE rows to 404px inside a 358px box.
  //      `grid-cols-1` (= `repeat(1, minmax(0, 1fr))`) makes the track follow
  //      the container instead of the content.
  //   2. That alone is NOT enough. A joined ToggleGroup can never wrap (items
  //      share borders; only the first and last are rounded), so its min-content
  //      width IS its full width — with the stage counts the group is 404px on
  //      its own and the sheet still scrolled 30px sideways. Content that
  //      genuinely cannot shrink has to scroll in place: SegmentedScroller.
  // Measured hidden-px inside the sheet, before -> after: 414px 6->0, 390px
  // 30->0, 375px 45->0, 360px 60->0, 320px 100->0. Same shape as
  // components/uir-stats/StatsFilterBar.tsx, which already guards all four of
  // its groups this way.
  return (
    <div className="grid grid-cols-1 gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Label>Period</Label>
        <PeriodFilterChips periodStart={params.from} periodEnd={params.to} onChange={(from, to) => onChange(periodChangePatch(from, to, { allStart: p.allStart, today, current: params }, autoGroupBy))} isPending={p.isPending} today={today} allStart={p.allStart} />
        {PRESETS.map((pr) => <a key={pr.id} href={`?preset=${pr.id}`} className={cn(TAP_MD, 'inline-flex items-center rounded-full border px-3 text-xs text-gray-600 hover:border-blue-300')}>{pr.label}</a>)}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Label>Group by</Label>
          <SegmentedScroller>
            <ToggleGroup type="single" value={params.by} onValueChange={(v) => v && onChange({ by: v as GroupBy })} aria-label="Group by">
              {(['day', 'week', 'month'] as GroupBy[]).map((g) => <ToggleGroupItem key={g} value={g} className={TAP_MD}>{g[0].toUpperCase() + g.slice(1)}</ToggleGroupItem>)}
            </ToggleGroup>
          </SegmentedScroller>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <Label>Basis</Label>
          <SegmentedScroller>
            <ToggleGroup type="single" value={params.basis} onValueChange={(v) => v && onChange({ basis: v as Basis, stage: allowedStages(v as Basis).filter((s) => params.stage.includes(s)) })} aria-label="Date basis">
              {(['incident', 'filed', 'resolved', 'emailed'] as Basis[]).map((b) => <ToggleGroupItem key={b} value={b} className={TAP_MD}>{b[0].toUpperCase() + b.slice(1)}</ToggleGroupItem>)}
            </ToggleGroup>
          </SegmentedScroller>
        </div>
        {/* Bare `<input type="checkbox">` fails lint:tap — WebKit gives it no
            reliable 44px box of its own. Matching CheckRow's idiom
            (SAInspectionSPForm.tsx): the input is `sr-only`, the LABEL carries
            the tap target (TAP_MD), and a plain span stands in as the visible
            checked/unchecked indicator. */}
        <label className={cn(TAP_MD, 'inline-flex cursor-pointer items-center gap-2 text-sm')}>
          <input type="checkbox" checked={params.cmp} onChange={(e) => onChange({ cmp: e.target.checked })} className="sr-only peer" />
          <span aria-hidden="true" className={cn('flex h-4 w-4 flex-none items-center justify-center rounded border', 'peer-focus-visible:ring-2 peer-focus-visible:ring-blue-500 peer-focus-visible:ring-offset-1', params.cmp ? 'border-blue-600 bg-blue-600' : 'border-gray-300 bg-white')}>
            {params.cmp && <svg className="h-3 w-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}><path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" /></svg>}
          </span>
          Compare with previous period
          {params.cmp && compareHasNoPriorData(params.from, p.allStart) && <span className="text-xs text-gray-500">(no earlier data to compare)</span>}
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Label>Stage</Label>
          <SegmentedScroller>
            <ToggleGroup type="multiple" value={params.stage} onValueChange={(v) => onChange({ stage: (v as Stage[]).length ? (v as Stage[]) : allowed })} aria-label="Stage">
              {STAGES.map((s) => (
                <ToggleGroupItem key={s} value={s} disabled={!allowed.includes(s)} className={TAP_MD}>
                  {STAGE_LABEL[s]}{p.counts?.[s] != null && <span className="ml-1 text-gray-500">{p.counts[s]?.toLocaleString('en-PH')}</span>}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </SegmentedScroller>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <Label>Code</Label>
          <SegmentedScroller>
            <ToggleGroup type="multiple" value={params.risk ?? [...RISK_KEYS]} onValueChange={(v) => onChange({ risk: (v as RiskKey[]).length && v.length < RISK_KEYS.length ? (v as RiskKey[]) : null })} aria-label="Risk code">
              {RISK_KEYS.map((r) => <ToggleGroupItem key={r} value={r} className={TAP_MD}><span className={cn('mr-1.5 inline-block h-2.5 w-2.5 rounded-sm', RISK_SWATCH[r])} />{RISK_LABEL[r]}</ToggleGroupItem>)}
            </ToggleGroup>
          </SegmentedScroller>
        </div>
        <Label>Criticality</Label>
        <select value={`${params.crit[0]}-${params.crit[1]}`} onChange={(e) => { const [a, b] = e.target.value.split('-').map(Number); onChange({ crit: [a, b] }) }} aria-label="Criticality range"
          className={cn(TAP_SELECT_MD, 'rounded border border-gray-300 bg-white px-2 text-base md:text-sm')}>
          <option value="1-10">Any (1–10)</option><option value="1-3">Minor 1–3</option><option value="4-6">Moderate 4–6</option><option value="7-8">Serious 7–8</option><option value="9-10">Severe 9–10</option><option value="7-10">Serious or worse 7–10</option>
        </select>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Label>Place</Label>
        {/* Ruling 3: the client select has a third state ('all' = every client)
            that the generic SimpleSelect sentinel (ALL = '__all') does not
            represent, so the items list intentionally spells it with the
            literal 'all' rather than ALL. The `value` fallback must match
            that same literal — falling back to ALL when mcdoClientId hasn't
            resolved matched no real item and silently rendered the select's
            built-in placeholder text instead of a selectable state. */}
        <SimpleSelect label="Client" value={params.client === null ? (options.mcdoClientId ?? 'all') : params.client} placeholder="Client"
          items={[{ value: 'all', label: 'All clients' }, ...options.clients.map((c) => ({ value: c.id, label: c.name }))]}
          onChange={(v) => onChange({ client: v === options.mcdoClientId ? null : v, region: null, pc: null })} />
        <SimpleSelect label="Area" value={params.area} items={options.areas.map((a) => ({ value: a, label: a }))} onChange={(v) => onChange({ area: v })} placeholder="All areas" />
        <SimpleSelect label="City" value={params.city} items={options.cities.map((c) => ({ value: c, label: c }))} onChange={(v) => onChange({ city: v })} placeholder="All cities" />
        {isMcdo && <SimpleSelect label="Region" value={params.region} items={options.regions.map((r) => ({ value: r, label: r }))} onChange={(v) => onChange({ region: v })} placeholder="All regions" />}
        {isMcdo && <SimpleSelect label="PC" value={params.pc} items={options.pcs.map((r) => ({ value: r, label: r }))} onChange={(v) => onChange({ pc: v })} placeholder="All PCs" />}
        <DetachmentPicker name="stats_det" defaultValue={params.det ?? ''} placeholder="Site" searchOpts={{ activeOnly: false }} onChange={(d) => onChange({ det: d?.id ?? null })} />
      </div>
      {isAdmin && (
        <div className="flex flex-wrap items-center gap-2">
          <Label>People</Label>
          <SaFilterSelect value={params.sa ?? ''} onChange={(v) => onChange({ sa: v || null })} options={options.sas} placeholder="All SAs" />
          <SimpleSelect label="Owner" value={params.owner} items={options.owners.map((u) => ({ value: u.id, label: u.name }))} onChange={(v) => onChange({ owner: v })} placeholder="All owners" />
          <SimpleSelect label="Resolver" value={params.resolver} items={options.resolvers.map((u) => ({ value: u.id, label: u.name }))} onChange={(v) => onChange({ resolver: v })} placeholder="All resolvers" />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <Label>Type</Label>
        <TypeMultiSelect value={params.type} items={options.incidentTypes} onChange={(v) => onChange({ type: v })} />
        <SimpleSelect label="CCTV" value={params.cctv} items={CCTV_FILTERS.map((c) => ({ value: c, label: CCTV_LABEL[c] }))} onChange={(v) => onChange({ cctv: (v as CctvFilter | null) })} placeholder="CCTV: any" />
        <Tri label="Photos" value={params.photos} onChange={(v) => onChange({ photos: v })} />
        <Tri label="Video" value={params.video} onChange={(v) => onChange({ video: v })} />
      </div>
    </div>
  )
}

export function CiStatsFilterBar(p: Props) {
  const [open, setOpen] = useState(false)
  const n = activeCiChips(p.params, p.options, p.today).length
  return (
    <div className="grid gap-2 rounded-xl border border-gray-200 bg-white p-3 md:p-4">
      <div className="hidden md:block"><Rows {...p} /></div>
      <div className="md:hidden">
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger asChild><Button variant="outline" className={cn(TAP_MD, 'sticky top-2 z-10 w-full')}>Filters{n ? ` (${n})` : ''}</Button></SheetTrigger>
          <SheetContent side="bottom" className="max-h-[85dvh] overflow-y-auto"><SheetHeader><SheetTitle>Filters</SheetTitle></SheetHeader><div className="py-3"><Rows {...p} /></div></SheetContent>
        </Sheet>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CiFilterChips params={p.params} options={p.options} today={p.today} onRemove={p.onRemove} />
        {n > 0 && <button type="button" onClick={p.onReset} className={cn(TAP_MD, 'text-xs font-medium text-blue-700 hover:underline')}>Reset all</button>}
      </div>
    </div>
  )
}
