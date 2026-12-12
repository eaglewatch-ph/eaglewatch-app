#!/usr/bin/env node
// scripts/gen-pht-datetime-fixtures.mjs — writes lib/datetime/__tests__/pht-datetime.fixtures.json.
// Expected strings are the LEGACY one-call toLocaleString output in THIS Node (the server's
// output before formatPhtDateTime). Re-run only when a preset is added (see the
// eaglewatch-datetime skill, "how to add a preset"); the Node oracle reds if this Node's
// ICU ever prints something different from the frozen file.
import { writeFileSync } from 'node:fs'
import { buildFixture } from './lib/pht-datetime-cases.mjs'

const OUT = 'lib/datetime/__tests__/pht-datetime.fixtures.json'
const fixture = buildFixture()
writeFileSync(OUT, JSON.stringify(fixture, null, 1) + '\n')
console.log(`wrote ${OUT}: ${fixture.cases.length} cases, ${fixture.presets.length} presets (node ${fixture.node}, icu ${fixture.icu})`)
