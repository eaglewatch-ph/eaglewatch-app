#!/usr/bin/env node
// claude-md rulebook guard.
//
// CLAUDE.md is the always-loaded rulebook for every agent (and the review bot)
// working in this repo. PR #897 nearly demonstrated the failure mode this guard
// exists for: a whole-file rewrite doesn't conflict line-by-line, it silently
// WINS — #897 would have reverted the #901 rewrite of invariant #5 without a
// single merge conflict. Nothing but a human diff stood in the way.
//
// So this asserts the structural inventory a rewrite must preserve, plus that
// the file's claims about tooling still hold:
//   1. Invariants are numbered `### 1.` … `### N.` contiguously, N >= 18.
//      (Adding #19 is fine; renumbering or dropping one is not.)
//   2. The load-bearing section headings all exist.
//   3. Every hard-rule back-reference `(#N)` points at an existing invariant.
//   4. Every `npm run <script>` it names exists in package.json.
//   5. Every `scripts/*.mjs` it names exists on disk.
//   6. Every workflow `*.yml` it names exists under .github/workflows/.
//   7. Every repo path in the "Where things live" table exists on disk.
//   8. Every `docs/agent-guide/` link and every `↗tag` (resolved through the
//      "Rule tags:" legend line) lands on an existing file and anchor.
//
// PRs run this via static-guards.yml; local pushes and verify run it too.
// Check both the always-loaded summary and the full topic guide so moving
// explanations out of CLAUDE.md does not remove their structural/path checks.
//
// 🚨 Structure vs claims. Rules 1, 2 and 7's SECTION BOUNDARIES read markdown
// structure, so they run against `blankFencesAndComments(md)` — text inside a
// ``` fence or an `<!-- -->` comment is not a heading, and neither is a heading
// spelled in the middle of a sentence. Before that (the #1041 audit filed this
// guard as *fails OPEN*; a two-fixture pair confirmed seven holes) every
// load-bearing heading could be deleted and a decoy left in a fence, a comment
// or prose, and this guard stayed green.
//
// Rules 3–7 keep scanning the RAW text, deliberately. They assert that a claim
// the rulebook makes still holds, and they fail CLOSED: `npm run <deleted>`
// inside a fence is still a false claim. Narrowing them to the stripped text
// would trade these seven holes for a new one. See
// `scripts/lib/claude-md-matchers.mjs`.

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { analyzeClaudeMd, checkGuideRefs } from './lib/claude-md-matchers.mjs'

const md = readFileSync('CLAUDE.md', 'utf8')
const pkg = JSON.parse(readFileSync('package.json', 'utf8'))

const guideFiles = readdirSync('docs/agent-guide').filter((f) => f.endsWith('.md')).sort()
const guide = guideFiles.map((f) => readFileSync(`docs/agent-guide/${f}`, 'utf8')).join('\n')
const summary = analyzeClaudeMd({ md, pkg, exists: existsSync })
const full = analyzeClaudeMd({ md: guide, pkg, exists: existsSync })
const errors = [
  ...summary.errors.map((e) => `CLAUDE.md: ${e}`),
  ...full.errors.map((e) => `docs/agent-guide: ${e}`),
]
const { invariants } = summary
const npmRefs = new Set([...summary.npmRefs, ...full.npmRefs])

// Summary links are the entry points to the full rules: a deleted topic or
// anchor must fail even when the remaining files still satisfy the inventory.
// The `↗tag` markers are resolved through the legend line and checked the same way.
errors.push(
  ...checkGuideRefs({ md, read: (p) => (existsSync(p) ? readFileSync(p, 'utf8') : null) }),
)

if (errors.length > 0) {
  console.error(`✗ claude-md guard: ${errors.length} problem(s) in the rulebook\n`)
  for (const e of errors) console.error(`  • ${e}`)
  console.error(
    '\n  CLAUDE.md is the always-loaded rulebook; a rewrite that drops an invariant',
  )
  console.error('  or names tooling that no longer exists silently misleads every agent.')
  console.error('  Fix the file (or the code it describes) rather than deleting the claim.')
  process.exit(1)
}

console.log(
  `✓ claude-md guard: ${invariants.length} invariants contiguous, ` +
    `${npmRefs.size} npm scripts + all named guard scripts/workflows/paths verified ` +
    `across CLAUDE.md and ${guideFiles.length} guide files`,
)
