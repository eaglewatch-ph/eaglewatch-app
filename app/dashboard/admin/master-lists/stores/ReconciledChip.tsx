// Tiny presentational drift chips + PHT formatter for the duty-window ↔ IDOF
// reconciliation indicators (detachments.drift_reconciled_at / _by). Pure
// server-safe markup — formatting happens server-side so there's no client
// toLocaleString hydration hazard (CLAUDE.md). MUST stay a Server Component
// (no 'use client'): the relative-time uses Date.now() at render, which would
// mismatch on a client hydrate. Rendered on the dense Manpower rows (compact)
// and reused by the detachment profile for the full label.

import { StatusChip } from '@/components/ui/status-chip'
import { formatPhtRelative } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

/** Format a drift_reconciled_at timestamp into compact + full PHT labels plus a
 *  relative-time string and the reconciler name, or null. `opts.nowSec` makes
 *  the relative time test-deterministic. */
export function reconciledLabels(
  ts: string | null | undefined,
  by?: string | null,
  opts?: { nowSec?: number },
): { short: string; full: string; relative: string; by: string | null } | null {
  if (!ts) return null
  const d = new Date(ts)
  return {
    short: d.toLocaleDateString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric' }),
    full: formatPhtDateTime(d, 'medium'),
    // formatPhtRelative's `nowSec` is required (lib/datetime/pht.ts) — the
    // Date.now() fallback that used to live in its default now lives HERE
    // instead, in a function body rather than a parameter default, because
    // this file is deliberately a Server Component (see header comment) and
    // the clock-render guard only checks defaults in CLIENT-reachable modules.
    relative: formatPhtRelative(Math.floor(d.getTime() / 1000), opts?.nowSec ?? Math.floor(Date.now() / 1000)),
    by: by ?? null,
  }
}

// The chips sit beside the branch name, so they stay tight (px-1.5) to leave the column its width.
const CHIP = 'gap-0.5 whitespace-nowrap px-1.5'

/** Green "checked {short date}" chip; full datetime + who + relative in the tooltip. */
export function ReconciledChip({ at, by }: { at: string | null | undefined; by?: string | null }) {
  const labels = reconciledLabels(at, by)
  if (!labels) return null
  const tip =
    `Duty window ↔ IDOF last reconciled · ${labels.full} (${labels.relative})` +
    (labels.by ? ` · by ${labels.by}` : '')
  return (
    <span title={tip} className="inline-flex">
      <StatusChip tone="success" className={CHIP}>{labels.short}</StatusChip>
    </span>
  )
}

/** "Single post · DS/NS" chip for `status='single_post'`
 *  detachments — flags at a glance that the store carries only one shift, so an
 *  empty "—" in the other shift column reads as intentional, not missing data.
 *  `shift` is the shift that actually has a post (null if indeterminate). */
export function SinglePostBadge({ shift }: { shift: 'DS' | 'NS' | null }) {
  return (
    <span
      title={`Single-post detachment${shift ? ` · ${shift === 'DS' ? 'day shift only' : 'night shift only'}` : ''}`}
      className="inline-flex"
    >
      <StatusChip tone="neutral" className={CHIP}>Single post{shift ? ` · ${shift}` : ''}</StatusChip>
    </span>
  )
}

/** Green "in sync" chip — duty windows currently match the signed
 *  IDOF (comparable + no drift) on a store that has NOT been explicitly
 *  reconciled. Rendered on the Manpower rows alongside ReconciledChip. */
export function InSyncChip() {
  return (
    <span title="Duty windows match the signed IDOF" className="inline-flex">
      <StatusChip tone="success" className={CHIP}>in sync</StatusChip>
    </span>
  )
}
