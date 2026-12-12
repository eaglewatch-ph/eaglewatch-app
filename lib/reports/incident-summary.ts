/** Fields the 5W+H incident summary is built from. All optional/nullable. */
export interface IncidentSummaryInput {
  incident_type?: string | null
  who_text?: string | null
  what_text?: string | null
  when_text?: string | null
  where_text?: string | null
  why_text?: string | null
  how_text?: string | null
}

/**
 * The canonical 5W+H summary block — single source of truth for the sheet's
 * "Copy summary" button (plain text, one `LABEL: value` per line). The
 * incident email renders the same answers as headed blocks instead — see
 * `buildIncidentNarrative` + `buildIncidentEmailHtml`.
 */
export function buildIncidentSummaryText(inc: IncidentSummaryInput): string {
  return [
    inc.incident_type ? `TYPE: ${inc.incident_type}` : '',
    inc.who_text   ? `WHO: ${inc.who_text}`     : '',
    inc.what_text  ? `WHAT: ${inc.what_text}`   : '',
    inc.when_text  ? `WHEN: ${inc.when_text}`   : '',
    inc.where_text ? `WHERE: ${inc.where_text}` : '',
    inc.why_text   ? `WHY: ${inc.why_text}`     : '',
    inc.how_text   ? `HOW: ${inc.how_text}`     : '',
  ].filter(Boolean).join('\n')
}

/** The 5W+H answers as a structured object — one key per question. */
export interface IncidentNarrative {
  who?: string | null
  what?: string | null
  when?: string | null
  where?: string | null
  why?: string | null
  how?: string | null
}

/** Display order + heading copy for the six narrative questions. */
export const INCIDENT_NARRATIVE_QUESTIONS: ReadonlyArray<{
  key: keyof IncidentNarrative
  label: string
  hint: string
}> = [
  { key: 'who',   label: 'WHO',   hint: 'Persons involved' },
  { key: 'what',  label: 'WHAT',  hint: 'What happened' },
  { key: 'when',  label: 'WHEN',  hint: 'Date and time' },
  { key: 'where', label: 'WHERE', hint: 'Exact location' },
  { key: 'why',   label: 'WHY',   hint: 'Cause or motive' },
  { key: 'how',   label: 'HOW',   hint: 'How it unfolded' },
]

/** Lift the `*_text` row columns into an `IncidentNarrative` for the email builder. */
export function buildIncidentNarrative(inc: IncidentSummaryInput): IncidentNarrative {
  return {
    who: inc.who_text ?? null,
    what: inc.what_text ?? null,
    when: inc.when_text ?? null,
    where: inc.where_text ?? null,
    why: inc.why_text ?? null,
    how: inc.how_text ?? null,
  }
}
