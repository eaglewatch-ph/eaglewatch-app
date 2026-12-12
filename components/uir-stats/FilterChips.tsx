'use client'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { defaultRange, type UirStatsParams } from '@/lib/uir-stats/params'
import { UIR_STATUSES } from '@/lib/uir-stats/types'
import { STATUS_LABEL } from '@/lib/uir-stats/format'
import { hourWindow, DOW_LONG } from '@/lib/uir-stats/where-when'

export type ChipKey = 'range' | 'basis' | 'status' | 'risk' | 'client' | 'area' | 'city' | 'region' | 'pc' | 'det' | 'store' | 'sa' | 'guard' | 'reviewer' | 'type' | 'agency' | 'ctrl' | 'photos' | 'gps' | 'hour' | 'dow'
export type Chip = { key: ChipKey; label: string }
type Opts = { clients: { id: string; name: string }[]; sas: { id: string; name: string }[]; reviewers: { id: string; name: string }[] }

const RISK_LABEL: Record<string, string> = { blue: 'Blue', red: 'Red', orange: 'Orange', green: 'Green', none: 'No code' }

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function d(iso: string): string {
  const [, m, day] = iso.split('-').map(Number)
  return `${day} ${MONTH_ABBR[m - 1]}`
}
function yn(v: boolean): string { return v ? 'yes' : 'no' }
function name(list: { id: string; name: string }[], id: string): string { return list.find((x) => x.id === id)?.name ?? id }

export function activeFilterChips(p: UirStatsParams, o: Opts, today: string): Chip[] {
  const def = defaultRange(today)
  const out: Chip[] = []
  if (p.from !== def.from || p.to !== def.to) out.push({ key: 'range', label: `${d(p.from)} – ${d(p.to)} ${p.to.slice(0, 4)}` })
  if (p.basis !== 'incident') out.push({ key: 'basis', label: `By ${p.basis} date` })
  const allStatuses = p.basis === 'decided' ? UIR_STATUSES.filter((s) => s !== 'pending') : [...UIR_STATUSES]
  if (p.status.join() !== allStatuses.join()) out.push({ key: 'status', label: `Status: ${p.status.map((s) => STATUS_LABEL[s]).join(', ')}` })
  if (p.client) out.push({ key: 'client', label: `Client: ${name(o.clients, p.client)}` })
  if (p.area) out.push({ key: 'area', label: `Area: ${p.area}` })
  if (p.city) out.push({ key: 'city', label: `City: ${p.city}` })
  if (p.region) out.push({ key: 'region', label: `Region: ${p.region}` })
  if (p.pc) out.push({ key: 'pc', label: `PC: ${p.pc}` })
  if (p.det) out.push({ key: 'det', label: 'Detachment selected' })
  if (p.store) out.push({ key: 'store', label: 'Store selected' })
  if (p.risk) out.push({ key: 'risk', label: `Risk: ${p.risk.map((r) => RISK_LABEL[r]).join(', ')}` })
  if (p.sa) out.push({ key: 'sa', label: `SA: ${name(o.sas, p.sa)}` })
  if (p.guard) out.push({ key: 'guard', label: 'Guard selected' })
  if (p.reviewer) out.push({ key: 'reviewer', label: `Reviewer: ${name(o.reviewers, p.reviewer)}` })
  if (p.type) out.push({ key: 'type', label: `Type: ${p.type.length === 1 ? p.type[0] : `${p.type.length} types`}` })
  if (p.agency !== null) out.push({ key: 'agency', label: `Agency notified: ${yn(p.agency)}` })
  if (p.ctrl !== null) out.push({ key: 'ctrl', label: `Guard controllable: ${yn(p.ctrl)}` })
  if (p.photos !== null) out.push({ key: 'photos', label: `Photos: ${p.photos ? 'with' : 'none'}` })
  if (p.gps !== null) out.push({ key: 'gps', label: `GPS: ${p.gps ? 'captured' : 'none'}` })
  if (p.hour !== null) out.push({ key: 'hour', label: `Hour: ${hourWindow(p.hour, p.hour + 1)}` })
  if (p.dow !== null) out.push({ key: 'dow', label: `Day: ${DOW_LONG[p.dow - 1]}` })
  return out
}

export function FilterChips({ params, options, today, onRemove }: { params: UirStatsParams; options: Opts; today: string; onRemove: (k: ChipKey) => void }) {
  const chips = activeFilterChips(params, options, today)
  if (!chips.length) return null
  return (
    <div className="flex flex-wrap gap-1.5" aria-label="Active filters">
      {chips.map((c) => (
        <button key={c.key} type="button" onClick={() => onRemove(c.key)} aria-label={`Remove ${c.label}`}
          className={cn(TAP_MD, 'inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-2.5 text-xs font-semibold text-blue-700')}>
          {c.label}<span aria-hidden="true" className="opacity-70">×</span>
        </button>
      ))}
    </div>
  )
}
