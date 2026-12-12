// Repeat chains for ongoing-equipment UIRs (spec D8 / §5.4 / §12.2; plan Task 5). Pure: the
// caller groups members by detachment + our-type and passes one group at a time. Day math is on
// PHT calendar days via lib/datetime/pht (invariant 5); this module never reads the clock.
import { addDaysPHT, diffDaysPHT } from '@/lib/datetime/pht'

/** A gap between consecutive eligible members of more than this many days starts a new chain. */
export const CHAIN_GAP_DAYS = 7
/** A new send in a chain waits until this many days after the last anchor/send. */
export const CHAIN_SEND_EVERY_DAYS = 7

export type ChainAnchor = 'sent' | 'duplicate' | 'uncertain' | 'manual' | 'forced'

export type ChainMember = {
  uirId: string
  /** Incident PHT day "YYYY-MM-DD" (from `incidentPht()`). */
  incidentDay: string
  /**
   * Tie-break after the incident day: `uir_mcdo_sends.filed_at`, which is the server RECEIPT time
   * (`guard_uirs.created_at`) on purpose, NOT the guard's Submit time (`guard_uirs.filed_at`, which
   * which DATE REPORTED and the incident-after-filing check (`incidentPht`, the `incident_time_suspect` hold) use; see `UirFacts.filedAtIso` in load.ts; #2065). Receipt order keeps a report that
   * synced late from an offline queue after a same-day sibling that was already sent, so it becomes a
   * repeat. Ordering by Submit time would put it before that anchor and send the same problem to
   * McDo twice. Do not "align" the two columns (issue #2050).
   */
  filedAt: string
  /**
   * Already in McDo's form (or must be treated so): `sent`, `duplicate` (hand-filed), `manual`
   * receipt, `forced` (force_send) or `uncertain` (counted conservatively). null = not yet.
   */
  anchor: ChainAnchor | null
  /** Held rows are chain members for the gap rule but never anchor and never send. */
  held: boolean
  /** Ineligible members are ignored entirely (not even for the gap rule). */
  eligible: boolean
}

export type ChainDecision = {
  /** `fixed` = already anchored; `send` = send now; `repeat` = `skipped_repeat`; `held` = held row. */
  decision: 'send' | 'repeat' | 'held' | 'fixed'
  /** Chain's first non-held member (first member when every member is held). */
  firstUirId: string
  /** An anchor or send precedes this member in its chain (a weekly update, not the first report). */
  isUpdate: boolean
  /** For `repeat`: the last anchor/send before it; otherwise null. */
  repeatOf: string | null
  /** Last member's incident day + 7 (the chain stays open through this day). */
  chainOpenUntil: string
}

function compareMembers(a: ChainMember, b: ChainMember): number {
  if (a.incidentDay !== b.incidentDay) return a.incidentDay < b.incidentDay ? -1 : 1
  if (a.filedAt !== b.filedAt) return a.filedAt < b.filedAt ? -1 : 1
  return a.uirId < b.uirId ? -1 : a.uirId > b.uirId ? 1 : 0
}

export function decideChains(members: ChainMember[]): Map<string, ChainDecision> {
  const sorted = members.filter((m) => m.eligible).sort(compareMembers)

  const chains: ChainMember[][] = []
  for (const m of sorted) {
    const current = chains[chains.length - 1]
    const prev = current?.[current.length - 1]
    if (current && prev && diffDaysPHT(prev.incidentDay, m.incidentDay) <= CHAIN_GAP_DAYS) current.push(m)
    else chains.push([m])
  }

  const out = new Map<string, ChainDecision>()
  for (const chain of chains) {
    const first = chain.find((m) => !m.held) ?? chain[0]!
    const chainOpenUntil = addDaysPHT(chain[chain.length - 1]!.incidentDay, CHAIN_GAP_DAYS)
    let lastAnchor: ChainMember | null = null
    for (const m of chain) {
      const isUpdate = lastAnchor !== null
      const base = { firstUirId: first.uirId, isUpdate, chainOpenUntil }
      if (m.anchor !== null) {
        out.set(m.uirId, { ...base, decision: 'fixed', repeatOf: null })
        lastAnchor = m
      } else if (m.held) {
        out.set(m.uirId, { ...base, decision: 'held', repeatOf: null })
      } else if (lastAnchor === null || diffDaysPHT(lastAnchor.incidentDay, m.incidentDay) >= CHAIN_SEND_EVERY_DAYS) {
        out.set(m.uirId, { ...base, decision: 'send', repeatOf: null })
        lastAnchor = m
      } else {
        out.set(m.uirId, { ...base, decision: 'repeat', repeatOf: lastAnchor.uirId })
      }
    }
  }
  return out
}
