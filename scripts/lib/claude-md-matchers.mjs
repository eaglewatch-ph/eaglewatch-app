// Matchers and pure analysis for the claude-md rulebook guard
// (`scripts/check-claude-md.mjs` / `npm run lint:claude-md`).
//
// Split out for the reason `cron-registry-matchers.mjs` and
// `csv-injection-matchers.mjs` document for theirs: **a matcher that matches
// nothing prints the same cheerful ✔ as one that matches everything.** The
// #1041 guard audit filed this guard as *fails OPEN*, and a two-fixture pair
// (marker present / marker deleted) plus a control confirmed SEVEN holes, all
// one defect: the guard read CLAUDE.md as a flat string, so text that markdown
// does not render as document structure was treated as structure.
//
//   1. `md.includes('## Hard rules')` is a SUBSTRING test. The heading could be
//      deleted outright and the check still passed if the same characters
//      survived anywhere — inside a ``` fence, inside an `<!-- -->` comment, or
//      in ordinary prose ("see the ## Hard rules section"). Three holes.
//   2. `/^### (\d+)\. /gm` counted `### N.` lines inside fences and comments, so
//      a decoy left where a deleted invariant used to be kept the sequence
//      contiguous and the count at 18. Two holes.
//   3. The "Where things live" slice was cut with `indexOf('## Where things
//      live')` and `indexOf('\n## ')` — raw substring searches. A fenced line
//      beginning `## ` truncated the section early, and an earlier decoy
//      mention moved its start, in both cases leaving real path claims
//      unchecked. Two holes.
//
// The fix is `blankFencesAndComments` + line-anchored heading parsing, applied
// ONLY to the three structural rules. **The reference rules (npm scripts, guard
// scripts, workflows, and the paths inside the section) deliberately keep
// scanning the RAW text**, because they fail CLOSED: a `npm run <gone>` written
// inside a fence is still a false claim in the rulebook, and narrowing their
// scope would open a new hole in exchange for closing these. That asymmetry —
// structure from the stripped text, claims from the raw text — is the whole
// design, and both directions are regression-tested.
//
// File reading, reporting and `process.exit` stay in the guard script.

/** An ATX heading: up to 3 leading spaces, 1–6 `#`, then a space. Four spaces
 *  would make it an indented code block, and `#foo` with no space is not a
 *  heading — both per CommonMark, and both already excluded by this shape. */
const HEADING_RE = /^ {0,3}(#{1,6}) +(.*)\r?$/

/** A numbered architecture invariant: `### 12. Title`. Same 0–3 space tolerance. */
export const INVARIANT_RE = /^ {0,3}### (\d+)\. /

/** A fence OPENER: 3+ backticks or 3+ tildes, indented at most 3, plus an
 *  optional info string. */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)\r?$/

/** A fence CLOSER: the same run of markers and nothing else on the line — a
 *  closer takes no info string, which is why it is a separate pattern. */
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/

/**
 * Blank every fenced code block and HTML comment, preserving the file's exact
 * length and line structure so offsets computed on the result index the raw
 * text unchanged. Blanked characters become spaces; newlines are kept.
 *
 * Both constructs are handled in ONE pass, because they nest either way round:
 * a ``` inside a comment must not open a fence, and a `<!--` inside a fence
 * must not open a comment. HTML comments may start and end mid-line; fences are
 * line-level, and their opening and closing marker lines are blanked too.
 *
 * An unterminated fence or comment blanks the rest of the file. That is the
 * fail-CLOSED direction — the required headings then read as missing and the
 * guard goes red — which is the correct way to treat a file whose structure
 * cannot be determined.
 */
export function blankFencesAndComments(md) {
  const out = md.split('')
  let pos = 0
  let fence = null
  let inComment = false

  for (const line of md.split('\n')) {
    const start = pos
    pos += line.length + 1 // +1 for the newline consumed by split
    const blankLine = () => {
      for (let i = start; i < start + line.length; i++) out[i] = ' '
    }

    if (fence) {
      blankLine()
      const m = line.match(FENCE_CLOSE_RE)
      if (m && m[1][0] === fence.char && m[1].length >= fence.len) fence = null
      continue
    }

    if (!inComment) {
      const f = line.match(FENCE_RE)
      // A backtick fence's info string may not itself contain a backtick.
      if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
        blankLine()
        fence = { char: f[1][0], len: f[1].length }
        continue
      }
    }

    // Character scan for HTML comments, which can open and close mid-line.
    for (let i = 0; i < line.length; i++) {
      if (inComment) {
        out[start + i] = ' '
        if (i >= 2 && line.startsWith('-->', i - 2)) inComment = false
      } else if (line.startsWith('<!--', i)) {
        inComment = true
        out[start + i] = ' '
      }
    }
  }

  return out.join('')
}

/**
 * Every real ATX heading, read off the stripped text. `index` is the offset of
 * the line start in the ORIGINAL file (blanking is length-preserving), so a
 * caller can slice the raw text with it.
 */
export function findHeadings(stripped) {
  const headings = []
  let pos = 0
  for (const line of stripped.split('\n')) {
    const m = line.match(HEADING_RE)
    if (m) headings.push({ level: m[1].length, text: `${m[1]} ${m[2]}`.trimEnd(), index: pos })
    pos += line.length + 1
  }
  return headings
}

/**
 * Does `heading` ("## Hard rules") name this heading line? A PREFIX match, as
 * the original substring test was — `## Architecture invariants` has to keep
 * matching `## Architecture invariants — get these wrong and things break`.
 * Tightened at the boundary: the remainder must be empty or begin with a
 * non-alphanumeric, so `## Hard rules` cannot claim a `## Hard rulesets`.
 */
export function headingMatches(headingLine, wanted) {
  if (!headingLine.startsWith(wanted)) return false
  const rest = headingLine.slice(wanted.length)
  return rest === '' || !/^[A-Za-z0-9]/.test(rest)
}

/** Numbered invariants, in document order, from the stripped text only. */
export function findInvariants(stripped) {
  return stripped
    .split('\n')
    .map((l) => l.match(INVARIANT_RE))
    .filter(Boolean)
    .map((m) => Number(m[1]))
}

/**
 * Classify a required section heading:
 *   `ok`        — exactly one real heading matches.
 *   `duplicate` — more than one does (which also makes a section slice
 *                 ambiguous, so it is an error rather than a warning).
 *   `decoy`     — the text is in the file, but only inside a fence, a comment,
 *                 or prose. This is the fail-CLOSED backstop: it is reported as
 *                 an error with its own message rather than being mistaken for
 *                 a live section, and the message names why.
 *   `absent`    — not present at all.
 */
export function classifyHeading(raw, headings, wanted) {
  const hits = headings.filter((h) => headingMatches(h.text, wanted))
  if (hits.length === 1) return { status: 'ok', heading: hits[0] }
  if (hits.length > 1) return { status: 'duplicate', count: hits.length }
  return { status: raw.includes(wanted) ? 'decoy' : 'absent' }
}

/**
 * The raw text of the section introduced by `wanted`, from its heading line to
 * the next real heading at the same or a higher level (never to the next line
 * that merely LOOKS like one). Returns `null` when the heading is not a real
 * heading — the caller has already reported that via `classifyHeading`.
 *
 * The slice is taken from the RAW text on purpose: boundaries are structure, but
 * the path claims inside are claims, and a claim inside a fence still has to
 * hold.
 */
export function sectionSlice(raw, stripped, headings, wanted) {
  const hit = headings.find((h) => headingMatches(h.text, wanted))
  if (!hit) return null
  const next = headings.find((h) => h.index > hit.index && h.level <= hit.level)
  return raw.slice(hit.index, next ? next.index : raw.length)
}

/** `### N.` lines that were dropped by blanking — used only to explain a red. */
export function strippedInvariantCount(raw, stripped) {
  const count = (s) => s.split('\n').filter((l) => INVARIANT_RE.test(l)).length
  return count(raw) - count(stripped)
}

/** The five section headings a rewrite must preserve. */
export const REQUIRED_SECTIONS = [
  '## Architecture invariants',
  '## Hard rules',
  '## Where things live',
  '## Schema changes',
  '## Domain skills',
]

/** Repo roots whose backticked tokens in "Where things live" are real paths. */
const REPO_ROOT_RE = /^(app|components|lib|hooks|types|scripts|supabase|docs|e2e)\//

/** The minimum invariant count. Adding #19 is fine; dropping one is not. */
export const MIN_INVARIANTS = 18

/**
 * All seven rules, as a pure function so the guard script is just I/O and the
 * whole rulebook can be exercised in-process. `exists` is injected so a test
 * can assert both directions of the structure/claims split without touching
 * the filesystem.
 *
 * @param {{ md: string, pkg: object, exists: (p: string) => boolean }} input
 * @returns {{ errors: string[], invariants: number[], npmRefs: Set<string> }}
 */
export function analyzeClaudeMd({ md, pkg, exists }) {
  const errors = []

  // Structure is read from the stripped text; claims are read from the raw
  // text. Every rule below is one or the other, never both — see the header.
  const structure = blankFencesAndComments(md)
  const headings = findHeadings(structure)

  // 1. Contiguous invariant numbering (STRUCTURE).
  const invariants = findInvariants(structure)
  if (invariants.length < MIN_INVARIANTS) {
    errors.push(
      `only ${invariants.length} numbered invariants (### N.) found — expected at least ${MIN_INVARIANTS}`,
    )
  }
  invariants.forEach((n, i) => {
    if (n !== i + 1) errors.push(`invariant numbering breaks at "### ${n}." (expected ${i + 1})`)
  })
  // A decoy left where an invariant was deleted is the exact shape this guard
  // used to miss, so name it rather than leaving a baffling numbering error.
  const hidden = strippedInvariantCount(md, structure)
  if (hidden > 0 && errors.length > 0) {
    errors.push(
      `note: ${hidden} more "### N." line(s) exist inside a code fence or HTML comment — ` +
        `those are not headings and do not count as invariants`,
    )
  }

  // 2. Load-bearing sections, as REAL headings, exactly one each (STRUCTURE).
  for (const heading of REQUIRED_SECTIONS) {
    const { status, count } = classifyHeading(md, headings, heading)
    if (status === 'decoy') {
      errors.push(
        `section heading "${heading}" appears in the file but not as a real heading — ` +
          `it is inside a code fence or HTML comment, in prose, or at a different heading level`,
      )
    } else if (status === 'duplicate') {
      errors.push(`section heading "${heading}" appears ${count} times — it must be unique`)
    } else if (status === 'absent') {
      errors.push(`section heading missing: "${heading}"`)
    }
  }

  // 3. `(#N)` back-references resolve to an existing invariant (CLAIM). The
  // regex requires ")" straight after the digits, so prose like "(#890: …)" or
  // "(PR #730)" — PR numbers, not invariant refs — can never match.
  for (const m of md.matchAll(/\(#(\d+)\)/g)) {
    const n = Number(m[1])
    if (n < 1 || n > invariants.length) {
      errors.push(
        `hard-rule back-reference (#${n}) points at a non-existent invariant (have 1–${invariants.length})`,
      )
    }
  }

  // 4. Named npm scripts exist (CLAIM — raw text on purpose).
  for (const m of md.matchAll(/npm run ([a-z0-9:_-]+)/g)) {
    if (!pkg.scripts?.[m[1]]) {
      errors.push(`references "npm run ${m[1]}" but package.json has no such script`)
    }
  }

  // 5. Named guard scripts exist (CLAIM).
  for (const m of md.matchAll(/`(scripts\/[\w./-]+\.mjs)`/g)) {
    if (!exists(m[1])) errors.push(`references \`${m[1]}\` which does not exist`)
  }

  // 6. Named workflows exist (CLAIM).
  for (const m of md.matchAll(/`(?:\.github\/workflows\/)?([a-z0-9-]+\.yml)`/g)) {
    if (!exists(`.github/workflows/${m[1]}`)) {
      errors.push(`references workflow \`${m[1]}\` but .github/workflows/${m[1]} does not exist`)
    }
  }

  // 7. "Where things live" locations exist. The BOUNDARIES are structure — the
  // section runs from its real heading to the next real heading of the same or
  // higher level, so a fenced line starting `## ` can no longer cut it short and
  // hide every claim below. The paths inside are claims, read from raw text.
  const where = sectionSlice(md, structure, headings, '## Where things live') ?? ''
  for (const m of where.matchAll(/`([^`\n]+)`/g)) {
    const p = m[1].split(':')[0].replace(/\/$/, '')
    if (!REPO_ROOT_RE.test(p)) continue
    if (!exists(p)) errors.push(`"Where things live" points at ${p}, which does not exist`)
  }

  const npmRefs = new Set([...md.matchAll(/npm run ([a-z0-9:_-]+)/g)].map((m) => m[1]))
  return { errors, invariants, npmRefs }
}

// ---------------------------------------------------------------------------
// Rule tags. CLAUDE.md points at the full guide with short `↗tag` markers and
// ONE legend line ("Rule tags: …") that maps tags to `docs/agent-guide/` pages:
//   • named:   `↗w` = `docs/agent-guide/workflow.md#some-heading`
//   • numbered: `↗hN` = anchor `hN` in `docs/agent-guide/hard-rules.md`
//     (the pattern covers `↗h11`, `↗h12`, … → hard-rules.md#h11, …)
// The pattern form carries no `#` on purpose, so the plain path scan in
// `checkGuideRefs` sees a file and no bogus anchor.
// ---------------------------------------------------------------------------

const GUIDE_PATH = 'docs\\/agent-guide\\/[\\w-]+\\.md'
const LEGEND_LINE_RE = /^Rule tags:.*$/m
const NAMED_TAG_RE = new RegExp(`\`↗([a-z][a-z0-9]*)\` = \`(${GUIDE_PATH})#([\\w-]+)\``, 'g')
const NUMBERED_TAG_RE = new RegExp(`\`↗([a-z]+)N\` = anchor \`\\1N\` in \`(${GUIDE_PATH})\``, 'g')

/**
 * Resolve every `↗tag` in the file (the legend line itself excluded) to
 * `{ tag, path, anchor }` through the legend. A tag the legend does not cover
 * — a typo'd prefix, a missing legend entry — is an error: it would otherwise
 * point nowhere and skip its anchor check.
 *
 * @param {string} md
 * @returns {{ refs: { tag: string, path: string, anchor: string }[], errors: string[] }}
 */
export function resolveRuleTags(md) {
  const errors = []
  const legend = md.match(LEGEND_LINE_RE)?.[0] ?? ''
  const rest = legend ? md.replace(legend, '') : md

  const named = new Map()
  for (const [, tag, path, anchor] of legend.matchAll(NAMED_TAG_RE)) named.set(tag, { path, anchor })
  const numbered = new Map()
  for (const [, prefix, path] of legend.matchAll(NUMBERED_TAG_RE)) numbered.set(prefix, path)

  const refs = []
  for (const tag of new Set([...rest.matchAll(/↗([^\s`]*)/g)].map((m) => m[1]))) {
    const hit = named.get(tag)
    const m = /^([a-z]+)\d+$/.exec(tag)
    if (hit) refs.push({ tag, ...hit })
    else if (m && numbered.has(m[1])) refs.push({ tag, path: numbered.get(m[1]), anchor: tag })
    else errors.push(`rule tag ↗${tag} has no entry in the "Rule tags:" legend line`)
  }
  return { refs, errors }
}

/** GitHub-style heading slug, as the guide's anchors are written. */
function headingSlug(text) {
  return text.replace(/^#+ /, '').toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replace(/ /g, '-')
}

/**
 * Every link from CLAUDE.md into the guide must land: the file exists and, when
 * an anchor is named, a heading slug or an `<a id>` carries it. Covers both
 * literal `docs/agent-guide/x.md#anchor` links and every resolved `↗tag`.
 * `read` returns a guide file's text, or null when it does not exist.
 *
 * @param {{ md: string, read: (path: string) => string | null }} input
 * @returns {string[]} errors
 */
export function checkGuideRefs({ md, read }) {
  const errors = []
  const tags = resolveRuleTags(md)
  errors.push(...tags.errors.map((e) => `CLAUDE.md: ${e}`))

  const wanted = new Map() // "path#anchor" → [path, anchor]
  for (const [, path, anchor] of md.matchAll(/(docs\/agent-guide\/[\w-]+\.md)(?:#([\w-]+))?/g)) {
    wanted.set(`${path}#${anchor ?? ''}`, [path, anchor])
  }
  for (const { path, anchor } of tags.refs) wanted.set(`${path}#${anchor}`, [path, anchor])

  for (const [path, anchor] of wanted.values()) {
    const topic = read(path)
    if (topic === null) {
      errors.push(`CLAUDE.md: missing guide file ${path}`)
      continue
    }
    if (!anchor) continue
    const anchors = findHeadings(blankFencesAndComments(topic)).map(({ text }) => headingSlug(text))
    if (!anchors.includes(anchor) && !topic.includes(`<a id="${anchor}"></a>`)) {
      errors.push(`CLAUDE.md: missing guide anchor ${path}#${anchor}`)
    }
  }
  return errors
}
