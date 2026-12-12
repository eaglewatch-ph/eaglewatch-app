// lib/sa-payroll/corrections/waiting-signal.ts
// CLIENT-SAFE, pure. When should the Corrections page re-render because the set of WAITING requests moved under the reviewer?
// `known` = the ids the page was rendered with, `server` = the ids the latest poll returned, `decidedHere` = ids this tab decided itself
// (CorrectionRequests removes those cards locally on purpose, so they must not count as a change).

export function waitingChanged(a: { known: readonly string[]; server: readonly string[]; decidedHere: ReadonlySet<string> }): boolean {
  const known = new Set(a.known)
  const server = new Set(a.server)
  for (const id of server) if (!known.has(id)) return true
  for (const id of known) if (!server.has(id) && !a.decidedHere.has(id)) return true
  return false
}

/** Order-independent identity of a waiting set (used to refresh at most once per distinct change). */
export const waitingKey = (ids: readonly string[]): string => [...ids].sort().join(',')
