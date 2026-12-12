'use client'
// The pending-suggestion count the send-email nudge may show on a detail page
// (3a Codex C2). The count lives in ReportTextProvider, which OUTLIVES the AI
// panel: when the review switch goes Off elsewhere (a metadata save revalidates
// the page, `aiReviewHint` turns false, the panel unmounts) the provider would
// keep the last count and Send would still nudge about suggestions nobody can
// reach — "Review suggestions" would have no panel to scroll to. So the count
// is gated by the hint AND reset to 0 the moment the hint turns false, so a
// later re-enable never flashes the old number before the panel's first load.
// (The nudge is only rendered in view mode — StatusActions sits in the view
// branch of the detail — which is also where the panel is mounted.)
import { useEffect } from 'react'
import type { NarrativeField } from '@/lib/reports/narrative-fields'
import { useReportText } from './ReportTextProvider'

export function useAiNudgeCount(aiReviewHint: boolean): number {
  const text = useReportText()
  const setPendingCount = text?.setPendingCount
  const setPendingFields = text?.setPendingFields
  useEffect(() => {
    if (!aiReviewHint) { setPendingCount?.(0); setPendingFields?.([]) }
  }, [aiReviewHint, setPendingCount, setPendingFields])
  return aiReviewHint ? (text?.pendingCount ?? 0) : 0
}

/** The fields the pending suggestions are on (U4), gated and reset exactly like the count. Reads the provider only: no request. */
export function useAiNudgeFields(aiReviewHint: boolean): NarrativeField[] {
  const text = useReportText()
  return aiReviewHint ? (text?.pendingFields ?? NO_FIELDS) : NO_FIELDS
}
const NO_FIELDS: NarrativeField[] = []
