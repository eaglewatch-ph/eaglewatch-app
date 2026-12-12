#!/usr/bin/env node
// Keep the always-loaded agent instructions below the agreed byte budget.
import { readFileSync } from 'node:fs'

const budget = 18000
const bytes = readFileSync(new URL('../CLAUDE.md', import.meta.url)).byteLength

if (bytes > budget) {
  console.error(
    `✗ CLAUDE.md is ${bytes} bytes; budget is ${budget} bytes (${bytes - budget} over). ` +
      'Move full explanations verbatim to docs/agent-guide/ and keep one-line rules with a ↗tag (add the tag to the "Rule tags:" legend line if it is new).',
  )
  process.exit(1)
}

console.log(`✓ CLAUDE.md size: ${bytes}/${budget} bytes`)
