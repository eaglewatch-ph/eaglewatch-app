import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { parseFitWeights } from './weights'
import type { FitWeights } from './types'

export const FIT_WEIGHTS_KEY = 'fit.weights'

export async function getFitWeights(): Promise<FitWeights> {
  const supabase = await createClient()
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', FIT_WEIGHTS_KEY)
    .maybeSingle()
  return parseFitWeights(data?.value ?? null)
}
