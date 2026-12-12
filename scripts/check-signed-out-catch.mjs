#!/usr/bin/env node
// scripts/check-signed-out-catch.mjs — `npm run lint:signed-out-catch`  (#2066 part 4)
// Every client catch around a server action must show the signed-out note for a signed-out rejection (failedText / maybeDoneText /
// loadFailedText only as the fallback of actionFailureText(e, …)) and must not re-read the page (safeRefresh / router.refresh /
// location.reload) unless isSignedOutRejection(e) was tested first. Rules A1, A2, A3 (a string-literal const shown through a set…() call), B1, B2 (a re-read after the try that runs on a flag the catch set) and the nested-function decision: scripts/lib/signed-out-catch-matchers.mjs.
// Same per-file ratchet as lint:raw-error-text (scripts/lib/error-ratchet.mjs); the baseline scripts/signed-out-catch-baseline.json is EMPTY — a
// new violation fails. Opt out in place: `// signed-out-ok: <reason>` on the node's line or the line above (reason mandatory).
import { runRatchet } from './lib/error-ratchet.mjs'
import { SIGNED_OUT_CATCH_RULES } from './lib/signed-out-catch-matchers.mjs'

runRatchet(SIGNED_OUT_CATCH_RULES)
