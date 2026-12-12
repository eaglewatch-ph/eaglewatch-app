'use client'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { defaultRange, allowedStages, type CiStatsParams } from '@/lib/ci-stats/params'
import { STAGE_LABEL, CCTV_LABEL, shortDate } from '@/lib/ci-stats/format'
// Ruling 2 (see plan amendments / task instructions): RISK_LABEL / RISK_SWATCH /
// ALL live in components/stats/filter-primitives.tsx since Task 1 — import
// rather than redeclare. The shared map carries an extra 'none' key; CI's
// narrower RiskKey (blue/red/orange/green) indexes it fine.
import { RISK_LABEL } from '@/components/stats/filter-primitives'

export type CiChipKey = 'range' | 'basis' | 'stage' | 'risk' | 'crit' | 'client' | 'area' | 'city' | 'region' | 'pc' | 'det' | 'sa' | 'owner' | 'resolver' | 'type' | 'cctv' | 'photos' | 'video'
export type Chip = { key: CiChipKey; label: string }
type Opts = { clients: { id: string; name: string }[]; sas: { id: string; name: string }[]; owners: { id: string; name: string }[] }
const name = (list: { id: string; name: string }[], id: string) => list.find((x) => x.id === id)?.name ?? id

export function activeCiChips(p: CiStatsParams, o: Opts, today: string): Chip[] {
  const def = defaultRange(today)
  const out: Chip[] = []
  if (p.from !== def.from || p.to !== def.to) out.push({ key: 'range', label: `${shortDate(p.from, false)} – ${shortDate(p.to)}` })
  if (p.basis !== 'incident') out.push({ key: 'basis', label: `By ${p.basis} date` })
  if (p.stage.join() !== allowedStages(p.basis).join()) out.push({ key: 'stage', label: `Stage: ${p.stage.map((s) => STAGE_LABEL[s]).join(', ')}` })
  if (p.risk) out.push({ key: 'risk', label: `Code: ${p.risk.map((r) => RISK_LABEL[r]).join(', ')}` })
  if (p.crit[0] !== 1 || p.crit[1] !== 10) out.push({ key: 'crit', label: `Criticality ${p.crit[0]}–${p.crit[1]}` })
  if (p.client === 'all') out.push({ key: 'client', label: 'All clients' })
  else if (p.client) out.push({ key: 'client', label: `Client: ${name(o.clients, p.client)}` })
  if (p.area) out.push({ key: 'area', label: `Area: ${p.area}` })
  if (p.city) out.push({ key: 'city', label: `City: ${p.city}` })
  if (p.region) out.push({ key: 'region', label: `Region: ${p.region}` })
  if (p.pc) out.push({ key: 'pc', label: `PC: ${p.pc}` })
  if (p.det) out.push({ key: 'det', label: 'Site selected' })
  if (p.sa) out.push({ key: 'sa', label: `SA: ${name(o.sas, p.sa)}` })
  if (p.owner) out.push({ key: 'owner', label: `Owner: ${name(o.owners, p.owner)}` })
  if (p.resolver) out.push({ key: 'resolver', label: `Resolver: ${name(o.owners, p.resolver)}` })
  if (p.type) out.push({ key: 'type', label: `Type: ${p.type.length === 1 ? p.type[0] : `${p.type.length} types`}` })
  if (p.cctv) out.push({ key: 'cctv', label: `CCTV ${CCTV_LABEL[p.cctv].toLowerCase()}` })
  if (p.photos !== null) out.push({ key: 'photos', label: `Photos: ${p.photos ? 'with' : 'none'}` })
  if (p.video !== null) out.push({ key: 'video', label: `Video: ${p.video ? 'with' : 'none'}` })
  return out
}

export function CiFilterChips({ params, options, today, onRemove }: { params: CiStatsParams; options: Opts; today: string; onRemove: (k: CiChipKey) => void }) {
  const chips = activeCiChips(params, options, today)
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
