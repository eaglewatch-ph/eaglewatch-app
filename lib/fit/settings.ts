import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { parseFitWeights } from './weights'
import type { FitWeights } from './types'

export const FIT_WEIGHTS_KEY = 'fit.weights'

/** The saved weights, or the built-in ones. `strict` throws on a lost read: a form that showed the built-in ones then would save them over the real ones. */
export async function getFitWeights({ strict = false }: { strict?: boolean } = {}): Promise<FitWeights> {
  const supabase = await createClient()
  const { data, error } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', FIT_WEIGHTS_KEY)
    .maybeSingle()
  if (error && strict) throw new Error(`getFitWeights: ${error.message}`)
  return parseFitWeights(data?.value ?? null)
}
