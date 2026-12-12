#!/usr/bin/env node
// verify-seed: local, read-only check of the McDo type mapping seed (plan Task 3).
//   node scripts/mcdo-form/verify-seed.mjs [path-to-definition-snapshot]
// Default snapshot: ~/.playwright-mcp/uir-form-def.json (the real McDo form definition; it lives OUTSIDE the repo and
// must never be copied into it). Checks:
//   1. every seed mcdo_type is byte-exact one of the live TYPE choices of a McDo colour question;
//   2. every (our_colour, our_type) in INCIDENT_TYPES_BY_CATEGORY (types/reports.ts) has exactly one seed row, and no seed
//      row names a type we do not have;
//   3. a seed string that differs from a live choice only by whitespace/case is reported as a mismatch, never fixed.
// Last line: `verify-seed: 0 mismatches` or `verify-seed: N mismatches` (exit 1).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SEED_SQL = path.join(root, 'supabase/migrations/20261119100100_mcdo_type_mappings_seed.sql')
const REPORTS_TS = path.join(root, 'types/reports.ts')
const snapshotPath = process.argv[2] ?? path.join(os.homedir(), '.playwright-mcp', 'uir-form-def.json')

// Same comparison lib/mcdo-form/definition.ts uses for titles.
const norm = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase()

const TYPE_TITLES = {
  blue: 'TYPE OF CODE BLUE SECURITY INCIDENTS (HIGHLY CRITICAL)',
  red: 'TYPE OF CODE RED SECURITY/SAFETY  INCIDENTS (HIGH RISK)',
  orange: 'TYPE OF CODE ORANGE SECURITY/ SAFETY INCIDENTS (MEDIUM RISK)',
  green: 'TYPE OF CODE GREEN UIR (LOW RISK)',
}
const COLOURS = Object.keys(TYPE_TITLES)

const problems = []
const bad = (msg) => problems.push(msg)
const show = (s) => JSON.stringify(s)

// ---- live definition ------------------------------------------------------------------------------------------------
let snapshot
try {
  snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'))
  if (typeof snapshot === 'string') snapshot = JSON.parse(snapshot) // the capture is a JSON string holding the JSON reply
} catch (err) {
  console.log(`cannot read the definition snapshot ${snapshotPath}: ${err.message}`)
  console.log('verify-seed: 1 mismatches')
  process.exit(1)
}
const questions = snapshot.qs ?? snapshot.questions ?? []
const live = {}
for (const colour of COLOURS) {
  const hit = questions.find((x) => norm(x.title ?? '') === norm(TYPE_TITLES[colour]))
  if (!hit) bad(`snapshot has no TYPE question for ${colour}`)
  live[colour] = hit?.choices ?? []
}

// ---- seed rows (parsed from the migration) --------------------------------------------------------------------------
const sql = fs.readFileSync(SEED_SQL, 'utf8')
const unq = (s) => s.replace(/''/g, "'")
// A literal '...' or an E'...\u00a0' string (only the \uXXXX escape is used in the seed; anything else fails loudly).
function sqlString(token) {
  const escaped = token.startsWith('E')
  const body = unq(token.slice(escaped ? 2 : 1, -1))
  if (!escaped) return body
  return body.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
}
const rowRe = /^\s*\('(blue|red|orange|green)', '((?:[^']|'')*)', (null|E?'(?:[^']|'')*'), (true|false)\)[,;]?\s*$/gm
const seed = []
for (const m of sql.matchAll(rowRe)) {
  seed.push({
    colour: m[1],
    type: unq(m[2]),
    mcdo: m[3] === 'null' ? null : sqlString(m[3]),
    ongoing: m[4] === 'true',
  })
}
const valuesLines = sql.split('\n').filter((l) => /^\s*\('/.test(l)).length
if (valuesLines !== seed.length) bad(`seed has ${valuesLines} value lines but only ${seed.length} parsed`)

// ---- check 2: our types ---------------------------------------------------------------------------------------------
const reports = fs.readFileSync(REPORTS_TS, 'utf8')
const start = reports.indexOf('export const INCIDENT_TYPES_BY_CATEGORY')
const block = reports.slice(start, reports.indexOf('\n}\n', start))
const ours = new Set()
for (const colour of COLOURS) {
  const m = block.match(new RegExp(`\\b${colour}:\\s*\\[([\\s\\S]*?)\\n  \\]`))
  if (!m) { bad(`INCIDENT_TYPES_BY_CATEGORY has no ${colour} list`); continue }
  for (const t of m[1].matchAll(/label:\s*'((?:[^'\\]|\\.)*)'/g)) ours.add(`${colour}\u0000${t[1].replace(/\\'/g, "'")}`)
}
if (ours.size === 0) bad('found no types in INCIDENT_TYPES_BY_CATEGORY')
const seen = new Map()
for (const r of seed) {
  const k = `${r.colour}\u0000${r.type}`
  seen.set(k, (seen.get(k) ?? 0) + 1)
}
const pretty = (k) => k.replace('\u0000', ' / ')
for (const k of ours) {
  const n = seen.get(k) ?? 0
  if (n === 0) bad(`no seed row for our type ${pretty(k)}`)
  else if (n > 1) bad(`${n} seed rows for our type ${pretty(k)}`)
}
for (const k of seen.keys()) if (!ours.has(k)) bad(`seed row names a type we do not have: ${pretty(k)}`)

// ---- checks 1 + 3: every mcdo_type is a live choice, byte-exact -----------------------------------------------------
for (const r of seed) {
  if (r.mcdo === null) continue
  const all = COLOURS.flatMap((c) => live[c].map((choice) => ({ c, choice })))
  if (all.some((x) => x.choice === r.mcdo)) continue
  const near = all.find((x) => norm(x.choice) === norm(r.mcdo))
  if (near) {
    bad(`${r.colour} / ${r.type}: seed ${show(r.mcdo)} differs from the live ${near.c} choice ${show(near.choice)} only by whitespace/case`)
  } else {
    bad(`${r.colour} / ${r.type}: seed ${show(r.mcdo)} is not a live choice`)
  }
}

for (const p of problems) console.log(p)
const held = seed.filter((r) => r.mcdo === null).length
console.log(`rows ${seed.length} (mapped ${seed.length - held}, held ${held}, ongoing ${seed.filter((r) => r.ongoing).length}); our types ${ours.size}`)
console.log(`verify-seed: ${problems.length} mismatches`)
process.exit(problems.length === 0 ? 0 : 1)
