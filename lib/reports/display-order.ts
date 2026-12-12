// lib/reports/display-order.ts
//
// The rows' on-screen order, rebuilt from the last order a sorted table
// reported (IncidentTable onOrderChange) and the current row ids. The report
// arrives one effect after the rows change (and is [] before the first one),
// so ids that left are dropped and new ids are appended rather than lost.

export function displayOrder(ids: readonly string[], order: readonly string[]): string[] {
  const members = new Set(ids)
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of order) {
    if (members.has(id) && !seen.has(id)) { seen.add(id); out.push(id) }
  }
  for (const id of ids) {
    if (!seen.has(id)) { seen.add(id); out.push(id) }
  }
  return out
}
