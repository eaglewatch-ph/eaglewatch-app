// lib/dashboard/anomalies/rules/storm-signal-pure.ts
import { normalizeProvince } from '@/lib/pagasa/provinces'

export type DetachmentPoint = { id: string; name: string; lat: number; lng: number }
export type StormAffected = { id: string; name: string; province: string; level: number }

// canonicalProvinceName now lives with the other province-name helpers in the
// canonical PAGASA service; re-exported here so existing importers are unchanged.
export { canonicalProvinceName } from '@/lib/pagasa/provinces'

/** Detachments whose resolved province currently carries a wind signal.
 *  `signalsByProvince` is keyed by normalizeProvince(name) → level.
 *  `provinceFor` is injected (real impl = lib/pagasa/provinces.resolveProvince). */
export function selectStormAffected(
  dets: DetachmentPoint[],
  signalsByProvince: Map<string, number>,
  provinceFor: (lat: number, lng: number) => string | null,
): StormAffected[] {
  if (signalsByProvince.size === 0) return []
  const out: StormAffected[] = []
  for (const d of dets) {
    const prov = provinceFor(d.lat, d.lng)
    if (!prov) continue
    const level = signalsByProvince.get(normalizeProvince(prov))
    if (level) out.push({ id: d.id, name: d.name, province: prov, level })
  }
  return out
}
