// app/dashboard/admin/notifications/settings/audience-partition.ts
//
// Pure helper, split out of preview-actions.ts. A file with a file-level
// 'use server' directive requires every export to be an async function
// (Next.js enforces this when the module is imported directly by a Client
// Component, which AudiencePreview.tsx does) — so this sync pure function
// can't live in the same file as the `previewNotificationAudience` server
// action. Kept alongside it (same folder, not lib/notifications/) since it's
// settings-page-specific, not a general notifications lib helper.
import { audienceLabel } from '@/lib/notifications/audience-labels'
import type { AudienceTarget } from '@/lib/notifications/registry-types'

const CONTEXTUAL = new Set(['detachment_supervisor', 'filing_supervisor', 'subject_guard', 'coguards', 'filer', 'assignee'])

/** Pure: split an audience into now-resolvable (role-based) vs event-time
 *  (contextual) targets, and surface a retain flag. */
export function partitionAudience(audience: AudienceTarget[]): {
  retain: boolean; hasResolvable: boolean; contextualLabels: string[]
} {
  const retain = audience.some((t) => t.t === 'retain')
  const contextualLabels = audience.filter((t) => CONTEXTUAL.has(t.t)).map(audienceLabel)
  for (const t of audience) {
    if (t.t === 'external_emails') contextualLabels.push(...(t.emails ?? []))
  }
  const hasResolvable = audience.some(
    (t) => !CONTEXTUAL.has(t.t) && t.t !== 'retain' && t.t !== 'external_emails',
  )
  return { retain, hasResolvable, contextualLabels }
}
