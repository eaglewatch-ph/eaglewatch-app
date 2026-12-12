// Head-SA "My stores / All <client>" resolution shared by the McDonald's and Planet Sports
// Sound-off pages (they used to carry two identical copies). The switch narrows the LIST only;
// cell-action permission stays on getSaActionableDetachmentIds.
import { getHeadClientIds } from '@/lib/sa-scope/head'
import { getAccessibleDetachmentIds } from '@/lib/dtr-scope'

export type SoundoffHeadView = {
  /** Clients the viewer heads (empty for admins, non-SAs and every failure). */
  headClients: string[]
  /** The viewer heads THIS page's client — the only case that shows the switch. */
  isHead: boolean
  /** ?mine=1 honoured (head only). */
  mine: boolean
  /** "My stores": the viewer's OWN Security Assistant assignments; null when not in My-stores mode. */
  ownDetachmentIds: string[] | null
}

export async function resolveSoundoffHeadView(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  args: { userId: string; clientName: string; isSA: boolean; isAdminTier: boolean; mineParam: string | undefined },
): Promise<SoundoffHeadView> {
  // Only a non-admin SA can be a head; resolve the client id only for a viewer who heads some
  // client (everyone else skips the extra read).
  const headClients = args.isSA && !args.isAdminTier ? await getHeadClientIds() : []
  let isHead = false
  if (headClients.length > 0) {
    const { data: clientRow } = await supabase
      .from('clients').select('id').eq('name', args.clientName).maybeSingle()
    const id = (clientRow as { id: string } | null)?.id
    isHead = !!id && headClients.includes(id)
  }
  const mine = isHead && args.mineParam === '1'
  // "My stores" = OWN Security Assistant assignments, never the actionable head union — the same
  // position filter buildSoundoffPageData applies to an ordinary SA, so the two views agree.
  const ownDetachmentIds = mine
    ? ((await getAccessibleDetachmentIds(supabase, args.userId, false, { position: 'Security Assistant' })) ?? [])
    : null
  return { headClients, isHead, mine, ownDetachmentIds }
}
