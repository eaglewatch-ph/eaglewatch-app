// lib/sa-payroll/corrections/links.ts
// CLIENT-SAFE (no imports). The ONE builder of Corrections-page URLs (ruling T9-URL): the page filters by `sa` /
// `soundoff` and highlights + scrolls to `correction`. Dialogs, tabs, the open-duties menu and the server actions
// all go through it, so the param names live in one place.

export const CORRECTIONS_PAGE_PATH = '/dashboard/reports/admin/sa-payroll/corrections'

export function correctionsHref(p: { sa?: string | null; soundoff?: string | null; correction?: string | null } = {}): string {
  const q = new URLSearchParams()
  if (p.sa) q.set('sa', p.sa)
  if (p.soundoff) q.set('soundoff', p.soundoff)
  if (p.correction) q.set('correction', p.correction)
  const s = q.toString()
  return s ? `${CORRECTIONS_PAGE_PATH}?${s}` : CORRECTIONS_PAGE_PATH
}
