import { dtrRawExportResponse } from '@/lib/dtr/raw-export-handler'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * Raw DTR entries CSV (one row per dtr_entries row) for the `Planet Sports` DTR page,
 * scoped and filtered exactly like the page — see lib/dtr/raw-export-handler.ts.
 */
// authz-ok: delegates to dtrRawExportResponse (lib/dtr/raw-export-handler.ts), which redirects the signed-out, 403s unless admin tier /
//   supervisor / sa, and scopes every read with loadDmcScope on the caller's session client.
export async function GET(request: Request) {
  return dtrRawExportResponse(request, { clientName: 'Planet Sports', clientSlug: 'planet-sports' })
}
