'use client'
import { useState } from 'react'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { SegmentedScroller } from './SegmentedScroller'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { RiskKey } from '@/lib/uir-stats/types'

export const RISK_LABEL: Record<RiskKey, string> = { blue: 'Blue', red: 'Red', orange: 'Orange', green: 'Green', none: 'No code' }
export const RISK_SWATCH: Record<RiskKey, string> = { blue: 'bg-blue-700', red: 'bg-red-600', orange: 'bg-orange-700', green: 'bg-green-700', none: 'bg-gray-400' }
export const ALL = '__all'

export function Label({ children }: { children: string }) {
  return <span className="min-w-[76px] text-[11px] font-semibold uppercase tracking-wide text-gray-500">{children}</span>
}

export function Tri({ label, value, onChange }: { label: string; value: boolean | null; onChange: (v: boolean | null) => void }) {
  return (
    <div className="flex items-center gap-2">
      <Label>{label}</Label>
      <SegmentedScroller>
        <ToggleGroup type="single" value={value === null ? 'any' : value ? 'yes' : 'no'}
          onValueChange={(v) => onChange(v === 'yes' ? true : v === 'no' ? false : null)} aria-label={label}>
          <ToggleGroupItem value="any" className={TAP_MD}>Any</ToggleGroupItem>
          <ToggleGroupItem value="yes" className={TAP_MD}>Yes</ToggleGroupItem>
          <ToggleGroupItem value="no" className={TAP_MD}>No</ToggleGroupItem>
        </ToggleGroup>
      </SegmentedScroller>
    </div>
  )
}

export function SimpleSelect({ label, value, items, onChange, placeholder }: { label: string; value: string | null; items: { value: string; label: string }[]; onChange: (v: string | null) => void; placeholder: string }) {
  return (
    <Select value={value ?? ALL} onValueChange={(v) => onChange(v === ALL ? null : v)}>
      <SelectTrigger className={cn(TAP_MD, 'w-auto min-w-[150px]')} aria-label={label}><SelectValue placeholder={placeholder} /></SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>{placeholder}</SelectItem>
        {items.map((i) => <SelectItem key={i.value} value={i.value}>{i.label}</SelectItem>)}
      </SelectContent>
    </Select>
  )
}

export function TypeMultiSelect({ value, items, onChange }: { value: string[] | null; items: { type: string; risk: string }[]; onChange: (v: string[] | null) => void }) {
  const [open, setOpen] = useState(false)
  const selected = new Set(value ?? [])
  const groups = ['blue', 'red', 'orange', 'green'].map((risk) => ({ risk, items: items.filter((i) => i.risk === risk) }))
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" className={cn(TAP_MD, 'font-normal')} aria-label="Incident type">
          Incident type: <b className="ml-1">{selected.size ? `${selected.size} selected` : `All ${items.length}`}</b>
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[320px] p-0" align="start">
        <Command>
          <CommandInput placeholder="Search incident types…" />
          <CommandList>
            <CommandEmpty>No type found.</CommandEmpty>
            {groups.map((g) => (
              <CommandGroup key={g.risk} heading={`Code ${RISK_LABEL[g.risk as RiskKey]}`}>
                {g.items.map((i) => (
                  <CommandItem key={i.type} value={i.type} onSelect={() => {
                    const next = new Set(selected); next.has(i.type) ? next.delete(i.type) : next.add(i.type)
                    onChange(next.size ? Array.from(next) : null)
                  }} className={TAP_MD}>
                    <span className={cn('mr-2 h-2.5 w-2.5 rounded-sm', RISK_SWATCH[i.risk as RiskKey])} />
                    <span className="flex-1">{i.type}</span>
                    {selected.has(i.type) && <span aria-hidden="true">✓</span>}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
        {selected.size > 0 && <button type="button" className={cn(TAP_MD, 'w-full border-t text-xs text-blue-700')} onClick={() => onChange(null)}>Clear types</button>}
      </PopoverContent>
    </Popover>
  )
}
