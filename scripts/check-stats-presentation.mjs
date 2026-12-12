#!/usr/bin/env node
// scripts/check-stats-presentation.mjs — `npm run lint:presentation`
//
// Three presentation contracts that `tsc` and vitest are structurally unable to
// check, each of which shipped on the statistics dashboards and was found only
// because a human read the file (design review, 2026-09-14):
//
//   1. `role="img"` wrapping an interactive descendant — the subtree is
//      announced as ONE picture, so every control inside it loses its name and
//      its role. Eight live instances. The correct shape is
//      components/stats/QualityGauges.tsx (role on a leaf <svg>, button as its
//      PARENT); components/ci-stats/LagCard.tsx documents the other legal
//      resolution, which is to drop the role.
//   2. A serialized view key (`types|type=Theft|risk=red`) rendered into
//      `sr-only` text, where it is read aloud at the end of every drill.
//   4. A nullable interpolated bare into an aria-label, where it is read out
//      as the literal word "null" beside a screen showing the fallback. The
//      review that prompted this guard named one; fixing it by hand left a
//      second in the SAME aria-label, and a third on Manage Users.
//   5. A value the RPC ROUNDS for display, used as an operand of a comparison.
//      Rounding moves the boundary by up to half a unit, so the rule disagrees
//      with the tile beside it, which SQL counted from the exact value. It
//      shipped twice — ops-digest.ts (`age_days > target`, Codex finding 9) and
//      insights.ts L6 (`age_days <= 30`). The field names are DERIVED from the
//      migration SQL and the scan set from the ci-stats imports, so neither can
//      drift from what the RPC actually rounds.
//   3. A copy of `BAND_RANGE`, which lib/ci-stats/format.ts owns — by NAME
//      (3a) and, since a renamed copy was live in CiDetailPanel.tsx while 3a
//      reported the tree clean, by VALUE (3b). The boundaries are read out of
//      the owner module at scan time so this guard cannot become the copy.
//
// The rules and every exemption live in
// `scripts/lib/stats-presentation-matchers.mjs`, whose header also lists what
// the guard CANNOT see — read that before trusting a green run.
//
// Usage:
//   node scripts/check-stats-presentation.mjs            # tracked app/ components/ lib/
//   node scripts/check-stats-presentation.mjs <file...>  # specific files
// Exit 1 on any finding, 0 otherwise.

import { execSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { analyzeSource, bandRangeFindings, nullInAriaLabelFindings, parseBandRange, roleImgFindings, roundedThresholdFindings, parseRoundedDisplayFields, definesCiStatsRpc, isCiStatsConsumer, BAND_RANGE_OWNER, KNOWN_ROUNDED_FIELDS } from './lib/stats-presentation-matchers.mjs'

/** The one file that must ALWAYS produce a `role="img"` parse — the reference
 *  shape. If the matcher stops seeing it, the derivation has gone blind and a
 *  clean run over the whole repo means nothing. This is the anti-blindness
 *  control the guard family's failure mode demands: a matcher that matches
 *  nothing prints "no violations". */
const CONTROL_FILE = 'components/stats/QualityGauges.tsx'

const FIX = `
  Fix (role="img"): put the role on a LEAF graphic that contains no controls —
  components/stats/QualityGauges.tsx is the reference (role on the <svg>, the
  <button> is its parent). Or drop the role and let each control carry its own
  aria-label, which is what components/ci-stats/LagCard.tsx documents. Deleting
  the container's aria-label deletes information: move it onto the controls.

  Fix (state key in sr-only): render it as a data- attribute instead. The e2e
  selector keeps working and it leaves the accessibility tree.

  Fix (nullable in aria-label): apply the SAME fallback the visible text uses.
  Where the eye gets an em dash, say what the dash means — a dash is not a
  thing to read aloud. components/ci-stats/CalibrationCard.tsx is the shape.

  Fix (BAND_RANGE, either arm): import it from lib/ci-stats/format.ts. A copy
  under another name is still a copy — arm 3b reports the object literal, not
  the identifier, so renaming it again will not clear the finding.

  Fix (rounded value in a comparison): compare something exact. Either a flag
  the server computed from the unrounded value — \`CiCase.past_target\` is the one
  that exists — or count from the raw timestamp sitting on the same payload
  (\`created_at\`, \`resolved_at\`, \`requested_at\`) with diffDaysPHT, which is what
  lib/ci-stats/insights.ts does. Rendering, summing, sorting and Math.max on
  the rounded value all stay fine — only the comparison is not.

  Genuine false positive: \`// presentation-ok: <reason>\` on the line or the
  line above. The reason is required.
`

/** Directories, not globs — `git ls-files 'lib/**\/*.ts'` skips every file
 *  directly in lib/ (see check-timezone-hydration.mjs for the same note). */
function trackedFiles() {
  return execSync('git ls-files app components lib', { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .filter((f) => /\.tsx?$/.test(f))
    .filter((f) => !f.includes('__tests__') && !/\.(test|spec)\.[tj]sx?$/.test(f))
}

const read = (f) => { try { return readFileSync(f, 'utf8') } catch { return null } }

const args = process.argv.slice(2)
const files = args.length ? args : trackedFiles()

/** Arm 3b's reference values, read from the module that owns them. A failure
 *  here is fatal on purpose: continuing without the pairs would silently
 *  downgrade the run to arm 3a, which is the exact half that already missed a
 *  live copy. */
let BAND_PAIRS
try {
  BAND_PAIRS = parseBandRange(readFileSync(BAND_RANGE_OWNER, 'utf8'))
} catch (err) {
  console.error(`\n✗ presentation guard — cannot read BAND_RANGE from ${BAND_RANGE_OWNER}: ${err.message}`)
  console.error('  Arm 3b has no reference values, so this run would report every file clean. Fix the owner module or repoint BAND_RANGE_OWNER.')
  process.exit(1)
}
/** Arm 5's field set, read out of the migrations that emit it. Fatal for the
 *  same reason BAND_PAIRS is: an empty set makes arm 5 report every file clean.
 *
 *  The UNION across every migration that defines a `ci_stats*` function, not "the
 *  newest wins" — the newest definition is routinely an anchor-based `prosrc`
 *  rebuild carrying no literal body (two landed on 2026-09-15 alone), and taking
 *  only that one would empty the set without anything looking wrong. */
let ROUNDED_FIELDS = []
let ROUNDED_SOURCES = 0
for (const f of execSync('git ls-files supabase/migrations', { encoding: 'utf8' }).split('\n').filter((x) => x.endsWith('.sql'))) {
  const sql = read(f)
  if (sql === null || !definesCiStatsRpc(sql)) continue
  ROUNDED_SOURCES++
  for (const n of parseRoundedDisplayFields(sql)) if (!ROUNDED_FIELDS.includes(n)) ROUNDED_FIELDS.push(n)
}
ROUNDED_FIELDS = ROUNDED_FIELDS.sort()
const missingKnown = KNOWN_ROUNDED_FIELDS.filter((n) => !ROUNDED_FIELDS.includes(n))
if (missingKnown.length) {
  console.error(`\n✗ presentation guard — arm 5's derivation lost ${missingKnown.join(', ')}`)
  console.error(`  Read ${ROUNDED_SOURCES} migration(s) defining a ci_stats RPC and derived: ${ROUNDED_FIELDS.join(', ') || '(nothing)'}`)
  console.error('  Every name in KNOWN_ROUNDED_FIELDS is emitted through round() by a migration in this repo. A missing one means the parser has gone blind, and arm 5 would then report every file clean. Fix parseRoundedDisplayFields, or update KNOWN_ROUNDED_FIELDS if the RPC genuinely stopped rounding it.')
  process.exit(1)
}

const problems = []
const notes = []

for (const f of files) {
  const src = read(f)
  if (src === null) continue
  for (const v of analyzeSource(src, f, BAND_PAIRS, ROUNDED_FIELDS)) {
    const msg = {
      'interactive-descendant': `role="img" on <${v.tag}> wraps ${v.what} — the control loses its name and its role`,
      'interactive-self': `role="img" and ${v.what} on the same <${v.tag}> — it is announced as a picture, not a control`,
      'state-key-in-sr-only': 'a serialized view key is rendered into sr-only text and read aloud on every drill',
      'band-range-copy': 'BAND_RANGE is re-declared here; lib/ci-stats/format.ts owns it',
      'band-range-values-copy': "this object literal restates BAND_RANGE's bands under another name; lib/ci-stats/format.ts owns them",
      'nullable-in-aria-label': `\`${v.what}\` is interpolated bare into an aria-label, and this file gives it a ?? / || fallback elsewhere — a null reads out as the word "null"`,
      'rounded-threshold': `\`${v.what}\` is a ROUNDED display value and this compares it (${v.op}) — the tile beside it is counted in SQL from the exact value, so the two disagree`,
      'unparseable-aria-label': 'could not find the end of this aria-label expression — reported rather than skipped, because an unreadable label must not look clean',
      'unparseable-tag': `could not find the end of the <${v.tag}> opening tag carrying role="img"`,
      'unparseable-element': `could not find the </${v.tag}> closing role="img" — reported rather than skipped, because an unreadable element must not look clean`,
    }[v.kind]
    problems.push(`  • ${f}:${v.line}: ${msg}`)
  }
}

// Anti-blindness control, only meaningful over the full tree.
if (!args.length) {
  const ctl = read(CONTROL_FILE)
  if (ctl === null) {
    problems.push(`  • the control file ${CONTROL_FILE} is gone — repoint CONTROL_FILE at another role="img" leaf, or this run is vacuous`)
  } else if (!/role="img"/.test(ctl)) {
    problems.push(`  • ${CONTROL_FILE} no longer contains role="img" — repoint CONTROL_FILE, or this run is vacuous`)
  } else if (roleImgFindings(ctl).length !== 0) {
    problems.push(`  • ${CONTROL_FILE} is the REFERENCE shape and the matcher now reports it — the rule has gone false-red; fix the matcher, do not restructure that file`)
  } else {
    notes.push(`  ${CONTROL_FILE}: role="img" seen and correctly accepted (leaf <svg>, button is its parent)`)
  }
  // Arm 3b's control. Arm 1 proves it still ACCEPTS the reference shape; this
  // proves 3b still REJECTS one, because a value matcher that matches nothing
  // is indistinguishable from a clean tree — which is how 3a came to print
  // "BAND_RANGE has one owner" over a live renamed copy.
  const renamed = `const rng = { ${BAND_PAIRS.map(([n, lo, hi]) => `${n}: [${lo}, ${hi}]`).join(', ')} }`
  if (bandRangeFindings(renamed, 'components/probe.tsx', BAND_PAIRS).some((v) => v.kind === 'band-range-values-copy')) {
    notes.push(`  arm 3b control: a renamed copy of the ${BAND_PAIRS.length} bands is still reported`)
  } else {
    problems.push('  • arm 3b no longer reports a synthetic renamed copy of BAND_RANGE — the value matcher has gone blind; a clean run means nothing until it is fixed')
  }
  // Arm 4's control. Same reason as arm 3b's: a matcher that matches nothing
  // is indistinguishable from a clean tree. The probe is the real pre-fix shape
  // from components/ci-stats/CalibrationCard.tsx.
  const bare = [
    "const x = rows.map((r) => `${r.name} ${r.agency_med}`)",
    "const label = r.name ?? 'SA'",
    '<div aria-label={rows.map((r) => `${r.name} ok`).join(", ")} />',
  ].join('\n')
  if (nullInAriaLabelFindings(bare).some((v) => v.kind === 'nullable-in-aria-label')) {
    notes.push('  arm 4 control: a guarded-elsewhere chain interpolated bare into an aria-label is still reported')
  } else {
    problems.push('  • arm 4 no longer reports a bare nullable in an aria-label — the matcher has gone blind; a clean run means nothing until it is fixed')
  }
  // Arm 5's controls, both halves. The first proves the matcher still REPORTS
  // the shape that motivated the arm — verbatim from lib/ci-stats/insights.ts
  // before 8396f95f. The second proves the SCAN SET is not empty: arm 5 is
  // scoped to ci-stats consumers, so a scoping regex that stopped matching
  // would silence the arm over every file while leaving the offender probe
  // green. Two independent ways to go blind need two controls.
  const probe = ["import type { CiStatsNow } from '@/lib/ci-stats/types'", 'const a = now.cases.filter((c) => c.age_days <= 30)'].join('\n')
  if (roundedThresholdFindings(probe, ROUNDED_FIELDS, 'lib/probe.ts').some((v) => v.kind === 'rounded-threshold')) {
    notes.push(`  arm 5 control: ${ROUNDED_FIELDS.length} rounded field(s) derived from ${ROUNDED_SOURCES} migration(s); the pre-fix age_days <= 30 shape is still reported`)
  } else {
    problems.push('  • arm 5 no longer reports the real pre-fix age_days <= 30 shape — the matcher has gone blind; a clean run means nothing until it is fixed')
  }
  const consumers = files.filter((f) => { const src = read(f); return src !== null && isCiStatsConsumer(src, f) })
  if (consumers.length === 0) {
    problems.push('  • arm 5 found NO ci-stats consumers in the tree — the scan-set derivation has gone blind and the arm judged nothing at all')
  } else {
    notes.push(`  arm 5 scan set: ${consumers.length} ci-stats consumer file(s)`)
  }
  notes.push(`  scanned ${files.length} tracked file(s) in app/ components/ lib/`)
}

for (const n of notes) console.log(n)
if (problems.length) {
  console.error(`\n✗ presentation guard — ${problems.length} violation(s):\n`)
  console.error(problems.join('\n'))
  console.error(FIX)
  process.exit(1)
}
console.log('✓ presentation guard — no role="img" swallows a control, no state key is read aloud, no nullable is read out as "null", BAND_RANGE has one owner, no rounded display value decides a threshold')
