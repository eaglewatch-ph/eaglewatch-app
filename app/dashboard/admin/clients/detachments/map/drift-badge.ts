// Shared drift-badge constants for the coverage and workforce lenses.
// Previously: DRIFT_BADGE_HTML lived in coverage-lens.tsx (and workforce-lens.tsx
// imported it from there — odd direction), DRIFT_NOTE was duplicated in
// lens-runtime.tsx and WorkforceSitePanel.tsx.
// Both now live here (neutral module) so neither lens imports the other.

/** Per-pin amber drift badge HTML. Absolutely positioned top-left so it coexists
 *  with the red RTB/short badge at top-right. Shared between coverage and workforce
 *  markers — must remain IDENTICAL between them. */
export const DRIFT_BADGE_HTML = `<span aria-label="Drift" style="position:absolute;left:-3px;top:-3px;min-width:13px;height:13px;padding:0 2px;box-sizing:border-box;border-radius:9999px;background:#d97706;box-shadow:0 0 0 1px #fff;color:#fff;font-size:9px;font-weight:700;line-height:1;display:flex;align-items:center;justify-content:center;font-family:sans-serif">!</span>`

/** Human-readable drift label shown in popups and legends. */
export const DRIFT_NOTE = 'Duty window ≠ authorized IDOF hours'
