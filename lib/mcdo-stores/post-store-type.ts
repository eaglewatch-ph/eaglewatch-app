import 'server-only'
import type { ReconClassification } from '@/app/dashboard/reports/securityassistant/mcdonalds/stores/reconcile/types'

/** The McDo store code this post is linked to (any store row, open or closed), or null. A failed read throws. */
export async function loadLinkedStoreCode(supabase: any, detachmentId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('mcdo_stores').select('store_code').eq('detachment_id', detachmentId).order('id').limit(1).maybeSingle()
  if (error) throw new Error('Could not load the linked McDo store.')
  return (data?.store_code as string | null | undefined) ?? null
}

/**
 * What the post form shows under "McDo store type": the post's classification on Reconcile and the store it is linked to. Two session
 * reads; a failed read throws so the page errors rather than showing a wrong default (a wrong Corporate would let a save remove a franchise row).
 */
export async function loadPostStoreType(
  supabase: any,
  detachmentId: string,
): Promise<{ classification: ReconClassification | null; linkedStoreCode: string | null }> {
  const { data, error } = await supabase
    .from('mcdo_detachment_recon').select('classification').eq('detachment_id', detachmentId).maybeSingle()
  if (error) throw new Error('Could not load the McDo store type.')
  return {
    classification: (data?.classification as ReconClassification | null | undefined) ?? null,
    linkedStoreCode: await loadLinkedStoreCode(supabase, detachmentId),
  }
}
