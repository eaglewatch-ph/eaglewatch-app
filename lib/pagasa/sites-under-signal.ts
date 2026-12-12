// lib/pagasa/sites-under-signal.ts
// Pin-aware generalization of selectStormAffected: active geocoded showcase pins
// whose resolved province carries a wind signal, enriched with on-duty/authorized
// for the panel rollup + map ring. Imports provinces.ts → SERVER-side use only;
// the client imports the TyphoonSite/TyphoonRollup TYPES only.
import type { SignalLevel } from './colors'
import { normalizeProvince } from './provinces'

export type TyphoonSite = {
  id: string; name: string; clientId: string | null
  province: string; level: SignalLevel; onDuty: number; authorized: number
  /** A pooled sub (display: the panel shows "pooled" instead of a verdict-style fraction). */
  pooled: boolean
  /** The guards physically at THIS site: a sub's own on-duty, a main's pool total minus its subs' own, otherwise onDuty. The
   *  geographic rollup sums this, so a pool is counted once yet every guard lands in the province they stand in. */
  ownOnDuty: number
}
type LevelBucket = { sites: number; guards: number }
export type TyphoonRollup = { sites: number; guards: number; byLevel: Record<SignalLevel, LevelBucket> }

type Pinnable = { id: string; name: string; clientId: string | null; lat: number; lng: number; onDuty: number; authorized: number; pooled?: boolean
  /** Set on a pooled sub: the main whose pin carries the whole pool total. */
  pooledIntoId?: string | null }

/** Each main's subs' OWN on-duty, summed over ALL pool members of the raw rows (before the geocode filter), so a sub with no
 *  coordinates still comes out of its main's own figure. Mirrors toPinRecord: pooled_into_detachment_id counts only on health 'pooled'. */
export function subsOwnByMain(
  rows: ReadonlyArray<{ health: string | null; on_duty: number | null; pooled_into_detachment_id: string | null }>,
): Map<string, number> {
  const m = new Map<string, number>()
  for (const r of rows) if (r.health === 'pooled' && r.pooled_into_detachment_id) m.set(r.pooled_into_detachment_id, (m.get(r.pooled_into_detachment_id) ?? 0) + (r.on_duty ?? 0))
  return m
}

/** provinceFor is injected (real impl in load.ts = canonicalProvinceName ∘ resolveProvince),
 *  so it returns a canonical name; normalizeProvince(prov) then matches the signal keys.
 *  subsOwn (main id -> Σ its subs' own on-duty) should come from subsOwnByMain(all raw rows) so unmapped subs are included;
 *  when omitted it is derived from the pooled pins given (mapped subs only). */
export function showcaseSitesUnderSignal(
  pins: Pinnable[],
  signalsByProvince: Map<string, SignalLevel>,
  provinceFor: (lat: number, lng: number) => string | null,
  subsOwnInput?: Map<string, number>,
): TyphoonSite[] {
  if (signalsByProvince.size === 0) return []
  // A main pin carries the WHOLE pool's on-duty and a sub pin only its own, so a main's own guards = pool total - its subs'
  // own. The subs' total is needed over ALL pool members (not only the signalled or mapped ones): subs may sit in another
  // province or have no coordinates at all.
  const subsOwn = subsOwnInput ?? new Map<string, number>()
  if (!subsOwnInput) for (const p of pins) if (p.pooled && p.pooledIntoId) subsOwn.set(p.pooledIntoId, (subsOwn.get(p.pooledIntoId) ?? 0) + p.onDuty)
  const out: TyphoonSite[] = []
  for (const p of pins) {
    const prov = provinceFor(p.lat, p.lng)
    if (!prov) continue
    const level = signalsByProvince.get(normalizeProvince(prov))
    if (level) out.push({ id: p.id, name: p.name, clientId: p.clientId, province: prov, level, onDuty: p.onDuty, authorized: p.authorized, pooled: p.pooled ?? false,
      ownOnDuty: p.pooled ? p.onDuty : Math.max(0, p.onDuty - (subsOwn.get(p.id) ?? 0)) })
  }
  return out
}

export function typhoonRollup(sites: TyphoonSite[]): TyphoonRollup {
  const byLevel: Record<SignalLevel, LevelBucket> = {
    1: { sites: 0, guards: 0 }, 2: { sites: 0, guards: 0 }, 3: { sites: 0, guards: 0 },
    4: { sites: 0, guards: 0 }, 5: { sites: 0, guards: 0 },
  }
  let guards = 0
  for (const s of sites) {
    byLevel[s.level].sites++; byLevel[s.level].guards += s.ownOnDuty; guards += s.ownOnDuty
  }
  return { sites: sites.length, guards, byLevel }
}
