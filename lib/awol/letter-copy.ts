// lib/awol/letter-copy.ts
// Pure copy/text builders for the official Eagle Watch AWOL notice letter.
// Kept separate from the react-pdf component so the wording — the part that
// was flagged as wrong and the part most likely to change — is unit-testable
// without rendering a PDF. The exact phrasing mirrors the official letters
// (AWOLNOTICE 07-06-26 examples): "Dear Sir/Ma'am", the "You rendered your
// last duty…" body, the prior-letters list on the 2nd–4th notice, and the
// "report to this office…claim your assignment order control number" line.

export type AwolReason = 'sick_leave' | 'emergency_leave' | 'plain'

export const ORDINAL_SHORT = ['', '1st', '2nd', '3rd', '4th'] as const

/** Ordinal label for a sequence, with a safe fallback past 4 ("5th", …). */
export function ordinalShort(seq: number): string {
  return ORDINAL_SHORT[seq] ?? `${seq}th`
}

/**
 * The connective clause inserted between the detachment name and
 * "you no longer showed up…". Matches the official letters:
 *   plain            → "after which"
 *   sick leave       → "after your sick leave,"
 *   emergency leave  → "after your emergency leave,"
 *   reason_clause    → used verbatim (e.g. "after your suspension",
 *                      "after your vacation leave,", "after your under
 *                      investigation") — lets rare cases match the source
 *                      exactly without a new reason enum.
 */
export function reasonMiddleClause(reason: AwolReason, reasonClause?: string | null): string {
  const c = reasonClause?.trim()
  if (c) return c
  if (reason === 'sick_leave') return 'after your sick leave,'
  if (reason === 'emergency_leave') return 'after your emergency leave,'
  return 'after which'
}

/**
 * First body sentence — "You rendered your last duty on <date> at <det>
 * <clause> you no longer showed up in this office nor filed any vacation
 * leave or resignation." Detachment names are trimmed (source data carries
 * stray trailing spaces).
 */
export function bodySentence(opts: {
  lastDutyDate: string
  detachmentName: string
  reason: AwolReason
  reasonClause?: string | null
}): string {
  const det = opts.detachmentName.trim()
  const clause = reasonMiddleClause(opts.reason, opts.reasonClause)
  return `You rendered your last duty on ${opts.lastDutyDate} at ${det} ${clause} you no longer showed up in this office nor filed any vacation leave or resignation.`
}

/** Fixed lead-in for the prior-letters list (2nd notice onward). */
export const PRIOR_LETTERS_LEAD = 'The Eaglewatch Office had already sent the following:'

/**
 * The "1st Letter : <date>" lines for a 2nd/3rd/4th notice. Labelled by the
 * notice's real sequence (not array index) so a gap in prior notices can't
 * mislabel a line. Drops entries with no send date.
 */
export function priorLetterLines(
  priorLetters: { sequence: number; date: string }[],
): string[] {
  return priorLetters
    .filter((p) => p.date && p.date.trim())
    .sort((a, b) => a.sequence - b.sequence)
    .map((p) => `${ordinalShort(p.sequence)} Letter : ${p.date}`)
}

/**
 * Closing instruction. The AO clause is soft: when the case has no
 * ao_control_no the "claim your assignment order control number" tail is
 * dropped rather than printing a blank number.
 */
export function reportSentence(detachmentName: string, aoControlNo?: string | null): string {
  const det = detachmentName.trim()
  const ao = aoControlNo?.trim()
  const base = `You are hereby instructed to report to this office as soon as possible for your assignment in ${det}`
  return ao ? `${base} and claim your assignment order control number: ${ao}` : base
}
