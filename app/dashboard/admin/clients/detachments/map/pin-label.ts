// Pure compact single-line label for the ALWAYS-ON map label (zoom-gated). Kept
// tight (vs the fuller hover pinTooltipText) so name+coverage on every pin reads
// cleanly: coverage → "Name · onDuty/authorized" (+ " · N short"); workforce →
// "Name · {count} {dominant bucket}"; numberless → name only. NO Leaflet imports.
import type { LensPin } from '@/lib/map-lenses/types'
import { BUCKET_META } from '@/lib/map-lenses/buckets'

export function pinLabelText(
  pin: Pick<LensPin, 'name'> & Partial<Pick<LensPin, 'coverage' | 'composition'>>,
): string {
  // Coverage lens (precedence): compact ratio + short clause when undermanned.
  const c = pin.coverage
  if (c && c.authorized > 0) {
    const short = Math.max(0, c.authorized - c.onDuty)
    const ratio = `${pin.name} · ${c.onDuty}/${c.authorized}`
    return short > 0 ? `${ratio} · ${short} short` : ratio
  }
  // Workforce lens (f5): name + the single dominant (largest) non-zero bucket.
  const segs = (pin.composition ?? []).filter((s) => s.count > 0 && s.key in BUCKET_META)
  if (segs.length > 0) {
    const dom = segs.reduce((a, b) => (b.count > a.count ? b : a))
    return `${pin.name} · ${dom.count} ${BUCKET_META[dom.key as keyof typeof BUCKET_META].short}`
  }
  return pin.name
}
