// The "Export raw entries (CSV)" link on the DTR pivot: the route plus the
// page's CURRENT filters. Empty values are left off so the URL stays readable.
// Pure + client-safe.
export function dtrRawExportHref(
  baseUrl: string,
  f: { periodStart: string; periodEnd: string; sa?: string | null; status?: string | null; q?: string | null },
): string {
  const p = new URLSearchParams()
  p.set('periodStart', f.periodStart)
  p.set('periodEnd', f.periodEnd)
  if (f.sa) p.set('sa', f.sa)
  if (f.status) p.set('status', f.status)
  if (f.q) p.set('q', f.q)
  return `${baseUrl}?${p.toString()}`
}
