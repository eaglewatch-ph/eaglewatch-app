#!/usr/bin/env node
// scripts/check-raw-error-text.mjs — `npm run lint:raw-error-text`
// Ratchet: no NEW client-side site where a caught exception's own text reaches the UI (rules R1 / R1B / R2 in
// scripts/lib/raw-error-matchers.mjs, matched on the TypeScript AST). Legacy sites live in
// scripts/raw-error-text-baseline.json ({ file: count }); the baseline only shrinks (a drop must be written down too).
// Opt out in place: `// raw-error-ok: <reason>` on the node's line or the line above (reason mandatory).
import { runRatchet } from './lib/error-ratchet.mjs'
import { CLIENT_RULES } from './lib/raw-error-matchers.mjs'

runRatchet(CLIENT_RULES)
