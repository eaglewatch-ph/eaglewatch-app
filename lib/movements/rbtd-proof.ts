// lib/movements/rbtd-proof.ts
//
// The proof files of a WAITING return request (request_back_to_duty in pending / needs_review / flagged), for the Queue's
// "Proof: N files" line and the Details thumbnails (#2609 PR 3b-2b, design §13.3). Pure; runs on the server, where the raw stored
// references live: the client only gets links to /api/movements/attachment (never a stored ref).
//
// Own files = the six RBTD file columns. Screening proof the filer did not re-upload stays on the ORIGINAL leave
// (scr_texted|called|proof_attachment_url): it is shown here as a carried file with the LEAVE's id in the link. The leave is the
// acknowledged one with the same type and the same start date as the request. When that leave cannot be told for sure (the lookup
// failed, two leaves match, or none matches while the request could have carried proof), the count is unknown (null: "—"), never 0.

import { inScope, movementAttachmentHref, parseAttachmentRef } from '@/lib/movements/attachment-ref'
import { ON_LEAVE_MOVEMENTS } from '@/app/dashboard/admin/deployment/guard-movement/tracker/categories'

export type RbtdProofFile = { href: string; label: string; image: boolean; fromLeave: boolean }
export type RbtdProof = { count: number | null; files: RbtdProofFile[] }

/** The columns of the raw movement row this reads (stored refs: server only). */
export type RbtdProofRow = {
  id: string
  rbtd_leave_type?: string | null
  rbtd_leave_start?: string | null
  rbtd_attachment_url?: string | null
  rbtd_texted_attachment_url?: string | null
  rbtd_called_attachment_url?: string | null
  rbtd_proof_attachment_url?: string | null
  rbtd_guard_explanation_url?: string | null
  rbtd_atd_attachment_url?: string | null
}

/** An acknowledged leave of the same guard (the loader's candidate rows). */
export type RbtdProofLeave = {
  id: string
  movement_type: string
  effective_date: string
  scr_texted_attachment_url?: string | null
  scr_called_attachment_url?: string | null
  scr_proof_attachment_url?: string | null
}

/** The guard's candidate leaves, or 'error' when the candidate query failed (proof unknown). */
export type RbtdLeaveLookup = RbtdProofLeave[] | 'error'

type Slot = 'texted' | 'called' | 'proof'

// Column order of the Proof list; the three screening slots can be carried over from the leave.
const OWN: { col: keyof RbtdProofRow; label: string; slot?: Slot }[] = [
  { col: 'rbtd_attachment_url', label: 'Attachment' },
  { col: 'rbtd_texted_attachment_url', label: 'Texted the supervisor', slot: 'texted' },
  { col: 'rbtd_called_attachment_url', label: 'Called the supervisor', slot: 'called' },
  { col: 'rbtd_proof_attachment_url', label: 'Proof presented', slot: 'proof' },
  { col: 'rbtd_guard_explanation_url', label: "Guard's explanation" },
  { col: 'rbtd_atd_attachment_url', label: 'ATD attachment' },
]

const IMAGE_EXT = /\.(?:jpe?g|png|webp|gif)$/i

function isImage(ref: ReturnType<typeof parseAttachmentRef>): boolean {
  if (!ref || ref.kind === 'invalid') return false
  return IMAGE_EXT.test(ref.kind === 'private' ? ref.key : ref.path)
}

const day = (v: string | null | undefined) => (v ?? '').slice(0, 10)

export function rbtdProof(row: RbtdProofRow, lookup: RbtdLeaveLookup): RbtdProof {
  const files: RbtdProofFile[] = []
  let unknown = false

  const add = (id: string, col: string, stored: string | null | undefined, label: string, fromLeave: boolean) => {
    const ref = parseAttachmentRef(stored)
    if (!ref) return
    // invalid, or outside the movement namespace (the attachment route 404s it): no link, and the count is unknown
    if (!inScope(ref, 'movement')) { unknown = true; return }
    files.push({ href: movementAttachmentHref(id, col), label, image: isImage(ref), fromLeave })
  }

  // The leave the request returns from: exact type + start date (NOT the page's nearest-date "View leave" target).
  const carryEligible = !!row.rbtd_leave_start && (ON_LEAVE_MOVEMENTS as readonly string[]).includes(row.rbtd_leave_type ?? '')
  const matches = lookup === 'error' || !carryEligible
    ? []
    : lookup.filter((l) => l.movement_type === row.rbtd_leave_type && day(l.effective_date) === day(row.rbtd_leave_start))
  const leave = matches.length === 1 ? matches[0] : null
  if (lookup === 'error' || matches.length > 1) unknown = true

  let emptyScreeningSlot = false
  for (const { col, label, slot } of OWN) {
    const stored = row[col]
    if (slot && !stored) {
      emptyScreeningSlot = true
      const carriedCol = `scr_${slot}_attachment_url` as const
      if (leave) add(leave.id, carriedCol, leave[carriedCol], `${label} (from leave)`, true)
      continue
    }
    add(row.id, col, stored, label, false)
  }
  if (carryEligible && emptyScreeningSlot && !leave) unknown = true

  return { count: unknown ? null : files.length, files }
}
