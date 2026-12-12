import { soundoffHistoryExportResponse } from '@/lib/soundoff/history-export-handler'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/**
 * Raw guard sound-offs CSV for the Sound-off History page: its own filters, its own
 * scope, every row in a window of at most 93 days — see lib/soundoff/history-export-handler.ts.
 */
// authz-ok: delegates to soundoffHistoryExportResponse (lib/soundoff/history-export-handler.ts), which redirects the signed-out, 403s unless
//   soundoffHistoryScope(roles).canSeeAll, and reads through the caller's session client narrowed to their assigned detachments.
export async function GET(request: Request) {
  return soundoffHistoryExportResponse(request)
}
