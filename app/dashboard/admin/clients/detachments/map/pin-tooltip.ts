// Pure hover-label text for a map pin. Coverage lens → "On duty X/Y · N short".
// Workforce lens → name + non-zero bucket composition (+ stale-RTB flag).
// Numberless / empty pins → name only. NO Leaflet imports — client-safe, unit-tested.
import type { LensPin } from '@/lib/map-lenses/types'
import { BUCKET_META } from '@/lib/map-lenses/buckets'

export function pinTooltipText(
  pin: Pick<LensPin, 'name'> & Partial<Pick<LensPin, 'coverage' | 'composition' | 'staleRtb'>>,
): string {
  // Coverage lens (precedence): "On duty X/Y" + "· N short" when undermanned.
  const c = pin.coverage
  if (c && c.authorized > 0) {
    const short = Math.max(0, c.authorized - c.onDuty)
    const cov = `On duty ${c.onDuty}/${c.authorized}`
    return short > 0 ? `${pin.name} · ${cov} · ${short} short` : `${pin.name} · ${cov}`
  }
  // Workforce lens: list non-zero buckets (skips the {key:'empty'} sentinel).
  const segs = (pin.composition ?? []).filter((s) => s.count > 0 && s.key in BUCKET_META)
  if (segs.length > 0) {
    const parts = segs.map((s) => `${s.count} ${BUCKET_META[s.key as keyof typeof BUCKET_META].short}`)
    const base = `${pin.name} · ${parts.join(' · ')}`
    return pin.staleRtb && pin.staleRtb > 0 ? `${base} · ⚠ ${pin.staleRtb} RTB stale` : base
  }
  return pin.name
}
