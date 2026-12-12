// Server-side numbers for the "Sent to McDo" card: the viewer's scoped backlog AND new-lane counts, added together (same scope, same RPC, same
// projection as the progress page; fail closed), reduced to the two figures the card shows. No AI budget or pace is read on
// a queue load. A failed read hides the card instead of failing the queue page.
import 'server-only'
import { loadMcdoBacklog, type McdoAccess } from './progress'
import { mcdoCardSummary, type McdoCardSummary } from './card'

export async function loadMcdoCard(access: McdoAccess): Promise<McdoCardSummary | null> {
  try {
    const { backlog, newQueue } = await loadMcdoBacklog({ access })
    return mcdoCardSummary(backlog, newQueue)
  } catch (error) {
    console.error('[mcdo-form] card read failed', { error })
    return null
  }
}
