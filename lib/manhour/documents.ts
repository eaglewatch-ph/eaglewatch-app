// lib/manhour/documents.ts — pure helpers for the Manhour Document Archive. No DB/no React.
export type DocType = 'dmc' | 'dar' | 'other'
const MAX_BYTES = 25 * 1024 * 1024 // 25 MB — historical scans can be large
const ALLOWED = new Set(['application/pdf', 'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'])

export function fileKindOf(name: string): 'pdf' | 'xls' | 'xlsx' | 'other' {
  const ext = name.toLowerCase().split('.').pop() ?? ''
  if (ext === 'pdf') return 'pdf'
  if (ext === 'xls') return 'xls'
  if (ext === 'xlsx') return 'xlsx'
  return 'other'
}

export function validateUpload(f: { name: string; size: number; type: string }): { ok: true } | { ok: false; error: string } {
  const kind = fileKindOf(f.name)
  if (kind === 'other' && !ALLOWED.has(f.type)) return { ok: false, error: 'Only PDF, XLS, or XLSX files are accepted.' }
  if (f.size > MAX_BYTES) return { ok: false, error: 'File exceeds the 25 MB limit.' }
  if (f.size <= 0) return { ok: false, error: 'Empty file.' }
  return { ok: true }
}

const MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec']
/** Best-effort pre-fill for the upload form. Always admin-confirmable (never authoritative). */
export function autoTagFromFilename(name: string): { docType: DocType; periodLabel: string } {
  const lower = name.toLowerCase()
  const docType: DocType = /\bdmc\b/.test(lower) ? 'dmc' : /\bdar\b/.test(lower) ? 'dar' : 'other'
  const year = lower.match(/\b(20\d{2})\b/)?.[1]
  const mon = MONTHS.find((m) => lower.includes(m))
  const periodLabel = mon && year ? `${mon[0].toUpperCase()}${mon.slice(1)} ${year}` : year ?? ''
  return { docType, periodLabel }
}

/** Human label for a dmc_documents.period_type. Null in → null out (archived rows). */
export function dmcTypeLabel(periodType: string | null): string | null {
  if (!periodType) return null
  const MAP: Record<string, string> = { payroll: 'Payroll', billing: 'Billing', beyond_12h: 'Beyond-12h' }
  return MAP[periodType] ?? periodType
}
