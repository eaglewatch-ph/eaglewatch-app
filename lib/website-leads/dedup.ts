// lib/website-leads/dedup.ts
// Advisory duplicate detection for website inquiries. Two inquiries are
// "possible duplicates" when they share a normalized company name OR a
// normalized email. Read-only signal — never auto-merges.
import { normalizeClientName } from './client-match'

export type DedupCandidate = { id: string; company: string | null; email: string | null }

function normEmail(email: string | null | undefined): string {
  return (email ?? '').trim().toLowerCase()
}

function push(map: Map<string, string[]>, key: string, id: string): void {
  const arr = map.get(key)
  if (arr) arr.push(id)
  else map.set(key, [id])
}

/** id → other inquiry ids that share a normalized company name or email. Only
 *  ids WITH at least one duplicate appear as keys. */
export function buildDuplicateMap(all: readonly DedupCandidate[]): Map<string, string[]> {
  const byCompany = new Map<string, string[]>()
  const byEmail = new Map<string, string[]>()
  for (const c of all) {
    const comp = normalizeClientName(c.company)
    if (comp) push(byCompany, comp, c.id)
    const em = normEmail(c.email)
    if (em) push(byEmail, em, c.id)
  }
  const out = new Map<string, string[]>()
  for (const c of all) {
    const dups = new Set<string>()
    const comp = normalizeClientName(c.company)
    if (comp) for (const id of byCompany.get(comp) ?? []) if (id !== c.id) dups.add(id)
    const em = normEmail(c.email)
    if (em) for (const id of byEmail.get(em) ?? []) if (id !== c.id) dups.add(id)
    if (dups.size > 0) out.set(c.id, [...dups])
  }
  return out
}
