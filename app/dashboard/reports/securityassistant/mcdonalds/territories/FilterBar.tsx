'use client'

import { useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { TerritoryClientConfig } from '@/lib/sa-territories/clients'
import { facetFilterFromParam, facetFilterToParam } from '@/lib/sa-territories/region'
import type { TerritoryRollup } from '@/lib/sa-territories/types'
import { TAP_ALWAYS, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { rollupState } from './figures'
import type { useListFilters } from './useListFilters'

const SELECT = cn(TAP_SELECT_MD, 'max-w-full rounded-md border border-input bg-background px-2 text-sm disabled:opacity-50')

function Select({ label, value, onChange, disabled, children }: { label: string; value: string; onChange: (v: string) => void; disabled?: boolean; children: ReactNode }) {
  return (
    <select aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} className={SELECT}>
      {children}
    </select>
  )
}

function Check({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className={cn(TAP_ALWAYS, 'flex items-center gap-2 text-sm', disabled && 'opacity-50')}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="h-5 w-5 md:h-4 md:w-4" />
      {label}
    </label>
  )
}

export default function FilterBar({
  client,
  state: { filters, regions, groups, brands, update, search, clear, query },
  rollup,
}: {
  client: TerritoryClientConfig
  state: ReturnType<typeof useListFilters>
  rollup: TerritoryRollup | null
}) {
  const [more, setMore] = useState(false)
  const ready = rollup?.ok ? rollup : null
  const off = ready === null
  const moreCount = [filters.shift !== 'all', filters.hours !== 'all', filters.issuesOnly, filters.noWindowOnly].filter(Boolean).length
  const lengths = [
    ...new Set([
      ...(ready?.stores.flatMap((s) => [s.dayHours, s.nightHours]).filter((h): h is number => h != null) ?? []),
      ...(filters.hours === 'all' ? [] : [filters.hours]),
    ]),
  ].sort((a, b) => a - b)
  const brandValues = [...new Set([...(brands ?? []), ...(filters.brand === 'all' ? [] : [filters.brand])])]

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          type="search"
          aria-label="Search store, city or SA"
          placeholder="Search store, city or SA"
          value={filters.q}
          onChange={(e) => search(e.target.value)}
          className={cn(TAP_SELECT_MD, 'min-w-0 flex-[1_1_200px] md:max-w-xs')}
        />
        <Select label="Region" value={facetFilterToParam(filters.region)} onChange={(v) => update({ region: facetFilterFromParam(v, regions) })}>
          {regions.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label} ({o.count})
            </option>
          ))}
        </Select>
        {client.showGroupFacet && groups.some((o) => o.filter.kind === 'value') ? (
          <Select label="McDo group" value={facetFilterToParam(filters.group)} onChange={(v) => update({ group: facetFilterFromParam(v, groups) })}>
            {groups.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label} ({o.count})
              </option>
            ))}
          </Select>
        ) : null}
        {client.hasBrandFacet ? (
          <Select label="Brand" value={filters.brand} disabled={off} onChange={(brand) => update({ brand })}>
            <option value="all">All brands</option>
            {brandValues.map((b) => (
              <option key={b} value={b}>
                {b}
              </option>
            ))}
          </Select>
        ) : null}
        <Button type="button" variant="outline" size="sm" aria-expanded={more} className={cn(TAP_MD)} onClick={() => setMore((m) => !m)}>
          {moreCount ? `More filters (${moreCount})` : 'More filters'}
        </Button>
        {query ? (
          <Button type="button" variant="link" size="sm" className={cn(TAP_MD)} onClick={clear}>
            Clear filters
          </Button>
        ) : null}
      </div>
      {more ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {client.dayOnly ? null : (
            <>
              <Select label="Shift" value={filters.shift} disabled={off} onChange={(v) => update({ shift: v === 'day' || v === 'night' ? v : 'all' })}>
                <option value="all">Any shift</option>
                <option value="day">Has day</option>
                <option value="night">Has night</option>
              </Select>
              <Select label="Shift length" value={String(filters.hours)} disabled={off} onChange={(v) => update({ hours: v === 'all' ? 'all' : Number(v) })}>
                <option value="all">Any length</option>
                {lengths.map((h) => (
                  <option key={h} value={String(h)}>
                    {h} hours
                  </option>
                ))}
              </Select>
            </>
          )}
          <Check label="Only stores with a problem" checked={filters.issuesOnly} disabled={off} onChange={(issuesOnly) => update({ issuesOnly })} />
          <Check label="Only stores with no shift times" checked={filters.noWindowOnly} disabled={off} onChange={(noWindowOnly) => update({ noWindowOnly })} />
          {off ? (
            <p className="text-xs text-muted-foreground">
              {rollupState(rollup) === 'loading' ? 'Available once hours and guards load.' : 'Not available: hours and guards could not load.'}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
