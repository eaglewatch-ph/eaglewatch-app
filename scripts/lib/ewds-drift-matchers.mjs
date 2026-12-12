// Rule set for lint:ewds (#2788): a "no growth" ratchet on design drift the EWDS pieces replace. Matches on the TypeScript AST
// (every string literal, no-substitution template and template expression: a class list in a `cn()` call, a ternary arm or a
// template is one of those), never on lines of text. Runs on scripts/lib/error-ratchet.mjs (runRatchet).
//
//   E1  `text-[Npx]` N < 12, `text-[Nrem]` N < 0.75        → `text-xs` (12 px is the floor)
//   E2  raw grey palette (gray|slate|zinc|neutral|stone)-N (also border-l-gray-N, ring-offset-gray-N)  → `border` / `bg-muted` / `text-muted-foreground` / `text-foreground`
//   E3  `bg-blue-600`                                       → Button `default` (navy); blue is for links (`text-link`)
//   E4  `rounded-full` + `bg-<hue>-(50|100)` + `text-<same hue>-(700|800)` in one string (1 per string) → `StatusChip`
//
// E1-E3 count every offending token (variants such as `md:` / `hover:` / `[&>td]:` are part of the token). Opt out in place:
// `// ewds-ok: <reason>` on a line the string spans or alone on the line above (a marker without a reason excuses nothing).
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { collectComments, optedOut, parseSource } from './error-ratchet.mjs'

const fixtures = (name) => fileURLToPath(new URL(`../fixtures/${name}/`, import.meta.url))

// A utility starts at the string's start or after whitespace, `:` (variant), or `!` (important); never inside another word.
const START = '(?<![\\w\\-\\[\\]/.%])'
const PREFIX = '(?:bg|text|border|ring|divide|outline|from|via|to|fill|stroke|placeholder|shadow|decoration|caret|accent)'
// Compound utilities: `border-l-gray-300` (one side or axis), `ring-offset-slate-200`.
const SIDE = '(?:-(?:[xytblrse]|offset))?'
const GREY = '(?:gray|slate|zinc|neutral|stone)'
const E1_RE = new RegExp(`${START}text-\\[(\\d*\\.?\\d+)(px|rem)\\]`, 'g')
const E2_RE = new RegExp(`${START}${PREFIX}${SIDE}-${GREY}-\\d+(?:/\\d+)?(?![\\w\\-/])`, 'g')
const E3_RE = new RegExp(`${START}bg-blue-600(?:/\\d+)?(?![\\w\\-/])`, 'g')
const ROUNDED_FULL_RE = new RegExp(`${START}rounded-full(?![\\w\\-])`)
const BG_TINT_RE = new RegExp(`${START}bg-([a-z]+)-(?:50|100)(?:/\\d+)?(?![\\w\\-/])`, 'g')

/** The rules a class string breaks: [{ rule, n }] with n = how many tokens (E4: 1 per string). */
export function driftIn(text) {
  const out = []
  let n = 0
  for (const m of text.matchAll(E1_RE)) {
    const v = Number(m[1])
    if (m[2] === 'px' ? v < 12 : v < 0.75) n += 1
  }
  if (n) out.push({ rule: 'E1', n })
  n = [...text.matchAll(E2_RE)].length
  if (n) out.push({ rule: 'E2', n })
  n = [...text.matchAll(E3_RE)].length
  if (n) out.push({ rule: 'E3', n })
  if (ROUNDED_FULL_RE.test(text)) {
    for (const m of text.matchAll(BG_TINT_RE)) {
      if (new RegExp(`${START}text-${m[1]}-(?:700|800)(?![\\w\\-/])`).test(text)) { out.push({ rule: 'E4', n: 1 }); break }
    }
  }
  return out
}

const textOf = (node) => (ts.isTemplateExpression(node) ? [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(' ') : node.text)
const isTextNode = (n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n)

export function scanParsed(sf, src) {
  const hits = []
  let comments = null
  const visit = (node) => {
    if (isTextNode(node)) {
      const found = driftIn(textOf(node))
      if (found.length) {
        const first = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line
        const last = sf.getLineAndCharacterOfPosition(node.getEnd()).line
        comments ??= collectComments(sf)
        if (!optedOut(comments, first, last, 'ewds-ok')) {
          const code = node.getText(sf).split('\n')[0].trim().slice(0, 140)
          for (const { rule, n } of found) for (let i = 0; i < n; i += 1) hits.push({ line: first + 1, rule, code })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

export const scan = (src, file = 'file.tsx') => scanParsed(parseSource(src, file), src)

export const EWDS_RULES = {
  name: 'ewds drift guard', script: 'scripts/check-ewds-drift.mjs', marker: 'ewds-ok',
  baselinePath: 'scripts/ewds-drift-baseline.json', fixtureDir: fixtures('ewds-drift'),
  // No directive: every .ts/.tsx under app/ components/ hooks/ lib/ (tests excluded by listSources). `hints` is a cheap pre-filter so only files
  // that could hold drift are parsed; `scanned` counts every listed source file (`countListed`), not the hinted ones, so migrating files off
  // the drift never lowers it. The floor is ~60% of the listed files when the baseline was generated.
  inScope: () => true, hints: ['text-[', '-gray-', '-slate-', '-zinc-', '-neutral-', '-stone-', 'bg-blue-600', 'rounded-full'], needle: '',
  countListed: true, scopeLabel: 'source',
  minFiles: 3100 /* ~60% of the 5,19x listed .ts/.tsx files when the baseline was generated; a scan that sees fewer is blind */,
  scan, scanParsed,
  selfTest: { positive: { E1: 4, E2: 12, E3: 2, E4: 3 }, optout: 5 },
  fixHint: `This PR adds EWDS drift (the design system's shared pieces exist; new code must use them). Per rule:
  E1 text below 12 px            → use text-xs (12 px is the floor)
  E2 raw gray/slate/zinc/neutral/stone → use border / bg-muted / text-muted-foreground / text-foreground (tokens in app/globals.css)
  E3 bg-blue-600 main action     → Button variant "default" (navy); blue is for links (text-link)
  E4 hand-made status pill       → <StatusChip tone="…"> from components/ui/status-chip.tsx
A genuine exception (a print sheet, a third-party colour):   // ewds-ok: <why>
If you REMOVED drift, lower the baseline in this PR (counts may only go down):   node scripts/check-ewds-drift.mjs --write-baseline
If you MOVED a file that still has drift, rename its entry in scripts/ewds-drift-baseline.json to the new path (same count) by hand.`,
}
