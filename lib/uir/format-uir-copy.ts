// Pure formatter that turns a single UIR into a shareable string — either
// chat-friendly plain text or a rich HTML block for pasting into an email.
// NO React / Supabase imports: this stays unit-testable and importable from
// any surface (queue row menu, View drawer, detail page, and — later — the
// sibling bulk-actions worktree). PHT is baked into the date formatting.

import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export type UirForCopy = {
  id: string
  uir_ref: string | null
  guard_name: string | null
  guard_code?: string | null
  location_name: string | null
  sa_name?: string | null
  review_status: string
  risk_category: string | null
  incident_type: string | null
  incident_date: string | null
  created_at: string | null
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  how_text: string | null
  actions_taken: string | null
  agency_notified: boolean | null
  guard_controllable: boolean | null
  latitude: number | null
  longitude: number | null
  email_recipients: string | null
}

const STATUS_LABELS: Record<string, string> = {
  pending: 'Pending',
  for_revision: 'For Revision',
  approved: 'Approved',
  rejected: 'Rejected',
}

function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? status
}

function riskLabel(risk: string | null): string {
  if (!risk) return '—'
  return risk.charAt(0).toUpperCase() + risk.slice(1)
}

function gps(uir: UirForCopy): string | null {
  if (uir.latitude == null || uir.longitude == null) return null
  return `${Number(uir.latitude).toFixed(5)}, ${Number(uir.longitude).toFixed(5)}`
}

function guardLine(uir: UirForCopy): string {
  const name = uir.guard_name ?? 'Unknown guard'
  return uir.guard_code ? `${name} (${uir.guard_code})` : name
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// Ordered field model both renderers walk. `optional: true` rows drop out
// entirely when their value is empty; the 5W+H rows always render (em-dash
// when blank) so the report shape stays recognizable.
function fields(uir: UirForCopy): Array<{ label: string; value: string | null; optional?: boolean }> {
  return [
    { label: 'Ref', value: uir.uir_ref, optional: true },
    { label: 'Guard', value: guardLine(uir) },
    { label: 'Location', value: uir.location_name ?? '—' },
    { label: 'SA', value: uir.sa_name ?? null, optional: true },
    { label: 'Status', value: statusLabel(uir.review_status) },
    { label: 'Risk', value: riskLabel(uir.risk_category) },
    { label: 'Type', value: uir.incident_type ?? '—' },
    { label: 'Incident date', value: formatPhtDateTime(uir.incident_date, 'medium') },
    { label: 'Submitted', value: formatPhtDateTime(uir.created_at, 'medium') },
  ]
}

const FIVE_W: Array<{ label: string; key: keyof UirForCopy }> = [
  { label: 'WHO', key: 'who_text' },
  { label: 'WHAT', key: 'what_text' },
  { label: 'WHEN', key: 'when_text' },
  { label: 'WHERE', key: 'where_text' },
  { label: 'WHY', key: 'why_text' },
  { label: 'HOW', key: 'how_text' },
]

function response(uir: UirForCopy): Array<{ label: string; value: string | null; optional?: boolean }> {
  return [
    { label: 'Actions taken', value: uir.actions_taken ?? '—' },
    { label: 'Agency notified', value: uir.agency_notified ? 'Yes' : 'No' },
    {
      label: 'Guard-controllable',
      value: uir.guard_controllable == null ? '—' : uir.guard_controllable ? 'Yes' : 'No',
    },
    { label: 'GPS', value: gps(uir), optional: true },
    { label: 'Email cc', value: uir.email_recipients ?? null, optional: true },
  ]
}

export type UirSectionRow = { label: string; value: string }
export type UirSections = {
  identity: UirSectionRow[]
  fiveWplusH: UirSectionRow[]
  response: UirSectionRow[]
}

// The single field model both the clipboard renderers and the PDF walk, so the
// copied report and the printed report can never drift. Optional rows are
// dropped when empty; 5W+H always renders all six (em-dash when blank).
export function buildUirSections(uir: UirForCopy): UirSections {
  const keep = (rows: Array<{ label: string; value: string | null; optional?: boolean }>): UirSectionRow[] =>
    rows
      .filter((f) => !(f.optional && !f.value))
      .map((f) => ({ label: f.label, value: f.value ?? '—' }))
  return {
    identity: keep(fields(uir)),
    fiveWplusH: FIVE_W.map((w) => ({ label: w.label, value: (uir[w.key] as string | null) || '—' })),
    response: keep(response(uir)),
  }
}

function renderText(uir: UirForCopy): string {
  const s = buildUirSections(uir)
  const lines: string[] = ['Unusual Incident Report', '']
  for (const r of s.identity) lines.push(`${r.label}: ${r.value}`)
  lines.push('')
  for (const r of s.fiveWplusH) lines.push(`${r.label}: ${r.value}`)
  lines.push('')
  for (const r of s.response) lines.push(`${r.label}: ${r.value}`)
  return lines.join('\n')
}

function renderHtml(uir: UirForCopy): string {
  const s = buildUirSections(uir)
  const row = (label: string, value: string) =>
    `<p style="margin:2px 0"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</p>`
  const parts: string[] = [
    '<div style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#111;line-height:1.45">',
    '<h2 style="font-size:16px;margin:0 0 6px">Unusual Incident Report</h2>',
  ]
  for (const r of s.identity) parts.push(row(r.label, r.value))
  parts.push('<h3 style="font-size:13px;margin:10px 0 4px">5W + H</h3>')
  for (const r of s.fiveWplusH) parts.push(row(r.label, r.value))
  parts.push('<h3 style="font-size:13px;margin:10px 0 4px">Response</h3>')
  for (const r of s.response) parts.push(row(r.label, r.value))
  parts.push('</div>')
  return parts.join('')
}

export function formatUirForCopy(uir: UirForCopy, mode: 'text' | 'html'): string {
  return mode === 'html' ? renderHtml(uir) : renderText(uir)
}
