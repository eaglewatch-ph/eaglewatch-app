// Single source of truth for resolving the effective Critical Incident email
// recipients of a detachment: the site's own list when non-empty, otherwise the
// client-level default (override-replaces). Pure — no I/O. Imported by the CI
// send path, the remediation completeness model, and the form/profile hints.
export function resolveCiRecipients(input: {
  site: string[] | null | undefined
  client: string[] | null | undefined
}): string[] {
  const site = (input.site ?? []).map((s) => s.trim()).filter(Boolean)
  if (site.length > 0) return site
  return (input.client ?? []).map((s) => s.trim()).filter(Boolean)
}
