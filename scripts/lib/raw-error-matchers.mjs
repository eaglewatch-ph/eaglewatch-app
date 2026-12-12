// Rule sets for lint:raw-error-text (client, below) and lint:raw-db-error (server, appended by its own task).
// Everything here matches on the TypeScript AST via scripts/lib/error-ratchet.mjs — no line regexes.
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { collectHits, conjuncts, hasBareImport, hasDirective, instanceofError, parseSource, unwrap } from './error-ratchet.mjs'

const K = ts.SyntaxKind
const fixtures = (name) => fileURLToPath(new URL(`../fixtures/${name}/`, import.meta.url))

/** `<id>.message` / `<id>?.message` (parentheses, `as T`, `!` ignored) → the identifier's text, else null. */
export function messageOf(e) {
  const x = unwrap(e)
  if (!ts.isPropertyAccessExpression(x) || x.name.text !== 'message') return null
  const owner = unwrap(x.expression)
  return ts.isIdentifier(owner) ? owner.text : null
}

// ── client: an exception's own text reaching the UI ──────────────────────────────────────────────────────────────
// R1   `<id> instanceof Error && <id>.message ? <id>.message : …`  (extra `&&` conjuncts allowed)
// R1B  `<id> instanceof Error ? <id>.message : …`                  (the &&-less spelling — the same leak; owner ruling R3)
// R2   toast(…) / toast.<any>(…) / setError(…) / setMessage(…) with an argument that is a CAUGHT exception's `.message`:
//      bare, `?.message`, under `?? '…'` / `|| '…'` / `+`, in a `${…}` span, or as an object-literal property value
//      (toast options such as `{ description: e.message }`). "Caught" = the variable of an enclosing `catch` clause or
//      `.catch((x) => …)` callback, OR (R16) an identifier an enclosing `x instanceof Error` test has narrowed —
//      `if (x instanceof Error) setError(x.message)`, also the `? :` and `&&` spellings. `result.message` / `x.message`
//      of an un-narrowed parameter is not a caught exception.
function clientRule(node, catchNames) {
  if (ts.isConditionalExpression(node)) {
    const id = messageOf(node.whenTrue)
    if (id === null) return null
    const cs = conjuncts(node.condition)
    if (!cs.some((c) => instanceofError(c) === id)) return null
    return cs.length === 1 ? 'R1B' : 'R1'
  }
  if (ts.isCallExpression(node) && isSink(node.expression) && node.arguments.some((a) => leaksCaught(a, catchNames))) return 'R2'
  return null
}
function isSink(callee) {
  const c = unwrap(callee)
  if (ts.isIdentifier(c)) return c.text === 'toast' || c.text === 'setError' || c.text === 'setMessage'
  return ts.isPropertyAccessExpression(c) && ts.isIdentifier(unwrap(c.expression)) && unwrap(c.expression).text === 'toast'
}
function leaksCaught(arg, catchNames) {
  const a = unwrap(arg)
  const id = messageOf(a)
  if (id !== null) return catchNames.includes(id)
  if (ts.isBinaryExpression(a) && [K.QuestionQuestionToken, K.BarBarToken, K.PlusToken].includes(a.operatorToken.kind)) return leaksCaught(a.left, catchNames) || leaksCaught(a.right, catchNames)
  if (ts.isTemplateExpression(a)) return a.templateSpans.some((s) => leaksCaught(s.expression, catchNames))
  if (ts.isObjectLiteralExpression(a)) return a.properties.some((p) => ts.isPropertyAssignment(p) && leaksCaught(p.initializer, catchNames))
  return false
}

export const scanClientParsed = (sf, src) => (hasDirective(sf, 'use client') ? collectHits(sf, src, 'raw-error-ok', clientRule, { narrowInstanceofError: true }) : [])
/** Hits in a client module's source: [{ line, rule, code }]. `file` picks the parser flavour (default TSX). */
export const scanClient = (src, file = 'file.tsx') => scanClientParsed(parseSource(src, file), src)

export const CLIENT_RULES = {
  name: 'raw-error-text guard', script: 'scripts/check-raw-error-text.mjs', directive: 'use client', marker: 'raw-error-ok',
  baselinePath: 'scripts/raw-error-text-baseline.json', fixtureDir: fixtures('raw-error-text'),
  minFiles: 700 /* ~60% of the 1,174 'use client' files the scan saw when the baseline was generated; a scan that sees fewer is blind */,
  scan: scanClient, scanParsed: scanClientParsed,
  selfTest: { positive: { R1: 3, R1B: 2, R2: 8 }, optout: 4 },
  fixHint: `A caught exception's own text ("Failed to fetch", a deploy-invalidated action id, a Postgres message) must never reach the screen.
Rule S: on a rejection show a FIXED "<Verb> failed — check your connection and try again." (+ at most "It may already be <done>."),
addBreadcrumbLazy('action.rejected', '<area>:<action>'), exactly one router.refresh(), and return early on isNextRedirect(e).
Copy: components/movements/DeleteMovementButton.tsx, components/admin/profile/EpisodeEditDialog.tsx.
If the text is composed by our own code and safe to show, say so in place:   // raw-error-ok: <why>
If you FIXED a site, lower the baseline in this PR:   node scripts/check-raw-error-text.mjs --write-baseline`,
}

// ── server: a database error's own message returned to the client ────────────────────────────────────────────────
// S1  an `error:` property (identifier or quoted key) whose value carries a database error's `.message`, in a module whose
//     directive prologue says 'use server' or that imports 'server-only' (a helper whose result a 'use server' wrapper
//     hands back verbatim, e.g. lib/movements/submit.ts). "Carries" (R9 + R15):
//       • `<binding>.message` / `<binding>?.message`, alone or under `?? '…'` / `|| '…'`;
//       • `<a>.<binding>.message` / `?.` chains (`insertRes.error.message`) — the owner's LAST name must itself be a binding;
//       • a template literal with such a read in any `${…}` span (`Could not save: ${e.message}`);
//       • a conditional with such a read in EITHER arm (`e instanceof Error ? e.message : '…'`, `isX(error) ? MSG : error.message`),
//         at any depth of the other shapes (also inside a `${…}` span). The condition is not read.
//     `<binding>` is the caught/returned error variable: error, err, e, or any name ending Err / Error (insertErr, upsertError…).
//     Measured on main 8e5429064: accepting EVERY identifier adds exactly two false positives, `gated.message`
//     (a gate's own sentence, sa-payroll/actions.ts + queue-actions.ts) — hence the binding filter.
//     NOT matched, on purpose: `<call>(…).message` (rateLimitError — deliberate) and a function-level 'use server'
//     (the rule is scoped to modules with the directive); both are pinned in raw-db-error-matchers.test.ts.
const DB_ERROR_BINDING = /^(?:e|err|error|\w*Err|\w*Error)$/
/** `<binding>.message`, or `<a>.<binding>.message` (R15) → true. */
function dbMessageRead(e) {
  const x = unwrap(e)
  if (!ts.isPropertyAccessExpression(x) || x.name.text !== 'message') return false
  const owner = unwrap(x.expression)
  if (ts.isIdentifier(owner)) return DB_ERROR_BINDING.test(owner.text)
  return ts.isPropertyAccessExpression(owner) && DB_ERROR_BINDING.test(owner.name.text)
}
function rawDbMessage(e) {
  const x = unwrap(e)
  if (dbMessageRead(x)) return true
  if (ts.isTemplateExpression(x)) return x.templateSpans.some((s) => rawDbMessage(s.expression))
  if (ts.isConditionalExpression(x)) return rawDbMessage(x.whenTrue) || rawDbMessage(x.whenFalse)   // `c ? e.message : '…'` leaks on either arm
  return ts.isBinaryExpression(x) && (x.operatorToken.kind === K.QuestionQuestionToken || x.operatorToken.kind === K.BarBarToken) && (rawDbMessage(x.left) || rawDbMessage(x.right))
}
const isErrorKey = (name) => (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'error'
const serverRule = (node) => (ts.isPropertyAssignment(node) && isErrorKey(node.name) && rawDbMessage(node.initializer) ? 'S1' : null)

/** A module whose results can reach a browser through a 'use server' wrapper: the directive prologue says 'use server', OR it
 *  imports 'server-only' (a helper such as lib/movements/submit.ts, whose result the wrappers return verbatim). */
export const isServerModule = (sf) => hasDirective(sf, 'use server') || hasBareImport(sf, 'server-only')

export const scanServerParsed = (sf, src) => (isServerModule(sf) ? collectHits(sf, src, 'raw-db-error-ok', serverRule) : [])
export const scanServer = (src, file = 'file.tsx') => scanServerParsed(parseSource(src, file), src)

export const SERVER_RULES = {
  name: 'raw-db-error guard', script: 'scripts/check-raw-db-error.mjs', directive: 'use server', hints: ['use server', 'server-only'], inScope: isServerModule, scopeLabel: "'use server' / server-only", marker: 'raw-db-error-ok',
  baselinePath: 'scripts/raw-db-error-baseline.json', fixtureDir: fixtures('raw-db-error'),
  // Floors: ~60% of what the scan saw when these were set (2026-11-13: 315 'use server' + 293 server-only = 608 files, no overlap).
  // Each population has its own floor, so losing most of one cannot hide behind the other; `minFiles` is the combined floor.
  minFiles: 365,
  populations: [
    { label: "'use server'", test: (sf) => hasDirective(sf, 'use server'), minFiles: 189 },
    { label: "server-only", test: (sf) => hasBareImport(sf, 'server-only'), minFiles: 176 },
  ],
  scan: scanServer, scanParsed: scanServerParsed,
  selfTest: { positive: { S1: 10 }, optout: 4 },
  fixHint: `A server action must not return a database error's own message — it leaks table/constraint names and reads as noise.
Use userFacingDbError(error, '<fixed, action-specific sentence>') from lib/supabase/user-facing-error.ts: it passes a deliberate
business-rule raise (P0001 / EWT.. / SG..) through and redacts everything else, leaving a db.error.redacted breadcrumb.
Lost response after a write? Classify with isDefiniteRefusal (lib/supabase/idempotency.ts) first — copy lib/supabase/action-failure.ts
or removeAddedGuard in lib/dmc-add-guard.ts (a definite refusal → userFacingDbError; otherwise "may already be done" + uncertain: true).
A message that is genuinely meant for the user:   // raw-db-error-ok: <why>
If you FIXED a site, lower the baseline in this PR:   node scripts/check-raw-db-error.mjs --write-baseline`,
}
