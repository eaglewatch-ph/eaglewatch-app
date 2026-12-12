#!/usr/bin/env node
// PR B §6.1 mapping fixture: for every case of every retired preset in the CURRENT (PR A)
// frozen fixture, record { old, new } where new = the legacy one-call output of the
// replacing preset's shape in Node. The test asserts new === expectedFromLegacy(old).
// Reads the PR A fixture (pht-datetime.fixtures.json) — run it BEFORE that file is
// regenerated for the 9-preset set; the output is a frozen historical record.
import { readFileSync, writeFileSync } from 'node:fs'
import { RENAME_B, legacyFormat } from './lib/pht-datetime-cases.mjs'

const NEW_SHAPES = {
  medium: { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
  mediumSeconds: { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' },
  mediumZone: { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' },
  monthDay: { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
  weekdayMedium: { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
}
const IN = 'lib/datetime/__tests__/pht-datetime.fixtures.json'
const OUT = 'lib/datetime/__tests__/pht-datetime.migration-b.fixtures.json'
const fx = JSON.parse(readFileSync(IN, 'utf8'))
const rows = fx.cases.filter((c) => c.preset in RENAME_B).map((c) => ({
  id: c.id, retired: c.preset, to: RENAME_B[c.preset], opts: c.opts, input: c.input, old: c.expected,
  new: legacyFormat(c.input, NEW_SHAPES[RENAME_B[c.preset]], c.opts ?? undefined),
}))
if (!rows.length) { console.error(`✗ ${IN} has no retired-preset cases — it was already regenerated for the 9-preset set; ${OUT} is a frozen record, do not overwrite it`); process.exit(1) }
writeFileSync(OUT, JSON.stringify({ generatedBy: 'scripts/gen-pht-datetime-migration-b.mjs', node: process.version, icu: process.versions.icu, rows }, null, 1) + '\n')
console.log(`wrote ${OUT}: ${rows.length} rows`)
