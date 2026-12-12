// app/api/cron/augmentation-autocomplete/route.ts
//
// Vercel-Cron worker (PR5c Task 5c-1) that auto-completes ("closes out")
// approved augmentation reports whose end_date has passed and whose actual
// DTR exactly matches the plan — daily 22:00 UTC = 06:00 PHT, after the
// previous day's DTR is fully written. Humans only need to handle mismatches
// via the admin closeout panel. Bearer auth, admin-client guard, heartbeat,
// and run-outcome recording live in withCronHealth.

import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { augmentationAutocomplete } from '@/lib/cron-health/registry'
import { runAugmentationAutocomplete } from '@/lib/augmentation/autocomplete'
import { runAugmentationNudges } from '@/lib/augmentation/nudge'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

export const GET = withCronHealth(augmentationAutocomplete, async (sb) => {
  const result = await runAugmentationAutocomplete(sb)
  // runAugmentationNudges never throws (each of its two sections is
  // independently try/caught) — safe to run unconditionally after
  // autocomplete, in the same daily route. Its keys (stalePendingNudged /
  // closeoutDueCount) don't collide with autocomplete's own result keys, and
  // autocomplete's degraded/degraded_detail (set only when a report failed
  // to auto-complete) pass through unchanged since nudge never sets them.
  const nudgeResult = await runAugmentationNudges(sb)
  return { ...result, ...nudgeResult }
})
