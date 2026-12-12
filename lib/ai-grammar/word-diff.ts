// Word-level before/after segments for a suggestion card (spec §5.3). Pure and
// client-safe. Joining every non-removed segment rebuilds `after` exactly, and
// every non-added segment rebuilds `before` (pinned by the tests) — the card
// renders the suggestion from these segments, so a lossy diff would show the
// reviewer text that is not what Approve saves. diffWordsWithSpace, not
// diffWords: diffWords collapses runs of whitespace, so the before side would
// not rebuild a multi-line narrative exactly.
import { diffWordsWithSpace } from 'diff'

export type DiffSegment = { kind: 'same' | 'added' | 'removed'; text: string }

export function wordDiff(before: string, after: string): DiffSegment[] {
  return diffWordsWithSpace(before, after).map((c) => ({
    kind: c.added ? 'added' : c.removed ? 'removed' : 'same',
    text: c.value,
  }))
}
