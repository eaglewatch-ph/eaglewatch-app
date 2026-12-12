'use client'
// The one bridge between a report's edit form and its shared text (ReportTextProvider), used by every host that has both
// (the UIR detail form and each card of the guard-day editor).
//
// The host passes `initial` from `useReportText()` into useNarrativeForm, which re-adopts whenever `initial.rev` moves (keeping
// typed fields and raising the "updated while you were editing" notice). That alone is not enough, in two directions:
// - form -> provider: a SUCCESSFUL save pushes ITS text out, so the panel re-keys on the new rev and the copy buttons follow.
//   applyServerUpdate ignores a rev that is not newer, so an old save reply cannot roll the provider back.
// - provider -> form (ruling R13): a delayed save reply can leave the form BEHIND a provider that is already newer (provider rev 3
//   arrives, "Keep mine" drops the held-back snapshot, then the rev-2 reply lands and is adopted by the form; the provider ignores it,
//   so `initial.rev` never moves again). The reconcile effect re-offers the provider's committed text after every save result and
//   rev move. adopt() is all-or-nothing and a no-op when the form is not behind, so it never overwrites typed text silently.
import { useEffect } from 'react'
import { pickNarrativeValues, type NarrativeField, type NarrativeValues } from '@/lib/reports/narrative-fields'
import type { NarrativeFormApi } from '@/components/reports/narrative-form'
import type { ReportTextCtx } from './ReportTextProvider'

type SaveState = { success?: boolean; narrativeRev?: number; narrative?: NarrativeValues } | undefined

export function useNarrativeBridge(
  text: ReportTextCtx | null, saveState: SaveState, form: NarrativeFormApi, fields: readonly NarrativeField[],
): void {
  useEffect(() => {
    if (saveState?.success && saveState.narrativeRev !== undefined && saveState.narrative) {
      text?.applyServerUpdate(saveState.narrative, saveState.narrativeRev)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per save result; applyServerUpdate is stable
  }, [saveState])

  // Declared AFTER useNarrativeForm's own save effect (the host calls this hook later), so the form has already taken its own save
  // result into its snapshot when this runs; adopt() then only moves it further if the provider is still newer.
  useEffect(() => {
    if (!text) return
    form.adopt({ rev: text.rev, values: pickNarrativeValues(text.values, fields) })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-offer on a provider rev move or a save result; adopt/fields are stable
  }, [text?.rev, saveState])
}
