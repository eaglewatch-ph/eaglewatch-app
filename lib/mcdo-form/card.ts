// The "Sent to McDo" card on the UIR queue (plan Task 12, spec 6.2). Pure projection of the backlog block of the progress
// numbers (already scoped to the viewer by loadMcdoProgress); safe to import from client components.
export const MCDO_PROGRESS_HREF = '/dashboard/reports/securityassistant/uir/mcdo'

export type McdoCardSummary = { notYetSent: number; held: number }

type Counts = { total: number; done: number; held: number }

/**
 * `total` = eligible rows, `done` = sent + duplicate + repeat (as the progress page counts them). The card is one combined
 * "waiting for McDo" figure: the backlog lane plus the new lane (`n`), each clamped on its own.
 */
export function mcdoCardSummary(b: Counts, n?: Counts): McdoCardSummary {
  const waiting = (c: Counts) => Math.max(0, c.total - c.done)
  return { notYetSent: waiting(b) + (n ? waiting(n) : 0), held: Math.max(0, b.held) + (n ? Math.max(0, n.held) : 0) }
}

export function mcdoCardTally(s: McdoCardSummary): { label: string; value: number; sub: string; href: string } {
  return { label: 'Sent to McDo', value: s.notYetSent, sub: `${s.held} held`, href: MCDO_PROGRESS_HREF }
}
