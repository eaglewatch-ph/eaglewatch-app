import { formatDmcGroupNo } from '@/lib/store-groups/label'

/** "Group No." on a DMC: the group's number and name AT GENERATION TIME (spec §1: a regenerated
 *  DMC prints the current label; PR 3 freezes it per DMC, decision D5). Number and name come from
 *  ONE statement (store_group_label_for), so a renumber committing between two reads can never
 *  print one group's number beside another group's name. A failed read never blocks a DMC. */
export async function dmcGroupNo(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  detachmentId: string | null,
  /** The number from the caller's own branch read: printed alone if the label read fails. */
  fallbackGroup: number | null = null,
): Promise<string> {
  if (!detachmentId) return ''
  const { data, error } = await supabase.rpc('store_group_label_for', { p_detachment_id: detachmentId })
  if (error || data == null) {
    console.warn('[dmc] store group label unavailable; printing the number only', { error })
    return formatDmcGroupNo(fallbackGroup ?? null, null)
  }
  const parts = data as { store_group: number | null; name: string | null } | null
  return formatDmcGroupNo(parts?.store_group ?? null, parts?.name ?? null)
}
