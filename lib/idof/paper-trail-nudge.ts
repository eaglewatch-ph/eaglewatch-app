export type NudgeRow = { entryId: string; detachmentName: string; missing: string[] }

export function paperTrailNudgeFingerprint(rows: NudgeRow[]): string {
  return [...new Set(rows.map((r) => r.entryId))].sort().join(',')
}

export type NudgeDecision = { fire: boolean; fingerprint: string; count: number }

export function decidePaperTrailNudge(rows: NudgeRow[], lastFingerprint: string): NudgeDecision {
  const fingerprint = paperTrailNudgeFingerprint(rows)
  const count = rows.length
  return { fire: count > 0 && fingerprint !== lastFingerprint, fingerprint, count }
}

export function buildPaperTrailNudgeMessage(rows: NudgeRow[]): { title: string; body: string } {
  const n = rows.length
  const shown = rows.slice(0, 5)
  const more = n - shown.length
  const list =
    shown.map((r) => `${r.detachmentName} (${r.missing.join(', ')})`).join('; ') +
    (more > 0 ? `; +${more} more` : '')
  return {
    title: `${n} IDOF ${n === 1 ? 'entry' : 'entries'} missing paper trail`,
    body: `${n} IDOF ${n === 1 ? 'entry is' : 'entries are'} older than a week and still missing paper trail: ${list}. Open the IDOF Command Center to complete them.`,
  }
}

/** Pure: which paper-trail fields a row is missing (empty array = complete). */
export function missingPaperTrailFields(row: {
  reported_by: string | null
  reported_by_employee_id: string | null
  received_by: string | null
  accounting_confirmed_at: string | null
}): string[] {
  const missing: string[] = []
  if (!row.reported_by && !row.reported_by_employee_id) missing.push('reported by')
  if (!row.received_by) missing.push('received by')
  if (!row.accounting_confirmed_at) missing.push('accounting acknowledged')
  return missing
}
