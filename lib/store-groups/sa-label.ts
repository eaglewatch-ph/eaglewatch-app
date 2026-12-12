/** The ONE place SA labels are decided. The SA key itself comes from SQL (plan clarification 2). */

/** First typed spelling per raw key ("raw:dee lim" → "Dee Lim"), trimmed. Spellings that differ only by case/space share a key. */
export function buildRawLabels(rows: ReadonlyArray<{ sa_key: string; sa_name_raw: string | null }>): Map<string, string> {
  const out = new Map<string, string>()
  for (const r of rows) {
    const label = r.sa_name_raw?.trim()
    if (r.sa_key.startsWith('raw:') && label && !out.has(r.sa_key)) out.set(r.sa_key, label)
  }
  return out
}

/** Display label for a canonical SA key. */
export function saLabelFor(
  saKey: string,
  rawLabels: ReadonlyMap<string, string>,
  saNameById: ReadonlyMap<string, string>,
  unassignedLabel: string,
): string {
  if (saKey === 'unassigned') return unassignedLabel
  if (saKey.startsWith('raw:')) return rawLabels.get(saKey) ?? saKey.slice(4)
  return saNameById.get(saKey) ?? 'Unknown SA'
}
