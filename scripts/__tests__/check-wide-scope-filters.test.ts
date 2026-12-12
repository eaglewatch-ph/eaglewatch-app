import { describe, it, expect } from 'vitest'
import { analyzeSource } from '../check-wide-scope-filters.mjs'

type Problem = { line: number; col: string; varName: string; detail: string }

const hits = (src: string): Problem[] => (analyzeSource(src) as { problems: Problem[] }).problems
const count = (src: string) => hits(src).length

// The shape that actually shipped broken, reduced to its structure. Full
// original: git show 643e77d5:lib/dtr-actions.ts — the ids arrive as a
// PARAMETER, which is why provenance-based detection cannot see this at all.
const BULK_UPDATE_BEFORE = `
export async function confirmDtrEntries(detachmentIds: string[], dateStart: string) {
  const scoped = intersectAllowed(detachmentIds, allowed)
  const { error } = await supabase
    .from('dtr_entries')
    .update({ confirmed_at: new Date().toISOString() })
    .in('detachment_id', scoped)
    .gte('work_date', dateStart)
}
`

const BULK_UPDATE_AFTER = `
export async function confirmDtrEntries(detachmentIds: string[], dateStart: string) {
  const scoped = intersectAllowed(detachmentIds, allowed)
  await selectAllInChunks(scoped, (chunk) =>
    supabase.from('dtr_entries').update({ confirmed_at: now }).in('detachment_id', chunk))
}
`

describe('check-wide-scope-filters', () => {
  it('flags the bulk-UPDATE shape that shipped broken', () => {
    expect(count(BULK_UPDATE_BEFORE)).toBe(1)
    expect(hits(BULK_UPDATE_BEFORE)[0].col).toBe('detachment_id')
  })

  it('passes once the same code is chunked', () => {
    expect(count(BULK_UPDATE_AFTER)).toBe(0)
  })

  describe('scope columns', () => {
    it.each([
      'detachment_id',
      'store_id',
      'client_id',
      'home_detachment_id',
      // The remaining SCOPE_COLS entries — previously untested. Two of these
      // (`detachments.client_id`, `employees.detachment_id`) contain a `.`
      // that the guard escapes via `col.replace('.', '\\.')`, a single-shot
      // String#replace: it only escapes the FIRST `.` in the name. All four
      // current entries have exactly one dot each so this is not (yet) a live
      // bug, but the escaping is fragile — a future two-dot column would
      // silently go unescaped-on-the-second-dot. Pinning today's correct
      // behaviour here is what would catch that regression.
      'prior_detachment_id',
      'detachments.client_id',
      'detachment_client_id',
      'employees.detachment_id',
    ])('flags a wide filter on %s', (col) => {
      expect(count(`q.in('${col}', scopeIds)`)).toBe(1)
    })

    it('ignores columns that are not scope columns', () => {
      // Bounded by whatever query produced them; flagging these would drown the
      // signal (710 call sites pass a variable to .in()).
      expect(count(`q.in('guard_id', guardIds)`)).toBe(0)
      expect(count(`q.in('id', ids)`)).toBe(0)
      expect(count(`q.in('module_id', moduleIds)`)).toBe(0)
    })
  })

  describe('already-safe patterns', () => {
    it('ignores the shared chunk helpers', () => {
      expect(count(`selectAllInChunks(detIds, (chunk) => q.in('detachment_id', chunk))`)).toBe(0)
      expect(count(`selectInChunks(detIds, (c) => q.in('detachment_id', c))`)).toBe(0)
      expect(count(`selectAllInChunks<Row>(detIds, (chunk) => q.in('detachment_id', chunk))`)).toBe(0)
    })

    it('ignores the hand-rolled chunk loop (47 sites use it)', () => {
      expect(count(`for (const ids of chunk(detIds, 50)) { await q.in('detachment_id', ids) }`)).toBe(0)
      expect(count(`for (const batch of chunkIds(detIds)) { await q.in('detachment_id', batch) }`)).toBe(0)
    })

    it('ignores a manual slice batch', () => {
      expect(count(`const slice = detIds.slice(i, i + 50); await q.in('detachment_id', slice)`)).toBe(0)
    })

    it('ignores literal arrays and UPPER_SNAKE constants', () => {
      expect(count(`q.in('detachment_id', ['one-id'])`)).toBe(0)
      expect(count(`q.in('detachment_id', DETACHMENT_ACTIVE_STATUSES)`)).toBe(0)
    })
  })

  describe('escape hatch', () => {
    it('respects wide-scope-ok on the line above', () => {
      expect(count(`
        // wide-scope-ok: supervisor scope, max 26
        q.in('detachment_id', scopeIds)
      `)).toBe(0)
    })

    it('respects wide-scope-ok on the same line', () => {
      expect(count(`q.in('detachment_id', scopeIds) // wide-scope-ok: max 26`)).toBe(0)
    })

    it('requires a reason, not a bare marker', () => {
      expect(count(`
        // wide-scope-ok:
        q.in('detachment_id', scopeIds)
      `)).toBe(1)
    })

    it('is NOT satisfied by an empty reason in the block-comment form', () => {
      // Regression: a bare `\S+` with no anchor is satisfied by the comment's
      // OWN terminator. `/* wide-scope-ok: */` has no reason at all, but the
      // first non-space token after the colon is "*/" itself — two non-space
      // characters, which `\S+` happily matched. Same shape, same fix
      // (`(?!\*\/)`) as the tap-target guard's OPT_OUT.
      expect(count(`
        /* wide-scope-ok: */
        q.in('detachment_id', scopeIds)
      `)).toBe(1)
    })

    it('still accepts a real reason in the block-comment form', () => {
      expect(count(`
        /* wide-scope-ok: supervisor scope, max 26 */
        q.in('detachment_id', scopeIds)
      `)).toBe(0)
    })
  })

  describe('scanner robustness', () => {
    it('ignores a filter that is only mentioned in a comment', () => {
      expect(count(`// historically this was q.in('detachment_id', detIds)`)).toBe(0)
      expect(count(`/* q.in('detachment_id', detIds) */`)).toBe(0)
    })

    it('reports the line the filter is actually on', () => {
      const src = `const a = 1\nconst b = 2\nq.in('detachment_id', scopeIds)\n`
      expect(hits(src)[0].line).toBe(3)
    })

    it('does not treat an intersect as proof of narrowness', () => {
      // For an admin the allow-list is null and intersectAllowed is a no-op —
      // exactly how lib/dtr-actions.ts became the worst site in PR #785. Both
      // the inline-call and the via-variable spellings must still be flagged.
      expect(count(`q.in('detachment_id', intersectAllowed(ids, allowed))`)).toBe(1)
      expect(count(`const scoped = intersectAllowed(ids, allowed)\nq.in('detachment_id', scoped)`)).toBe(1)
    })

    it('does not let a // or /* embedded in a STRING blank a real filter', () => {
      // Regression: scrub() deliberately leaves single/double-quoted strings
      // unblanked (so a literal `.in('detachment_id', …)` still matches after
      // scrubbing) — but it used to not recognize them as strings AT ALL while
      // scanning for comment openers either. A `//` inside a URL constant, or
      // an unterminated `/*` inside an example string, was read as a real
      // comment start: `//` blanks the rest of that line (eating a filter on
      // the same line), and an unterminated `/*` — no closing `*/` anywhere
      // later in the file — blanks EVERYTHING after it, hiding every
      // subsequent filter. This is the tap-target guard's
      // `accept="image/*"`-never-closes bug, in this guard's own scanner.
      const unterminatedBlockInString = `
        const HELP = 'pattern is a/*b (glob-ish), see docs'
        export async function confirmDtrEntries(detachmentIds) {
          const scoped = intersectAllowed(detachmentIds, allowed)
          await supabase.from('dtr_entries').update({x:1}).in('detachment_id', scoped)
        }
      `
      expect(count(unterminatedBlockInString)).toBe(1)

      const lineCommentInString = `
        export async function f(detachmentIds) {
          const url = 'https://x.com/callback'; return q.in('detachment_id', detachmentIds)
        }
      `
      expect(count(lineCommentInString)).toBe(1)
    })

    it('still ignores a genuinely terminated /* … */ inside a string', () => {
      expect(
        count(`
          const NOTE = 'see /* example */ for details'
          q.in('detachment_id', scopeIds)
        `),
      ).toBe(1)
    })
  })
})

// 🚨 Two ways a perfectly good `wide-scope-ok:` marker read as NO marker — the
// `.in(` stayed flagged whether or not anyone had written one, so the
// delete-and-restore positive control on such a file proved nothing.
describe('the opt-out marker — spellings and placement', () => {
  const chain = (marker = '') =>
    [`const rows = await supabase`, `  .from('t')`, `  .select('*')`, marker, `  .in('detachment_id', ids)`]
      .filter((l) => l !== '')
      .join('\n')

  it('CONTROL — no marker is flagged, a // marker directly above is not', () => {
    expect(analyzeSource(chain()).problems).toHaveLength(1)
    expect(analyzeSource(chain('  // wide-scope-ok: bounded to one client')).problems).toHaveLength(0)
  })

  // 1,701 files in this repo write block comments as JSDoc. The sibling guard
  // check-action-authz.mjs already carries the bare `\*` alternative.
  it('accepts the JSDoc spelling', () => {
    expect(analyzeSource(chain('  /** wide-scope-ok: bounded to one client */')).problems).toHaveLength(0)
    expect(analyzeSource(chain('  /* wide-scope-ok: bounded to one client */')).problems).toHaveLength(0)
  })

  // 633 `.in(` calls in this tree sit on their own line of a chained builder,
  // where the readable place for the marker is above the STATEMENT — three or
  // more lines up, which a two-line lookback could not reach.
  it('accepts a marker above the start of a chained builder', () => {
    expect(
      analyzeSource(`// wide-scope-ok: bounded to one client\n${chain()}`).problems,
    ).toHaveLength(0)
  })

  // The negative arm, and the reason the lookback WALKS rather than widening to
  // a fixed N: a scope filter answered on a truncated list is a wrong number,
  // so one marker must never silently exempt a different statement's `.in(`.
  it('does NOT let a marker leak from the previous statement', () => {
    const src = `// wide-scope-ok: a different query entirely\nconst other = 1\n\n${chain()}`
    expect(analyzeSource(src).problems).toHaveLength(1)
  })

  it('still rejects a reasonless marker in every spelling', () => {
    expect(analyzeSource(chain('  // wide-scope-ok:')).problems).toHaveLength(1)
    expect(analyzeSource(chain('  /* wide-scope-ok: */')).problems).toHaveLength(1)
    expect(analyzeSource(chain('  /** wide-scope-ok: */')).problems).toHaveLength(1)
  })
})
