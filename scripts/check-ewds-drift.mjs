#!/usr/bin/env node
// scripts/check-ewds-drift.mjs — `npm run lint:ewds`
// "No growth" ratchet on design drift (rules E1-E4 in scripts/lib/ewds-drift-matchers.mjs, matched on the TypeScript AST):
// text below 12 px, raw grey palette classes, bg-blue-600 main actions, hand-made status pills. Existing drift lives in
// scripts/ewds-drift-baseline.json ({ file: count }); a file's count may only go down, a new file starts at zero, and a lower
// count must be written down too (--write-baseline). Opt out in place: `// ewds-ok: <reason>` (reason mandatory).
import { runRatchet } from './lib/error-ratchet.mjs'
import { EWDS_RULES } from './lib/ewds-drift-matchers.mjs'

runRatchet(EWDS_RULES)
