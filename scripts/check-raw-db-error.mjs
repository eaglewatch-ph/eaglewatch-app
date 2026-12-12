#!/usr/bin/env node
// scripts/check-raw-db-error.mjs — `npm run lint:raw-db-error`
// Ratchet: no NEW `'use server'` (or `import 'server-only'`) site that returns a database error's own message as `error:` (rule S1 in
// scripts/lib/raw-error-matchers.mjs, matched on the TypeScript AST). Deliberate business-rule raises (P0001 / EWT.. / SG..)
// go through userFacingDbError, which passes them through; everything else is redacted. Legacy sites live in
// scripts/raw-db-error-baseline.json ({ file: count }); it only shrinks.
// Opt out in place: `// raw-db-error-ok: <reason>` on the node's line or the line above (reason mandatory).
import { runRatchet } from './lib/error-ratchet.mjs'
import { SERVER_RULES } from './lib/raw-error-matchers.mjs'

runRatchet(SERVER_RULES)
