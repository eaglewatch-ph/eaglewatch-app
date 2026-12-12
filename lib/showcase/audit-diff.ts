// lib/showcase/audit-diff.ts
// Pure diff of "what the public can see now" vs the last audited snapshot.
// Lets the showcase preview warn the owner when a new client name / city has
// started leaking publicly since they last reviewed it.
export type AuditSnapshot = { at: string; by: string; clientNames: string[]; cities: string[] }

export type AuditDiff = {
  hasPrev: boolean
  changed: boolean
  addedClients: string[]
  removedClients: string[]
  addedCities: string[]
  removedCities: string[]
}

function diffLists(prev: string[], next: string[]): { added: string[]; removed: string[] } {
  const p = new Set(prev)
  const n = new Set(next)
  return {
    added: next.filter((x) => !p.has(x)).sort(),
    removed: prev.filter((x) => !n.has(x)).sort(),
  }
}

export function computeAuditDiff(
  prev: AuditSnapshot | null,
  current: { clientNames: string[]; cities: string[] },
): AuditDiff {
  const c = diffLists(prev?.clientNames ?? [], current.clientNames)
  const t = diffLists(prev?.cities ?? [], current.cities)
  return {
    hasPrev: prev !== null,
    addedClients: c.added,
    removedClients: c.removed,
    addedCities: t.added,
    removedCities: t.removed,
    changed: c.added.length + c.removed.length + t.added.length + t.removed.length > 0,
  }
}
