#!/usr/bin/env node
// scripts/check-safe-refresh.mjs — `npm run lint:safe-refresh`
// Ratchet: no NEW bare `router.refresh()` (rules R1–R4 in scripts/lib/safe-refresh-matchers.mjs, matched on the TypeScript AST).
// Legacy sites live in scripts/safe-refresh-baseline.json ({ file: count }); the baseline only shrinks: growth (a higher count, a file missing from
// it) fails, and a PR that converts a site lowers its entry with --write-baseline. A STALE entry (a lower count, or no sites left) is only a WARNING
// here (staleIsWarning in SAFE_REFRESH_RULES, exit 0): the merge queue tests a PR on top of a newer main, and another PR that fixed a site there
// must not turn this one red. (lint:raw-error-text shares scripts/lib/error-ratchet.mjs and keeps failing on a stale baseline.)
// Opt out in place: `// bare-refresh-ok: <reason>` on the node's line or the line above (reason mandatory).
import { runRatchet } from './lib/error-ratchet.mjs'
import { SAFE_REFRESH_RULES } from './lib/safe-refresh-matchers.mjs'

runRatchet(SAFE_REFRESH_RULES)
