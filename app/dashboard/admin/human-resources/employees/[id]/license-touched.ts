// Client-side "licence date edited since the last confirmed baseline" rule for SupervisorProfileTab (#1693).
// Pure so the in-flight cases are testable. The form stays editable while a save is pending, so a reset keyed to
// "a save finished" would be wrong: the flag clears ONLY when a result brings a baseline AND the input shows it.

export type LicenseFormState = {
  /** The licence date input was edited since the last confirmed baseline. */
  touched: boolean
  /** The date input's current value ('' when empty). */
  value: string
}

/** The licence field's state after an action result. `newBaseline` undefined = the result carried no baseline (an
 *  uncertain outcome, a refusal, an old response): nothing changes. null/'' = no licence on file.
 *  - Untouched input: it still shows the old original, so a different on-file value (the licence moved elsewhere) is
 *    painted into it (`repaint`), and it stays untouched.
 *  - Touched input: never overwritten (the user may be mid-retype); touched clears only when the input already equals
 *    the new baseline, so a retype in flight keeps it. */
export function licenseFieldAfterResult(
  state: LicenseFormState,
  newBaseline: string | null | undefined,
): LicenseFormState & { repaint: boolean } {
  if (newBaseline === undefined) return { ...state, repaint: false }
  const baseline = newBaseline ?? ''
  if (!state.touched) return { touched: false, value: baseline, repaint: state.value !== baseline }
  return { touched: state.value !== baseline, value: state.value, repaint: false }
}

/** The frozen compare-and-swap original after an action result, plus whether the notice must say the typed value was kept.
 *  A baseline from a CONFIRMED licence write is adopted as is. A baseline from a read-only refresh
 *  (`licenseChangedElsewhere`: a trainings-only save that read the on-file value, nothing written) is an externally made
 *  value the user never saw; when they typed a different date meanwhile (touched, value differs) the original stays
 *  frozen, so the next save refuses with the "changed - refresh" text instead of overwriting the other user's change. */
export function licenseOriginalAfterResult(
  state: LicenseFormState,
  currentOriginal: string,
  newBaseline: string | null | undefined,
  changedElsewhere: boolean | undefined,
): { original: string; typedKept: boolean } {
  if (newBaseline === undefined) return { original: currentOriginal, typedKept: false }
  const baseline = newBaseline ?? ''
  if (changedElsewhere && state.touched && state.value !== baseline) return { original: currentOriginal, typedKept: true }
  return { original: baseline, typedKept: false }
}
