// Unit test for the claude-md rulebook guard's matchers
// (`scripts/lib/claude-md-matchers.mjs`, used by `npm run lint:claude-md`).
//
// **Why this file exists.** The #1041 guard audit filed this guard as *fails
// OPEN*, and a two-fixture pair (structure present / structure deleted) plus a
// control confirmed SEVEN holes — every one of them the same defect. The guard
// read CLAUDE.md as a flat string, so text markdown does NOT render as document
// structure was accepted as structure:
//
//   • `md.includes('## Hard rules')` is a substring test, satisfied by a decoy
//     in a ``` fence, in an `<!-- -->` comment, or in ordinary prose.  (3)
//   • `/^### (\d+)\. /gm` counted `### N.` lines inside fences and comments, so
//     a decoy left where a deleted invariant used to be kept the sequence
//     contiguous and the count at 18.                                     (2)
//   • The "Where things live" slice was cut with raw `indexOf`, so a fenced
//     line beginning `## ` truncated the section and an earlier decoy mention
//     moved its start — both leaving real path claims unchecked.          (2)
//
// Each of the seven is pinned below as a PAIR: the plain deletion (the control,
// which the old guard already caught — without it "the new guard is red" could
// just mean the fixture was never in scope) and the decoy variant (which it did
// not). Both must be red.
//
// **The opposite direction is tested just as hard.** Rules 3–7 read the RAW
// text on purpose, because they fail CLOSED — a `npm run <deleted>` written
// inside a fence is still a false claim in the rulebook. The obvious "fix"
// (strip fences everywhere) would have traded seven holes for a new one, so
// the `raw-scope` block asserts fenced and commented CLAIMS are still checked.
// Structure from the stripped text, claims from the raw text: that asymmetry is
// the design, and neither half is allowed to drift.

import { existsSync, readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  analyzeClaudeMd,
  blankFencesAndComments,
  checkGuideRefs,
  classifyHeading,
  findHeadings,
  findInvariants,
  headingMatches,
  resolveRuleTags,
  sectionSlice,
  MIN_INVARIANTS,
  REQUIRED_SECTIONS,
} from '../lib/claude-md-matchers.mjs'

// ---------------------------------------------------------------------------
// A minimal but VALID rulebook. Deliberately synthetic: these tests assert the
// matchers' behaviour, so they must not go red the next time someone edits the
// real CLAUDE.md. (The real file gets its own assertion at the bottom.)
// ---------------------------------------------------------------------------

const INVARIANTS = Array.from(
  { length: MIN_INVARIANTS },
  (_, i) => `### ${i + 1}. Invariant ${i + 1}\n\nBody text.\n`,
).join('\n')

const VALID_MD = `# CLAUDE.md

Preamble.

## Architecture invariants — get these wrong and things break

${INVARIANTS}
## Hard rules

- Don't do the thing (#3).
- Run \`npm run lint:claude-md\` (\`scripts/check-claude-md.mjs\`), gated by \`static-guards.yml\`.

## Where things live

| Concern | Location |
|---|---|
| Helpers | \`lib/real-helper.ts\` |
| Migrations | \`supabase/migrations/\` |

## Schema changes — order of operations

1. Write the migration.

## Domain skills

See the skills.
`

/** Everything the valid fixture claims exists. Anything else does not. */
const REAL_PATHS = new Set([
  'lib/real-helper.ts',
  'supabase/migrations',
  'scripts/check-claude-md.mjs',
  '.github/workflows/static-guards.yml',
])

const PKG = { scripts: { 'lint:claude-md': 'node scripts/check-claude-md.mjs' } }

const analyze = (md: string) =>
  analyzeClaudeMd({ md, pkg: PKG, exists: (p: string) => REAL_PATHS.has(p) })

const errorsFor = (md: string) => analyze(md).errors

/** Replace exactly once, asserting the edit actually applied — a fixture that
 *  silently no-ops produces a green test that measured nothing. */
function sub(md: string, from: string, to: string): string {
  expect(md).toContain(from)
  const out = md.replace(from, to)
  expect(out).not.toBe(md)
  return out
}

// ---------------------------------------------------------------------------

describe('the fixture itself', () => {
  it('is clean — otherwise every "is red" assertion below is vacuous', () => {
    expect(errorsFor(VALID_MD)).toEqual([])
  })

  it('has the shape the guard requires', () => {
    const { invariants } = analyze(VALID_MD)
    expect(invariants).toHaveLength(MIN_INVARIANTS)
    expect(REQUIRED_SECTIONS).toHaveLength(5)
  })
})

// ===========================================================================
// THE SEVEN FAIL-OPEN HOLES, each as a control/decoy pair.
// ===========================================================================

describe('hole 1–3: a section heading deleted, with a decoy left behind', () => {
  // The control. The pre-fix guard already caught this one; if it ever stops
  // being red, the three decoy cases below prove nothing.
  const RENAMED = sub(VALID_MD, '\n## Hard rules\n', '\n## Operating rules\n')

  const missing = (errs: string[]) =>
    errs.some((e) => e.includes('## Hard rules') && !e.includes('appears'))
  const decoyed = (errs: string[]) =>
    errs.some((e) => e.includes('## Hard rules') && e.includes('not as a real heading'))

  it('CONTROL — plain rename is reported missing', () => {
    expect(missing(errorsFor(RENAMED))).toBe(true)
  })

  it('decoy inside a ``` fence does not satisfy the check', () => {
    const md = sub(
      RENAMED,
      '\n## Operating rules\n',
      '\n## Operating rules\n\n```md\n## Hard rules\n```\n',
    )
    expect(decoyed(errorsFor(md))).toBe(true)
  })

  it('decoy inside an HTML comment does not satisfy the check', () => {
    const md = sub(
      RENAMED,
      '\n## Operating rules\n',
      '\n## Operating rules\n\n<!-- dropped: ## Hard rules -->\n',
    )
    expect(decoyed(errorsFor(md))).toBe(true)
  })

  it('decoy in ordinary prose does not satisfy the check', () => {
    const md = sub(
      RENAMED,
      '\n## Operating rules\n',
      '\n## Operating rules\n\nSee the ## Hard rules section for details.\n',
    )
    expect(decoyed(errorsFor(md))).toBe(true)
  })

  it('a heading indented 4 spaces is a code block, not a heading', () => {
    const md = sub(RENAMED, '\n## Operating rules\n', '\n## Operating rules\n\n    ## Hard rules\n')
    expect(decoyed(errorsFor(md))).toBe(true)
  })
})

describe('hole 4–5: an invariant deleted, with a decoy left behind', () => {
  const DROPPED = sub(VALID_MD, '### 5. Invariant 5\n\nBody text.\n\n', '')

  const brokenNumbering = (errs: string[]) =>
    errs.some((e) => e.includes('numbering breaks') || e.includes('numbered invariants'))

  it('CONTROL — plain deletion breaks the sequence', () => {
    expect(brokenNumbering(errorsFor(DROPPED))).toBe(true)
  })

  it('decoy `### 5.` inside a fence does not restore the count', () => {
    const md = sub(DROPPED, '### 6. ', '```md\n### 5. Invariant 5\n```\n\n### 6. ')
    expect(brokenNumbering(errorsFor(md))).toBe(true)
  })

  it('decoy `### 5.` inside an HTML comment does not restore the count', () => {
    const md = sub(DROPPED, '### 6. ', '<!--\n### 5. Invariant 5\n-->\n\n### 6. ')
    expect(brokenNumbering(errorsFor(md))).toBe(true)
  })

  it('explains the decoy rather than only reporting a baffling gap', () => {
    const md = sub(DROPPED, '### 6. ', '```md\n### 5. Invariant 5\n```\n\n### 6. ')
    expect(errorsFor(md).some((e) => e.includes('inside a code fence or HTML comment'))).toBe(true)
  })
})

describe('hole 6–7: the "Where things live" slice', () => {
  const BOGUS = '| Planted | `lib/does-not-exist.ts` |'
  const plant = (md: string, extra = '') =>
    sub(md, '| Helpers |', `${extra}${BOGUS}\n| Helpers |`)

  const caught = (errs: string[]) => errs.some((e) => e.includes('lib/does-not-exist.ts'))

  it('CONTROL — a bogus path inside the section is caught', () => {
    expect(caught(errorsFor(plant(VALID_MD)))).toBe(true)
  })

  it('a fenced line starting "## " does not truncate the section', () => {
    expect(caught(errorsFor(plant(VALID_MD, '```md\n## Not a real heading\n```\n\n')))).toBe(true)
  })

  it('an earlier decoy mention does not move the section start', () => {
    const withDecoy = sub(
      VALID_MD,
      '\n## Hard rules\n',
      '\n```md\n## Where things live\n```\n\n## Hard rules\n',
    )
    expect(caught(errorsFor(plant(withDecoy)))).toBe(true)
  })

  it('the section still ends at the next REAL heading', () => {
    // A path claim below the section boundary is out of scope, as before.
    const md = sub(VALID_MD, '## Domain skills\n\nSee the skills.', '## Domain skills\n\n`lib/outside.ts`')
    expect(caught(errorsFor(md))).toBe(false)
    expect(errorsFor(md).some((e) => e.includes('lib/outside.ts'))).toBe(false)
  })
})

// ===========================================================================
// THE OPPOSITE DIRECTION — claims keep their RAW scope. Stripping fences here
// would close the seven holes above by opening a new one.
// ===========================================================================

describe('raw-scope: claims inside a fence or comment are still checked', () => {
  it('a dangling `npm run` inside a fence is still reported', () => {
    const md = sub(VALID_MD, '\n## Hard rules\n', '\n```sh\nnpm run totally-not-a-script\n```\n\n## Hard rules\n')
    expect(errorsFor(md).some((e) => e.includes('totally-not-a-script'))).toBe(true)
  })

  it('a dangling `scripts/*.mjs` inside a fence is still reported', () => {
    const md = sub(VALID_MD, '\n## Hard rules\n', '\n```sh\n`scripts/check-gone.mjs`\n```\n\n## Hard rules\n')
    expect(errorsFor(md).some((e) => e.includes('scripts/check-gone.mjs'))).toBe(true)
  })

  it('a dangling workflow inside a fence is still reported', () => {
    const md = sub(VALID_MD, '\n## Hard rules\n', '\n```yaml\n`no-such-workflow.yml`\n```\n\n## Hard rules\n')
    expect(errorsFor(md).some((e) => e.includes('no-such-workflow.yml'))).toBe(true)
  })

  it('a bogus path inside a fence INSIDE the section is still reported', () => {
    const md = sub(VALID_MD, '| Helpers |', '```md\n`lib/does-not-exist.ts`\n```\n\n| Helpers |')
    expect(errorsFor(md).some((e) => e.includes('lib/does-not-exist.ts'))).toBe(true)
  })
})

// ===========================================================================
// The primitives.
// ===========================================================================

describe('blankFencesAndComments', () => {
  const blanked = (s: string) => blankFencesAndComments(s)

  it('preserves length and line count exactly (offsets must stay valid)', () => {
    const src = 'a\n```js\nconst x = 1\n```\n<!-- c -->\nb\n'
    const out = blanked(src)
    expect(out).toHaveLength(src.length)
    expect(out.split('\n')).toHaveLength(src.split('\n').length)
  })

  it('blanks backtick fences including their marker lines', () => {
    expect(blanked('x\n```\n## H\n```\ny').replace(/ /g, '.')).toBe('x\n...\n....\n...\ny')
  })

  it('blanks tilde fences', () => {
    expect(blanked('~~~\n## H\n~~~').includes('## H')).toBe(false)
  })

  it('blanks a fence indented up to 3 spaces', () => {
    expect(blanked('   ```sql\n   ## H\n   ```').includes('## H')).toBe(false)
  })

  it('a longer closing marker closes, a shorter one does not', () => {
    // ```` … ``` ‑ the 3-tick line is body, the 4-tick line closes.
    const src = '````\n```\n## H\n````\n## Real'
    const out = blanked(src)
    expect(out).not.toContain('## H')
    expect(out).toContain('## Real')
  })

  it('a tilde line does not close a backtick fence', () => {
    const out = blanked('```\n~~~\n## H\n```\n## Real')
    expect(out).not.toContain('## H')
    expect(out).toContain('## Real')
  })

  it('blanks multi-line HTML comments', () => {
    expect(blanked('a\n<!--\n## H\n-->\nb')).not.toContain('## H')
  })

  it('handles a comment that opens and closes mid-line', () => {
    const out = blanked('keep <!-- hide --> keep2')
    expect(out).toContain('keep')
    expect(out).toContain('keep2')
    expect(out).not.toContain('hide')
  })

  it('a ``` inside a comment does not open a fence', () => {
    const out = blanked('<!-- ``` -->\n## Real')
    expect(out).toContain('## Real')
  })

  it('a <!-- inside a fence does not open a comment', () => {
    const out = blanked('```\n<!--\n```\n## Real')
    expect(out).toContain('## Real')
  })

  it('an unterminated fence blanks the rest of the file (fails CLOSED)', () => {
    expect(blanked('```\n## H\n## Real')).not.toContain('## Real')
  })

  it('an unterminated comment blanks the rest of the file (fails CLOSED)', () => {
    expect(blanked('<!--\n## H\n## Real')).not.toContain('## Real')
  })

  it('a backtick info string containing a backtick is not a fence opener', () => {
    expect(blanked('```js `x`\n## Real\n')).toContain('## Real')
  })

  it('closes a fence on a CRLF line (else the rest of the file is blanked)', () => {
    const out = blanked('```\r\n## Hidden\r\n```\r\n## Real\r\n')
    expect(out).not.toContain('## Hidden')
    expect(out).toContain('## Real')
  })

  it('leaves a file with no fences or comments byte-identical', () => {
    const src = '# T\n\n## A\n\ntext with ` inline code ` and a - dash\n'
    expect(blanked(src)).toBe(src)
  })
})

describe('findHeadings', () => {
  it('reads level, text and an index into the ORIGINAL text', () => {
    const src = 'intro\n## Hard rules\nbody\n'
    const h = findHeadings(blankFencesAndComments(src))
    expect(h).toHaveLength(1)
    expect(h[0].level).toBe(2)
    expect(h[0].text).toBe('## Hard rules')
    expect(src.slice(h[0].index)).toBe('## Hard rules\nbody\n')
  })

  it('accepts 0–3 leading spaces and rejects 4', () => {
    expect(findHeadings('   ## A')).toHaveLength(1)
    expect(findHeadings('    ## A')).toHaveLength(0)
  })

  it('requires a space after the hashes', () => {
    expect(findHeadings('##NoSpace')).toHaveLength(0)
  })

  it('reads a heading on a CRLF line (JS "." does not cross \\r)', () => {
    const h = findHeadings('## Hard rules\r\nbody\r\n')
    expect(h).toHaveLength(1)
    expect(h[0].text).toBe('## Hard rules')
  })

  it('does not read a blockquoted heading as a heading', () => {
    expect(findHeadings('> ## Quoted')).toHaveLength(0)
  })
})

describe('headingMatches', () => {
  it('matches a prefix (the real headings carry an em-dash tail)', () => {
    expect(headingMatches('## Architecture invariants — get these wrong', '## Architecture invariants')).toBe(true)
  })

  it('matches an exact heading', () => {
    expect(headingMatches('## Hard rules', '## Hard rules')).toBe(true)
  })

  it('does not let "## Hard rules" claim "## Hard rulesets"', () => {
    expect(headingMatches('## Hard rulesets', '## Hard rules')).toBe(false)
  })

  it('respects the heading level', () => {
    expect(headingMatches('### Hard rules', '## Hard rules')).toBe(false)
  })
})

describe('findInvariants', () => {
  it('reads the numbers in document order', () => {
    expect(findInvariants('### 1. A\n### 2. B\n')).toEqual([1, 2])
  })

  it('requires the trailing dot-space', () => {
    expect(findInvariants('### 1 A\n')).toEqual([])
  })
})

describe('classifyHeading', () => {
  const classify = (md: string, wanted: string) =>
    classifyHeading(md, findHeadings(blankFencesAndComments(md)), wanted).status

  it('ok for exactly one real heading', () => {
    expect(classify('## Hard rules\n', '## Hard rules')).toBe('ok')
  })

  it('decoy when the text exists but not as a heading', () => {
    expect(classify('see ## Hard rules here\n', '## Hard rules')).toBe('decoy')
  })

  it('absent when the text is nowhere', () => {
    expect(classify('nothing\n', '## Hard rules')).toBe('absent')
  })

  it('decoy when the required text only appears at a deeper heading level', () => {
    // '### Hard rules' CONTAINS '## Hard rules', so a level change must not pass.
    expect(classify('### Hard rules\n', '## Hard rules')).toBe('decoy')
  })

  it('duplicate when two real headings match — a slice would be ambiguous', () => {
    expect(classify('## Hard rules\nx\n## Hard rules\n', '## Hard rules')).toBe('duplicate')
  })

  it('a duplicate heading is reported as an error, not silently tolerated', () => {
    const md = sub(VALID_MD, '\n## Domain skills\n', '\n## Where things live\n\nx\n\n## Domain skills\n')
    expect(errorsFor(md).some((e) => e.includes('must be unique'))).toBe(true)
  })
})

describe('sectionSlice', () => {
  const slice = (md: string, wanted: string) =>
    sectionSlice(md, blankFencesAndComments(md), findHeadings(blankFencesAndComments(md)), wanted)

  it('runs from the heading to the next heading of the same level', () => {
    expect(slice('## A\nbody\n## B\nother\n', '## A')).toBe('## A\nbody\n')
  })

  it('stops at a HIGHER-level heading too', () => {
    expect(slice('## A\nbody\n# Top\nother\n', '## A')).toBe('## A\nbody\n')
  })

  it('does not stop at a deeper heading', () => {
    expect(slice('## A\n### A1\nbody\n## B\n', '## A')).toBe('## A\n### A1\nbody\n')
  })

  it('runs to end of file when nothing follows', () => {
    expect(slice('## A\nbody\n', '## A')).toBe('## A\nbody\n')
  })

  it('returns null when the heading is only a decoy', () => {
    expect(slice('prose ## A here\n', '## A')).toBeNull()
  })
})

// ===========================================================================
// Rule tags: `↗tag` markers resolved through the one "Rule tags:" legend line.
// ===========================================================================

const LEGEND =
  'Rule tags: `↗aN` = anchor `aN` in `docs/agent-guide/architecture.md`, ' +
  '`↗hN` = anchor `hN` in `docs/agent-guide/hard-rules.md`, ' +
  '`↗w` = `docs/agent-guide/workflow.md#agent-pipeline`.'
const tagged = (...tags: string[]) =>
  `# CLAUDE.md\n\n${tags.map((t) => `- A rule. ↗${t}`).join('\n')}\n\n${LEGEND}\n`

describe('rule tags', () => {
  it('resolves numbered and named tags to path + anchor, none dropped', () => {
    // A legend parse that drops a tag would skip that tag's anchor check.
    const { refs, errors } = resolveRuleTags(tagged('h11', 'a5', 'w'))
    expect(errors).toEqual([])
    expect(refs).toEqual([
      { tag: 'h11', path: 'docs/agent-guide/hard-rules.md', anchor: 'h11' },
      { tag: 'a5', path: 'docs/agent-guide/architecture.md', anchor: 'a5' },
      { tag: 'w', path: 'docs/agent-guide/workflow.md', anchor: 'agent-pipeline' },
    ])
  })

  it('reports a tag whose prefix the legend does not know', () => {
    // A typo'd tag (`↗hh11`) would otherwise point nowhere, unchecked.
    const { errors } = resolveRuleTags(tagged('hh11'))
    expect(errors).toEqual(['rule tag ↗hh11 has no entry in the "Rule tags:" legend line'])
  })

  it('reports a malformed tag instead of skipping it or reading a prefix of it', () => {
    // `↗H11` was skipped silently and `↗h11-extra` resolved as `h11`: a rule pointing nowhere with the guard green.
    expect(resolveRuleTags(tagged('H11')).errors).toEqual([
      'rule tag ↗H11 has no entry in the "Rule tags:" legend line',
    ])
    expect(resolveRuleTags(tagged('h11-extra')).errors).toEqual([
      'rule tag ↗h11-extra has no entry in the "Rule tags:" legend line',
    ])
  })

  const guide: Record<string, string> = {
    'docs/agent-guide/hard-rules.md': '<a id="h11"></a>\n## Rule\n',
    'docs/agent-guide/architecture.md': '<a id="a5"></a>\n## Dates\n',
    'docs/agent-guide/workflow.md': '## Agent pipeline\n',
  }
  const read = (p: string) => guide[p] ?? null

  it('accepts tags whose anchors exist in the guide', () => {
    expect(checkGuideRefs({ md: tagged('h11', 'a5', 'w'), read })).toEqual([])
  })

  it('reports a tag whose anchor was renamed in the guide', () => {
    // A renamed hard-rules section while CLAUDE.md still cites it.
    const renamed: Record<string, string> = { ...guide, 'docs/agent-guide/hard-rules.md': '<a id="h99"></a>\n## Rule\n' }
    expect(
      checkGuideRefs({ md: tagged('h11'), read: (p) => renamed[p] ?? null }),
    ).toEqual(['CLAUDE.md: missing guide anchor docs/agent-guide/hard-rules.md#h11'])
  })
})

// ===========================================================================
// The live tree. The fixture above proves the matchers; this proves the file
// they are pointed at is actually clean, so a red in CI means a real edit.
// ===========================================================================

describe('the real CLAUDE.md', () => {
  it('passes every rule', () => {
    const md = readFileSync('CLAUDE.md', 'utf8')
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
    const { errors, invariants } = analyzeClaudeMd({
      md,
      pkg,
      exists: existsSync,
    })
    expect(errors).toEqual([])
    expect(invariants.length).toBeGreaterThanOrEqual(MIN_INVARIANTS)
  })
})
