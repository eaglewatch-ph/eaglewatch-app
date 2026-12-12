// app/dashboard/admin/deployment/expiring-files/overview/hash-target.ts
//
// Pure hash matching shared by use-open-on-hash.ts (client) and import-health-hash.ts (imported by server components too, so no React here).

/** The element id a hash points at, when it is one of `ids`; otherwise null. `hash` may carry the leading `#` (window.location.hash) or not;
 *  a malformed escape is "no match", never a throw. */
export function hashTargetIn(hash: string, ids: readonly string[]): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  if (!raw) return null
  let id: string
  try {
    id = decodeURIComponent(raw)
  } catch {
    return null
  }
  return ids.includes(id) ? id : null
}
