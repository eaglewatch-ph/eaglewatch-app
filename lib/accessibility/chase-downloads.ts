// Download links of the Accessibility "By detachment" chase pack. A thin wrapper over the Expiring files link builder (same `?det=` / `?paper=` /
// `?layout=` rules, so the link and the route that reads it back cannot disagree), pointed at the Accessibility pack routes.
// `keys` are detachment ids and/or 'none' (guards with no detachment). Client-safe: no server imports.

import { packHref, type DownloadKind, type PackLayout } from '@/lib/doc201/chase-downloads'
import type { PaperSize } from '@/lib/doc201/pdf/paper'

export const ACCESSIBILITY_CHASE_BASE = '/dashboard/admin/deployment/accessibility/chase-pack'

/** The chase pack as PDF or Excel. `keys` null/undefined = every detachment with something to chase. `layout: 'list'` (PDF only) needs `keys`. */
export function accessibilityChaseHref(
  kind: DownloadKind,
  opts: { keys?: readonly string[] | null; layout?: PackLayout; paper?: PaperSize } = {},
): string {
  return packHref(kind, { basePath: ACCESSIBILITY_CHASE_BASE, detachmentIds: opts.keys, layout: opts.layout, paper: opts.paper })
}
