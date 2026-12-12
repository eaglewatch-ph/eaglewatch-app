// Pure row-mapper for Critical Incident export. Injected `fmtDate` keeps it
// timezone-deterministic for tests; the route passes a PHT formatter.

export const CI_EXPORT_HEADERS = [
  'Ref', 'Date of Incident', 'Status', 'Risk Code', 'Incident Type', 'Time Spent (mins)',
  'Detachment', 'Security Assistant',
  'Who', 'What', 'When', 'Where', 'Why', 'How',
] as const

export type CiExportSource = {
  incident_ref: string | null
  incident_date: string | null
  status: string | null
  risk_category: string | null
  incident_type: string | null
  time_spent_mins: number | null
  detachments: { name: string } | null
  security_assistants: { full_name: string } | null
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  how_text: string | null
}

export function toCiExportRow(src: CiExportSource, fmtDate: (v: string | null) => string): string[] {
  return [
    src.incident_ref ?? '',
    fmtDate(src.incident_date),
    src.status ?? '',
    src.risk_category ?? '',
    src.incident_type ?? '',
    src.time_spent_mins != null ? String(src.time_spent_mins) : '',
    src.detachments?.name ?? '',
    src.security_assistants?.full_name ?? '',
    src.who_text ?? '',
    src.what_text ?? '',
    src.when_text ?? '',
    src.where_text ?? '',
    src.why_text ?? '',
    src.how_text ?? '',
  ]
}
