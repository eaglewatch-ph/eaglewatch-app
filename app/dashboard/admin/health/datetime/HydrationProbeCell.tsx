'use client'
// Formats DURING render (SSR + hydration) on purpose: if this device disagrees with the
// server, React raises a real 418 here and the existing hydration tap reports it to Sentry
// with route = this page. The end-to-end path, not just the helper.
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

export function HydrationProbeCell({ iso }: { iso: string }) {
  return <code data-testid="dt-probe"><PhtDateTime value={iso} preset="medium" /></code>
}
