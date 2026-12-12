// Single source of truth for the public CI share URL.
//
// Both the manual share dialog and the auto-minted link on incident emails
// build this URL. It lived in two places once and the copies drifted onto a
// dead localhost fallback (PR #819) — hence one shared builder.

/** Public, no-sign-in report page for a share token. */
export function ciShareUrl(token: string): string {
  const base = process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'
  return `${base}/ci/share/${token}`
}
