// lib/sa-payroll/corrections/waiting-links.ts
// CLIENT-SAFE. Where the "fix requested" chips on the queue, Compliance and Open duties pages point: the Corrections tab filtered to
// one SA's waiting requests, or to one request. Built on correctionsHref so the param names stay defined in one place.

import { correctionsHref } from './links'

/** `?sa=<id>&status=requested` - that SA's waiting requests. */
export function waitingForSaHref(saId: string): string {
  return `${correctionsHref({ sa: saId })}&status=requested`
}

/** `?correction=<id>` - one request (the Corrections page highlights and scrolls to it). */
export function waitingRequestHref(correctionId: string): string {
  return correctionsHref({ correction: correctionId })
}

/** "Fix requested" / "2 fixes requested". */
export function waitingFixLabel(count: number): string {
  return count > 1 ? `${count} fixes requested` : 'Fix requested'
}

/** "Fix applied" / "2 fixes applied". */
export function fixAppliedLabel(count: number): string {
  return count > 1 ? `${count} fixes applied` : 'Fix applied'
}
