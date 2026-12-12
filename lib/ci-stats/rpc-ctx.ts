// Shared RpcCtx builder for public.ci_stats / ci_stats_now / ci_stats_rows'
// jsonb argument (mcdoClientId + targets). Used by BOTH the page's server
// actions (stats/actions.ts) and the export route (api/export/ci-stats).
//
// Deliberately NOT exported from stats/actions.ts, even though that file
// already has an identical private ctx() — that file is 'use server', and
// every export from a 'use server' module becomes its own POST-able server
// action endpoint. Exporting ctx() from there would mint a new
// unauthenticated-by-default RPC surface (it does a real DB read) and trip
// lint:authz. This plain module has no such surface.
import { MCDO_CLIENT_NAME } from '@/lib/mcdo-stores/constants'
import type { RpcCtx } from './params'
import { loadCiTargets } from './targets'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function buildCiRpcCtx(supabase: any): Promise<RpcCtx> {
  const [{ data: mcdo }, targets] = await Promise.all([
    supabase.from('clients').select('id').eq('name', MCDO_CLIENT_NAME).maybeSingle(),
    loadCiTargets(),
  ])
  return { mcdoClientId: (mcdo?.id as string | null) ?? null, targets }
}
