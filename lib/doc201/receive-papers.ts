// lib/doc201/receive-papers.ts
// Pure: one guard's copy-status rows as the "Receive originals" screen lists them, one entry per paper. The lanes are those of the
// one-by-one "Mark hard copy received" dialog (lib/doc201/promise-lanes): the pending renewal first, then the current document.

import { hardBadge, type CopyLane, type CopyStatusRow } from '@/lib/doc201/copy-badges'
import { buildLaneOptions, type PromiseLaneTarget } from '@/lib/doc201/promise-lanes'

export type ReceiveLane = {
  lane: CopyLane
  label: string
  target: PromiseLaneTarget
  expiry: string | null
  /** HR already holds this paper: nothing to receive. */
  held: boolean
  state: string
  /** The effective receipt the screen saw (the writer's compare-and-swap). */
  receiptId: number | null
}

export type ReceivePaper = {
  docKey: string
  docLabel: string
  /** Default first; empty = nothing to receive (no document, or only a cancelled renewal). */
  lanes: ReceiveLane[]
}

export function toReceivePapers(rows: CopyStatusRow[], submittedAt: Record<string, string | null>, today: string): ReceivePaper[] {
  const byDoc = new Map<string, CopyStatusRow[]>()
  for (const r of rows) byDoc.set(r.doc_key, [...(byDoc.get(r.doc_key) ?? []), r])
  return [...byDoc].map(([docKey, docRows]) => ({
    docKey,
    docLabel: docRows[0].doc_label ?? docKey,
    lanes: buildLaneOptions(docRows, submittedAt).map((option) => {
      const row = docRows.find((r) => r.lane === option.lane && r.lane_state === 'active')!
      const held = row.possession === 'with_hr'
      return {
        ...option,
        expiry: row.expiry_date,
        held,
        state: held ? 'HR has the original' : hardBadge(row, today).label,
        receiptId: row.hard_receipt_id,
      }
    }),
  }))
}
