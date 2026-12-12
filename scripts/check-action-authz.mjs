#!/usr/bin/env node
// Static guard: every exported `'use server'` action must reach a real
// AUTHORIZATION check — not merely an authentication one.
//
// THE BUG. A `'use server'` export is compiled into its own POST endpoint with a
// stable id. It is directly callable by anyone with a session, from anywhere.
// The page that renders the form is irrelevant: `requireAdminSection('clients')`
// in a `layout.tsx` gates the *render*, and gates nothing about the action. So
// "you can only reach this button from an admin page" is not a control.
//
// PR #664 established the rule for one section; PR #835 audited the rate-limit
// allowlist and found the same shape SEVEN more times, in four flavours:
//
//   1. nothing at all — `delete3rdDayLog` / `setGuardPosition` / `setGuardRemarks`
//      (supervisors-portal/roster) had no check of any kind, not even getUser().
//   2. authentication mistaken for authorization — `grantCoverage` /
//      `revokeCoverage` behind only `auth.getUser()`, so any account could grant
//      ITSELF DAR coverage over any detachment. Its own sibling
//      `grantCoverageBulk`, in the same file, already required admin.
//   3. a gate that is not a gate — `if (!access)` on `getAdminAccess()`.
//      getAdminAccess() returns a non-null snapshot for ANY authenticated
//      session; the null case is "not signed in". The notification preview
//      action read real recipient names on the SERVICE-ROLE client behind that
//      check, so RLS did not backstop it either.
//   4. a reader with no gate beside gated writers — `getSlotHistory` returned
//      guard names AND phone numbers from a table with a blanket GRANT and no
//      RLS, while all three of its write siblings were gated.
//
// WHY PER-EXPORT, NOT PER-FILE. Four of those seven are files where SOME exports
// were correctly gated and the neighbour was not — that is the whole shape of
// the bug. A file-level scan (like the rate-limit ratchet in
// __tests__/rate-limit-enforcement.test.ts) sees `requireSectionEdit` in
// dar-coverage-actions.ts and calls the file clean, which is exactly what let
// grantCoverage sit next to grantCoverageBulk for months.
//
// WHAT COUNTS AS A GATE. `REAL_GATES` below — the helpers that actually consult
// a role, a classification or an assignment scope. What does NOT count:
//
//   • `auth.getUser()` / `getAuthUser()` / `requireUser()` — authentication.
//     Answers "is somebody signed in", never "may THIS person do THIS".
//   • `getAdminAccess()` **on its own**. It is a snapshot, not a decision. It
//     becomes a gate only when a privilege field is read off it — a
//     canViewSection / canEditSection / canEditSettings / isManagerOf call, or
//     an isSuperAdmin / isDepartmentManager / isAdmin / classifications / roles
//     property read. `if (!access) return` is trap #3 above and is treated as
//     no gate at all.
//   • `isAdminRole(...)` where the result is not branched on.
//
// HOW THE BODY IS RESOLVED. Bodies are brace-matched (not sliced to the next
// export), then the guard follows calls to other functions DECLARED IN THE SAME
// FILE, transitively. That is deliberate and load-bearing: post-inspections
// wraps its checks in a local `gate()` helper, and several action files delegate
// to a sibling export that carries the real check. Resolution stops at the file
// boundary — grep-grade by design, like its sibling guards. An action that
// delegates its gate to an imported helper opts out with a marker naming it.
//
// THE ESCAPE HATCH, AND WHY IT IS NOT A LIST. A genuine exemption is marked in
// place, and the reason is mandatory:
//
//   // authz-ok: <why>    (on the export line, or in the comment block directly
//                          above it)
//
// There is deliberately NO central allowlist file. Its sibling ratchet
// (__tests__/rate-limit-enforcement.test.ts) has one, and PR #835 found it had
// grown to 151 entries every one of which said "grandfathered, whittle down in
// a follow-up PR" — the exemption list had quietly become the default. A list
// nobody reads, next to code nobody re-reads, decays in exactly that way. A
// marker cannot: it travels with the function, and whoever edits the action
// next has to look at the claim they are inheriting. `--list` reprints every
// marker in one place, so the audit view is not lost.
//
// Usage: node scripts/check-action-authz.mjs [--list] [--json]
//   (bare)  fail on any unreviewed export — this is what CI runs, as `npm run
//           lint:authz` in checks.yml (NOT static-guards.yml: it parses with the
//           TypeScript compiler API, so it needs `npm ci`). There is no
//           lenient mode: the classification-only rule was gated behind
//           `--strict` while its 87-export backlog was cleared, and the flag was
//           removed with the backlog rather than left switched off.
//   --list  the audit view: every exemption with its stated reason, then any
//           unreviewed exports
//   --json  the same, machine-readable

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'


const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCAN_DIRS = ['app', 'lib', 'components']

// ---------------------------------------------------------------------------
// The vocabulary
// ---------------------------------------------------------------------------

/**
 * Helpers that actually make an authorization DECISION — they consult a role,
 * an admin classification, or a supervisor/SA assignment scope, and either
 * throw, redirect, or return a deny result.
 *
 * Keep this list closed. Adding a name here is a claim that the helper cannot
 * return "allowed" for an arbitrary signed-in account.
 */
/**
 * `requireSectionEdit` is the ONE gate that does not prove a role.
 *
 * It applies the *classification* axis, which only ever narrows admins —
 * lib/admin-rbac/require.ts:33 is literally `if (!access.isAdmin) return { ok:
 * true, access }`. Every supervisor, SA and plain guard passes through by
 * design, because the action's own role check is what is supposed to authorize
 * them. So on any path a non-admin can reach, `requireSectionEdit` alone is not
 * a gate at all — it just looks like one.
 *
 * This is not theoretical. PR #664 retrofitted eleven guard-movement wrappers
 * with exactly this call and nothing else; `emailDdo` / `emailDdosBulk` send
 * real DDO email to client addresses behind it alone. It is accepted here only
 * when the action ALSO establishes that the caller is an admin — either via a
 * role gate below, or by reading `.isAdmin` off the returned access snapshot
 * (`gate.ok && gate.access.isAdmin`, the shape the accessibility actions use).
 */
const CLASSIFICATION_ONLY_GATE = 'requireSectionEdit'

/**
 * Gates that narrow ADMINS by classification but pass every non-admin straight
 * through, so none of them proves a role on its own. requireSectionView and its
 * throwing form are the READ-axis members of the family and inherit exactly the
 * same passthrough (lib/admin-rbac/require.ts) — they must be listed here or an
 * action gated by a view helper ALONE would read as fully gated while every
 * supervisor, SA and guard walked through it. passesSectionView is the boolean
 * read-axis form (canViewSection for admins, plus the admin-holding-the-sa-role
 * exception on reports-sa) and waves every non-admin through the same way.
 */
const CLASSIFICATION_ONLY_GATES = new Set([
  CLASSIFICATION_ONLY_GATE,
  'requireSectionView',
  'assertSectionView',
  'passesSectionView',
])

/**
 * Proof, anywhere in the resolved closure, that the caller is admin-tier. Tested against the scrub()bed closure body, so a comment or
 * string naming `access.isAdmin` proves nothing (pinned by the CONTROL tests under "section-view gate before a service-role read"; #1628).
 */
const ADMIN_ASSERT = /\.\s*isAdmin\b|\bisAdminRole\s*\(|\.\s*isSuperAdmin\b|\bhasSuperAdminRole\s*\(/

/**
 * Classification-axis gates (the section VIEW and EDIT predicates, plus the
 * per-classification visibility test): they consult the classification axis, and canViewSection
 * (hence requireAdminSection) returns true for a profile that holds
 * admin_classifications but NO admin role. That is harmless in front of an
 * RLS-bound client, which re-checks the role. It is NOT harmless in front of a
 * service-role read (`createAdminClient()`, bypasses RLS): there the section
 * gate was the only thing standing between a classified non-admin and the rows.
 * PR #1606 closed that for the DMC pair; resolveAuthz() now refuses a closure
 * that reaches `createAdminClient(` behind these gates alone unless a role gate
 * or an `.isAdmin` / `.isSuperAdmin` read is also present.
 */
const CLASSIFICATION_AXIS_GATES = new Set([
  'getAdminAccess + classification read', // F9: .classifications / .restrictions off the snapshot, never .isAdmin
  'canViewSection',
  'canEditSection',      // same passthrough on the write axis: never reads isAdmin
  'canSeeClassification', // membership in the caller's own classification set; never reads isAdmin
  'requireAdminSection',
  'requireSectionView',
  'assertSectionView',
  'passesSectionView',
])

/** A service-role client constructed anywhere in the resolved closure. */
const SERVICE_ROLE_CLIENT = /\bcreateAdminClient\s*\(/

const REAL_GATES = [
  // lib/admin-rbac/require.ts
  'requireAdminSection',
  CLASSIFICATION_ONLY_GATE,
  'requireAdminSectionEdit', // = requireSectionEdit + an explicit isAdmin assert
  'requireSectionView',      // READ axis; same non-admin passthrough as requireSectionEdit
  'assertSectionView',       // throwing form of requireSectionView
  'passesSectionView',       // boolean form of requireSectionView (takes an AdminAccess)
  'requireSuperAdmin',
  'requireSuperAdminAction',
  'requireSettingsEdit',
  'requireSettingsEditAction',
  // lib/admin-rbac/access.ts — the pure predicates + their require-wrappers
  'canViewSection',
  'canEditSection',
  'canEditSettings',
  'canViewDiscipline',
  'canEditDiscipline',
  'isManagerOf',
  'requireDisciplineViewer',
  'requireDisciplineEditor',
  // lib/dashboard/rbac-visibility.ts — the classification axis WITHOUT a section
  // key, used to filter dashboard content per event. It reads access.classifications
  // and returns false for a null snapshot, i.e. for anyone who is not an admin.
  'canSeeClassification',
  // lib/admin-rbac/document-edit.ts
  'requireDocumentEdit',
  // lib/auth.ts
  'requireAdmin',
  'getAdminContext', // throws 'Forbidden: admin role required' for a non-admin
  'requireUserEditPermission',
  'authorizeUserEdit', // the same gate, returning what it authorized (a missing target is returned, every denial throws)
  'requireSupervisorOrAdmin',
  'requireSupervisorOrAdminPage',
  'requireSaOrAdmin',
  'requireSaSupervisorOrAdmin', // throws for anyone who is not admin-tier, SA or supervisor (lib/auth.ts:631)
  'assertDetachmentAccess',
  'assertSaStoreAccess',
  'assertSaUirAccess',
  // lib/reports/edit-gates.ts — the report edit gates extracted from
  // updateSACriticalIncident / updateUir (role + ownership/scope +
  // requireSectionEdit classification). Shared by the AI grammar actions.
  'assertCanEditCi',
  'assertCanEditUir',
  // lib/reports/filing-gates.ts — AI grammar filing-time gates (spec §17.5.1),
  // extracted verbatim from the nine save-path authorization checks. Shared by
  // the real save actions and checkFilingGrammar.
  'gateCiFiling',
  'gateGuardUirFiling',
  'gateGuardUirResubmit',
  'gateIasSave',
  'gateIasIncidentEdit',
  'gateInspectionFiling',
  'gateInspectionEdit',
  'gateDarAdmin',
  'gateDarSupervisor',
  'isAdminRole',
  'hasSuperAdminRole',
  // lib/ai-grammar/active.ts — fresh profiles.status check (roles alone do
  // not prove an account is still active); paired with, never a substitute
  // for, the role/scope gate on each AI grammar entry point.
  'assertActiveAccount',
  // lib/dtr-scope.ts — the SA/supervisor scope axis (docs/agent-guide/architecture.md#a8)
  'requireSAScope',
  'getAccessibleDetachmentIds',
  'getSaActionableDetachmentIds', // own ∪ head-client detachments (head-SA spec §5.2) — same scope axis, wider set
  'getManpowerEditableDetachmentIds',
  // lib/dar-scope.ts
  'requireSupervisorCoverageOrAdmin',
  // lib/export-auth.ts
  'requireAdminExportAccess',
  // lib/dashboard/auth.ts — requireAdmin() + the caller's id in one call. It is
  // the established entry point for every action in lib/dashboard/actions/, so
  // listing it here beats putting an authz-ok marker on nine call sites that
  // are, in fact, properly gated: markers should mark exceptions, not the norm.
  'getAdminUserId',
  // lib/deployment-soundoff/record-auth.ts
  'requireArrivalSoundoffAccess',
]

/**
 * Calls that prove only that SOMEBODY is signed in. Tracked separately so the
 * report can say "weak-only" rather than "nothing", which is the difference
 * between trap #2 and trap #1 above — and because a weak-only action is the
 * more dangerous finding: it LOOKS checked.
 */
const AUTHN_ONLY = ['getUser', 'getAuthUser', 'requireUser', 'getSession', 'getClaims']

/**
 * Privilege reads off an AdminAccess snapshot. `getAdminAccess()` plus one of
 * these is a real gate; `getAdminAccess()` without one is trap #3.
 */
const ROLE_FIELDS = 'isSuperAdmin|isDepartmentManager|isAdmin|roles'
const CLASSIFICATION_FIELDS = 'classifications|managerClassifications|restrictions'

/**
 * F9 (route-authz plan, rev 4): only a read of a ROLE field (`isAdmin`, `isSuperAdmin`,
 * `isDepartmentManager`, `roles`) proves the caller's tier. `.classifications` /
 * `.restrictions` / `.managerClassifications` are the classification axis: a classified
 * non-admin holds them too, so they count as a gate but, like canViewSection, never as
 * the role check in front of a service-role read.
 */
const ACCESS_ROLE_READ = new RegExp(`\\.\\s*(?:${ROLE_FIELDS})\\b`)
const ACCESS_CLASSIFICATION_READ = new RegExp(`\\.\\s*(?:${CLASSIFICATION_FIELDS})\\b`)

/**
 * `const { isAdmin } = await getAdminAccess()` — the same privilege read,
 * spelled the other way round. `ACCESS_PRIVILEGE_READ` needs a literal `.`, so
 * this destructured form read as trap #3 ("getAdminAccess() on its own") and a
 * properly-gated action was reported as unreviewed.
 *
 * Deliberately tied to the getAdminAccess call itself rather than matching a
 * bare `{ roles }` anywhere: `roles` pulled off a profile row is not an
 * authorization decision, and accepting one would hand every action a free pass.
 */
const destructuredPrivilegeRead = (body, accessNames, fields) =>
  accessNames.some((n) =>
    new RegExp(
      `(?:const|let)\\s*\\{[^}]*\\b(?:${fields})\\b[^}]*\\}\\s*=\\s*(?:await\\s+)?${n}\\s*\\(`,
    ).test(body),
  )

/**
 * A hand-rolled role-membership test — `profile.roles.includes(…)`. Used for
 * ONE narrow purpose: deciding whether a same-file declaration that SHADOWS a
 * gate's name earns the gate it is named after. It is not general vocabulary,
 * because the guard's contract is "reach a listed helper"; it exists so that
 * "you named it `requireAdmin`" can be answered with "then prove it decides
 * something", without reporting the two files in this tree that already do.
 *
 * Structure only, no literal role name: `scrub()` blanks every string body, so
 * `roles.includes('admin')` reaches this regex as `roles.includes('')`.
 */
const LOCAL_ROLE_TEST = /\broles?\b[\s\S]{0,60}?\.\s*(?:includes|some)\s*\(/i

const REAL_GATE_SET = new Set(REAL_GATES)

// ---------------------------------------------------------------------------
// App Router route handlers (app/**/route.ts(x)) — route-only vocabulary.
//
// A route handler is a public HTTP endpoint the layout does not guard (the
// middleware's /dashboard/admin redirect is "a redirect convenience, not the
// authorization boundary"). The same gate vocabulary applies, with one real
// difference: many helpers do not THROW on denial, they RETURN a verdict the
// caller must act on. Presence of the call proves nothing for those — a route
// that calls `assertCronAuth(request)` and then ignores the result is open.
// ---------------------------------------------------------------------------

/**
 * Returned-verdict gates. For `kind: 'route'` a call counts only when (i) an async
 * helper's call is awaited, (ii) its result is bound and the binding is tested with a
 * predicate from ITS row's family, and (iii) that test, with its return/throw, is the
 * very next statement after the binding. Every row is written from the helper's own
 * definition (opened, not guessed):
 *
 *   response-or-null  `Response | null`            denied when the binding is truthy
 *   ok-field          `{ ok: true } | { ok: false }`  denied when !b.ok
 *   error-field       `{ error: string | null, … }`   denied when b.error
 *
 * Actions keep presence semantics (they are not consulted there): an action that
 * calls requireSectionView() has always counted by name, and changing that would flip
 * hundreds of verdicts this PR does not own.
 */
export const VERDICT_GATES = {
  // lib/cron/auth.ts — sync; `NextResponse | null`, null = authorized.
  assertCronAuth: { async: false, denial: 'response-or-null' },
  // lib/notifications/resend-webhook-verify.ts — sync; `{ ok: true } | { ok: false, reason }`.
  verifyResendWebhook: { async: false, denial: 'ok-field' },
  // lib/export-auth.ts — async; `Response | null`, null = authorized.
  requireAdminExportAccess: { async: true, denial: 'response-or-null' },
  // lib/admin-rbac/require.ts — async; `{ ok: true, access } | { ok: false, error }`.
  requireSectionView: { async: true, denial: 'ok-field' },
  requireSectionEdit: { async: true, denial: 'ok-field' },
  requireAdminSectionEdit: { async: true, denial: 'ok-field' },
  requireSettingsEditAction: { async: true, denial: 'ok-field' },
  requireSuperAdminAction: { async: true, denial: 'ok-field' },
  // lib/admin-rbac/document-edit.ts, lib/admin-rbac/access.ts
  requireDocumentEdit: { async: true, denial: 'ok-field' },
  requireDisciplineViewer: { async: true, denial: 'ok-field' },
  requireDisciplineEditor: { async: true, denial: 'ok-field' },
  // lib/reports/edit-gates.ts, lib/reports/filing-gates.ts — `Gate | Deny`, all `{ ok }`.
  assertCanEditCi: { async: true, denial: 'ok-field' },
  assertCanEditUir: { async: true, denial: 'ok-field' },
  gateCiFiling: { async: true, denial: 'ok-field' },
  gateGuardUirFiling: { async: true, denial: 'ok-field' },
  gateGuardUirResubmit: { async: true, denial: 'ok-field' },
  gateIasSave: { async: true, denial: 'ok-field' },
  gateIasIncidentEdit: { async: true, denial: 'ok-field' },
  gateInspectionFiling: { async: true, denial: 'ok-field' },
  gateInspectionEdit: { async: true, denial: 'ok-field' },
  gateDarAdmin: { async: true, denial: 'ok-field' },
  gateDarSupervisor: { async: true, denial: 'ok-field' },
  // lib/dtr-scope.ts — async; { error: string | null, user: … | null, … }.
  requireSAScope: { async: true, denial: 'error-field' },
}

/** Verdict gates that exist only for routes (an action calling them still has no gate). */
const ROUTE_ONLY_VERDICT_GATES = ['assertCronAuth', 'verifyResendWebhook']

/**
 * Route-only ENFORCING wrapper: lib/cron-health/with-cron-health.ts runs
 * `const denied = assertCronAuth(request); if (denied) return denied` before it ever
 * calls the inner handler, so wrapping a handler in it is itself the gate.
 */
const ROUTE_ONLY_ENFORCING_GATES = ['withCronHealth']

/** Every gate name the credit walk looks for (actions get the first list, routes all of them). */
export const GATE_VOCABULARY = [...REAL_GATES, ...ROUTE_ONLY_VERDICT_GATES, ...ROUTE_ONLY_ENFORCING_GATES]

/**
 * #1690: the gates that answer SYNCHRONOUSLY (a boolean, a verdict object or a function). Every other
 * gate is async, so the call returns a Promise that must be propagated before the handler goes on
 * (see ownBodyText). Read from each gate's own declaration, and pinned to it by the test
 * "the async/sync map of the gates matches their real declarations": a gate that changes shape, or a
 * new gate missing from this list, fails there. The default is ASYNC, which is the fail-closed side:
 * a gate this list does not name needs an awaited call to earn credit.
 *   lib/admin-rbac/require.ts   passesSectionView
 *   lib/admin-rbac/access.ts    canViewSection canEditSection canEditSettings canViewDiscipline canEditDiscipline isManagerOf
 *   lib/dashboard/rbac-visibility.ts   canSeeClassification
 *   lib/auth.ts                 assertSaStoreAccess assertSaUirAccess
 *   lib/roles.ts                isAdminRole hasSuperAdminRole
 *   lib/cron/auth.ts, lib/notifications/resend-webhook-verify.ts   assertCronAuth verifyResendWebhook
 *   lib/cron-health/with-cron-health.ts   withCronHealth (returns the wrapped handler, never a Promise)
 */
const SYNC_GATES = new Set([
  'passesSectionView', 'canViewSection', 'canEditSection', 'canEditSettings', 'canViewDiscipline', 'canEditDiscipline',
  'isManagerOf', 'canSeeClassification', 'assertSaStoreAccess', 'assertSaUirAccess', 'isAdminRole', 'hasSuperAdminRole',
  'assertCronAuth', 'verifyResendWebhook', 'withCronHealth',
])
export const ASYNC_GATES = new Set(GATE_VOCABULARY.filter((g) => !SYNC_GATES.has(g)))

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
const HTTP_METHOD_SET = new Set(HTTP_METHODS)

const escRe = (s) => s.replace(/[$.*+?^()[\]{}|\\]/g, '\\$&')

/** Predicates that mean "denied" for each verdict family, given the binding name. */
const DENIAL_PREDICATES = {
  'response-or-null': (b) => [`${b}`, `${b}\\s*!==?\\s*null`, `${b}\\s*instanceof\\s+(?:Next)?Response`],
  'ok-field': (b) => [`!\\s*${b}\\s*\\??\\.\\s*ok`, `${b}\\s*\\??\\.\\s*ok\\s*===?\\s*false`, `${b}\\s*\\??\\.\\s*ok\\s*!==?\\s*true`],
  'error-field': (b) => [`${b}\\s*\\??\\.\\s*error`, `${b}\\s*\\??\\.\\s*error\\s*!==?\\s*null`, `!\\s*${b}\\s*\\??\\.\\s*user`],
}

/**
 * Is the token at `i` the first word of a STATEMENT? True after `;`, `{`, `}` or at the
 * start of the text, and after a line break unless the previous line ends in an operator
 * (`a &&\n redirect()`, `x ?\n redirect() : y` continue one expression). Anything else —
 * `cond && redirect(…)`, `x ? redirect(…) : y`, `else return` — is conditional or part of a
 * larger expression, and does not count as an exit.
 */
function atStatementStart(text, i) {
  let j = i - 1
  while (j >= 0 && /\s/.test(text[j])) j--
  if (j < 0) return true
  if (';{}'.includes(text[j])) return true
  return /\n/.test(text.slice(j + 1, i)) && !'&|?:+-*/%=<>,.!^~'.includes(text[j])
}

/** An exit statement: `return …` / `throw …` / `redirect(…)` / `permanentRedirect(…)` / `notFound(…)`. */
const EXIT_START = /^(?:(?:return|throw)(?![\w$])|(?:redirect|permanentRedirect|notFound)\s*\()/
/**
 * Control flow that makes whatever follows (or sits in) it conditional, reordered or looped.
 * `break` / `continue` (labelled or not) jump out of an enclosing loop or switch, so a
 * `{ break; return denied }` never reaches its return.
 */
const CONTROL_WORD = /^(?:if|else|for|while|do|switch|case|default|try|catch|finally|with|break|continue)(?![\w$])/

/**
 * WHITELIST for the body of a denial `if`: is this `{ … }` content a straight line of plain
 * statements ending in exactly one exit? Fail-closed by construction — it does not hunt for an
 * exit it can prove unconditional; it accepts only a shape in which no statement can skip the
 * exit. At bracket depth 0 (the text is scrub()bed: comments and string bodies are blank) the
 * block may contain NONE of: `if else for while do switch case default try catch finally with break continue`,
 * `? && || ?? =>`, a label, or any exit token other than the single final one. A line break
 * therefore never matters: no continuation line can attach an operator or an `else` to
 * something that makes the exit conditional, because the operators and keywords that could do
 * so are themselves rejected wherever they sit. A `/` anywhere in the block (a division, or a
 * regex literal scrub() could not classify) is rejected too: it may have desynced the bracket
 * matching that delimited the block.
 */
function isPlainDenialBlock(inner) {
  let depth = 0
  let exitAt = -1
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]
    if (c === '(' || c === '[' || c === '{') { depth++; continue }
    if (c === ')' || c === ']' || c === '}') {
      if (--depth < 0) return false
      continue
    }
    // scrub() blanks regex bodies and comments, so a surviving `/` is a division or a regex it
    // could not classify — either could have desynced the bracket matching that found this block.
    if (c === '/') return false
    if (depth !== 0) continue
    if (c === '?') {
      // Optional chaining (`log?.()`) is plain; `?`, `??`, `??=` and `?.5 :` are conditional.
      if (inner[i + 1] === '.' && !/\d/.test(inner[i + 2] ?? '')) { i++; continue }
      return false
    }
    if ((c === '&' || c === '|') && inner[i + 1] === c) return false
    if (c === '=' && inner[i + 1] === '>') return false
    if (c === ':') {
      // Only a typed declaration (`const x: T = …`) may carry a colon; a statement-start
      // identifier before it is a label.
      const m = /[\w$]+\s*$/.exec(inner.slice(0, i))
      if (!m || atStatementStart(inner, m.index)) return false
      continue
    }
    if (!/[A-Za-z_$]/.test(c) || /[\w$.]/.test(inner[i - 1] ?? ' ')) continue
    const rest = inner.slice(i)
    if (CONTROL_WORD.test(rest)) return false
    if (EXIT_START.test(rest)) {
      const isJump = /^(?:return|throw)/.test(rest)
      if (!atStatementStart(inner, i)) {
        if (isJump) return false
      } else {
        if (exitAt !== -1) return false
        exitAt = i
      }
    }
    i += /^[\w$]+/.exec(rest)[0].length - 1
  }
  if (depth !== 0 || exitAt === -1) return false
  // The exit is the LAST statement: after it only continuation of its own expression, an
  // optional `;`, and whitespace.
  depth = 0
  for (let i = exitAt; i < inner.length; i++) {
    const c = inner[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (depth === 0 && c === ';' && inner.slice(i + 1).trim() !== '') return false
  }
  return true
}

/**
 * Is the tail of `<denied-predicate> || <tail>` unable to turn a truthy predicate into a
 * skipped exit? `||` short-circuits, so once the predicate is truthy the whole condition is
 * truthy UNLESS the tail is not the operand of that `||` at all: at bracket depth 0 a `?`
 * (`denied || true ? false : false` parses as `(denied || true) ? false : false`) or a `,`
 * (`denied || a, false` is the comma operator and yields `false`) re-associates the whole
 * test. A `&&` tail is fine (it binds tighter, so `denied || (x && y)`), and so is optional
 * chaining (`?.` not followed by a digit). The text is scrub()bed, so a `?` or `,` in a string
 * or comment is already blank; brackets nest the usual way.
 */
function orTailKeepsExit(tail) {
  let depth = 0
  for (let i = 0; i < tail.length; i++) {
    const c = tail[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (depth === 0) {
      if (c === ',') return false
      if (c === '?' && !(tail[i + 1] === '.' && !/\d/.test(tail[i + 2] ?? ''))) return false
    }
  }
  return true
}

/**
 * Count the calls to a returned-verdict helper in `body` and how many of them are
 * ACTED ON, in the only shape the real call sites use:
 *
 *   const denied = [await] H(…)
 *   if (<denied-predicate of H's family on the binding>) return|throw …   // very next statement
 *
 * Everything else — an unbound call, a missing `await` on an async helper, the wrong
 * predicate family, an `if` whose body does not exit, a statement between the binding
 * and the test — is a call whose verdict is ignored.
 */
function verdictCalls(body, names, row) {
  let total = 0
  let acted = 0
  if (!names.length) return { total, acted }
  const re = new RegExp(`\\b(?:${names.map(escRe).join('|')})\\s*\\(`, 'g')
  let m
  while ((m = re.exec(body))) {
    total++
    const open = m.index + m[0].length - 1
    const before = body.slice(0, m.index).replace(/(?:[\w$]+\s*\.\s*)$/, '')
    const bind = /(?:const|let)\s+([\w$]+)\s*(?::[^=]*?)?=\s*(await\s+)?$/.exec(before)
    if (!bind) continue
    if (row.async && !bind[2]) continue
    const end = matchPair(body, open)
    if (end === -1) continue
    const rest = body.slice(end)
    const next = /^\s*;?\s*if\s*\(/.exec(rest)
    if (!next) continue
    const condOpen = end + next[0].length - 1
    const condEnd = matchPair(body, condOpen)
    if (condEnd === -1) continue
    const cond = body.slice(condOpen + 1, condEnd - 1)
    const b = escRe(bind[1])
    const denied = DENIAL_PREDICATES[row.denial](b).some((p) => {
      const hit = new RegExp(`^\\s*(?:${p})\\s*(?:\\|\\|([\\s\\S]*))?$`).exec(cond)
      return Boolean(hit) && (hit[1] === undefined || orTailKeepsExit(hit[1]))
    })
    if (!denied) continue
    // `body` is scrub()bed (comments and string/template bodies blank), so a commented-out or
    // quoted `return denied` is never an exit. Only two consequent shapes are accepted: a lone
    // exit statement, or a braced plain block ending in one exit (isPlainDenialBlock).
    const at = nextNonWs(body, condEnd)
    if (body[at] === '{') {
      const close = matchPair(body, at)
      if (close === -1) continue
      if (isPlainDenialBlock(body.slice(at + 1, close - 1))) acted++
    } else if (EXIT_START.test(body.slice(at))) acted++
  }
  return { total, acted }
}

// ---------------------------------------------------------------------------
// One import level (F2): a classification-axis-only gate in front of a loader that
// constructs a service-role client.
//
// resolveAuthz() already catches `createAdminClient(` in the SAME file. The #1627
// class lived one import away (`travel-address-export` -> `lib/accessibility/
// travel-loader.ts`), so the walk also resolves each called imported function whose
// specifier is `@/…` or relative, and asks the module whether it constructs (or
// imports) the service-role client. Deliberately coarse at module level: the fix is
// the role check, or a reasoned marker.
// ---------------------------------------------------------------------------

const LOCAL_SPEC = /^(?:@\/|\.{1,2}\/)/
const ADMIN_CLIENT_SPEC = '@/lib/supabase/admin'

/**
 * Modules whose IMPORT makes the importer service-role: the admin client itself, and
 * helpers that read through it without authorizing anything. lib/employees/pii-lookup
 * (loadEmployeePii / loadAllEmployeePii / findEmployeesByEmail(s) / loadOneEmployeePii)
 * says so in its header — "THIS HELPER DOES NOT AUTHORIZE ANYTHING". Keep this list
 * small and named; each entry is a claim that every export of the module bypasses RLS.
 */
export const SERVICE_ROLE_MODULES = new Set([ADMIN_CLIENT_SPEC, '@/lib/employees/pii-lookup'])

/**
 * Value imports of a file: [{ local, imported, spec }] where imported is the exported
 * name, 'default', or '*' (namespace). Structure is read off the scrubbed text; the
 * specifier string is read off the raw text at the same offset (scrub blanks it).
 */
function importBindings(scrubbed, raw) {
  const out = []
  const re = /\bimport\s+(?!type\s+[\w${*])([^;'"`()]*?)\s*from\s*(['"])/g
  let m
  while ((m = re.exec(scrubbed))) {
    const start = m.index + m[0].length
    const close = raw.indexOf(m[2], start)
    if (close === -1) continue
    const spec = raw.slice(start, close)
    let rest = m[1]
    const brace = rest.match(/\{([^}]*)\}/)
    if (brace) {
      for (const part of brace[1].split(',')) {
        const p = part.trim()
        if (!p || /^type\s/.test(p)) continue
        const [orig, local] = p.split(/\s+as\s+/)
        out.push({ local: (local ?? orig).trim(), imported: orig.trim(), spec })
      }
      rest = rest.replace(/\{[^}]*\}/, '')
    }
    const ns = rest.match(/\*\s*as\s+([\w$]+)/)
    if (ns) {
      out.push({ local: ns[1], imported: '*', spec })
      rest = rest.replace(/\*\s*as\s+[\w$]+/, '')
    }
    const def = rest.replace(/,/g, '').trim()
    if (/^[\w$]+$/.test(def)) out.push({ local: def, imported: 'default', spec })
  }
  return out
}

/** `export * from '…'` / `export { a, b as c } from '…'` of one module. */
function reExports(scrubbed, raw) {
  const stars = []
  const named = []
  const specAt = (end, quote) => {
    const close = raw.indexOf(quote, end)
    return close === -1 ? null : raw.slice(end, close)
  }
  for (const m of scrubbed.matchAll(/\bexport\s+\*\s*(?:as\s+[\w$]+\s*)?from\s*(['"])/g)) {
    const spec = specAt(m.index + m[0].length, m[1])
    if (spec) stars.push(spec)
  }
  for (const m of scrubbed.matchAll(/\bexport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(['"])/g)) {
    const spec = specAt(m.index + m[0].length, m[2])
    if (!spec) continue
    for (const part of m[1].split(',')) {
      const p = part.trim()
      if (!p) continue
      const [orig, exported] = p.split(/\s+as\s+/)
      named.push({ exported: (exported ?? orig).trim(), imported: orig.trim(), spec })
    }
  }
  return { stars, named }
}

/**
 * Does this module EXPORT a declaration of `name` itself — as opposed to re-exporting it? R10-F2:
 * read off the parsed top-level statements. A nested binding, or a top-level declaration that is not
 * exported, does not provide the name to an importer, so it must never stop the walk into an
 * `export * from` (the lookup SKIPS a hazard check, so it errs toward "not defined").
 */
function definesName(sf, name) {
  for (const st of sf.statements) {
    // `export default function f` binds `default`, and an `export declare …` emits no runtime export (R11-B2, R11-F1).
    const exported = hasModifier(st, ts.SyntaxKind.ExportKeyword) && !hasModifier(st, ts.SyntaxKind.DefaultKeyword) && !hasModifier(st, ts.SyntaxKind.DeclareKeyword)
    if (exported && (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name?.text === name) return true
    if (exported && ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => boundNames(d.name).includes(name))) return true
    // `export { name }` / `export { x as name }` of a local binding (a `from` list re-exports another module's).
    if (ts.isExportDeclaration(st) && !st.isTypeOnly && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      if (st.exportClause.elements.some((el) => !el.isTypeOnly && el.name.text === name)) return true
    }
  }
  return false
}

/** Constructs, or imports, the service-role client (scrubbed, so a comment proves nothing). */
function constructsServiceRole(scrubbed, raw) {
  return SERVICE_ROLE_CLIENT.test(scrubbed) || importBindings(scrubbed, raw).some((b) => SERVICE_ROLE_MODULES.has(b.spec))
}

/**
 * Is the function `name` of module `spec` (read through ctx.readModule) service-role?
 * 'service-role' | 'clean' | 'unresolvable'. A module that only re-exports is followed
 * ONE hop (`export * from` / the named re-export); a second barrel is unresolvable.
 * `defines` tells the caller whether this module itself declares the name, so a barrel
 * of several `export *` can be narrowed to the module that really provides it.
 */
function moduleServiceRole(ctx, spec, fromFile, name, depth = 0) {
  const mod = ctx.readModule(spec, fromFile)
  if (!mod) return { status: 'unresolvable', spec, defines: true }
  const { text: s, clean, sf } = scrubParsed(mod.text, mod.file)
  // A module the parser rejects cannot be read safely (its blanking may be off): never call it clean.
  if (!clean) return { status: 'unresolvable', spec, defines: true }
  const specific = name !== '*' && name !== 'default'
  const defines = !specific || definesName(sf, name)
  if (constructsServiceRole(s, mod.text)) return { status: 'service-role', spec, defines }
  const re = reExports(s, mod.text)
  if (!re.stars.length && !re.named.length) return { status: 'clean', spec, defines }
  if (specific && defines) return { status: 'clean', spec, defines }
  const named = specific ? re.named.filter((n) => n.exported === name) : re.named
  const targets = [
    ...named.map((n) => ({ spec: n.spec, name: specific ? n.imported : name })),
    ...(specific && named.length ? [] : re.stars.map((t) => ({ spec: t, name }))),
  ]
  if (!targets.length) return { status: 'clean', spec, defines }
  if (depth >= 1) return { status: 'unresolvable', spec, defines }
  const hops = targets.map((t) => moduleServiceRole(ctx, t.spec, mod.file, t.name, depth + 1))
  const providers = hops.filter((h) => h.defines)
  const use = providers.length ? providers : hops
  const hit = use.find((h) => h.status === 'service-role')
  if (hit) return { status: 'service-role', spec: hit.spec, defines }
  const bad = use.find((h) => h.status === 'unresolvable')
  if (bad) return { status: 'unresolvable', spec: bad.spec, defines }
  return { status: 'clean', spec, defines }
}

/**
 * Over the bodies of the resolved closure: which called imports reach a service-role
 * module, and which could not be resolved. Only `@/…` and relative specifiers count;
 * the admin client module itself (calling hasAdminClient()) is the in-file rule's job.
 */
function importLevelServiceRole(bodies, decls, ctx) {
  const via = []
  const unresolvable = []
  if (!ctx.readModule || !ctx.imports) return { via, unresolvable }
  for (const b of ctx.imports) {
    if (!LOCAL_SPEC.test(b.spec) || b.spec === ADMIN_CLIENT_SPEC || decls.has(b.local)) continue
    const l = escRe(b.local)
    const callRe = b.imported === '*' ? new RegExp(`(?<![\\w$.])${l}\\s*\\.\\s*[\\w$]+\\s*\\(`) : new RegExp(`(?<![\\w$.])${l}\\s*\\(`)
    if (!bodies.some((body) => callRe.test(body))) continue
    const r = moduleServiceRole(ctx, b.spec, ctx.file, b.imported)
    if (r.status === 'service-role') via.push(r.spec)
    else if (r.status === 'unresolvable') unresolvable.push(r.spec)
  }
  return { via: [...new Set(via)], unresolvable: [...new Set(unresolvable)] }
}

// ---------------------------------------------------------------------------
// Offset-preserving scrubber, built on the TypeScript parser. Characters are replaced with spaces rather than
// deleted (as in check-wide-scope-filters.mjs and
// check-migration-replay-guard.mjs), so an index into the scrubbed text is
// still an index into the original file and reported line numbers are real.
// ---------------------------------------------------------------------------

/** TypeScript script kind for a file name: .tsx and "no name" are TSX (JSX allowed), .ts/.mts/.cts are TS. */
function scriptKindFor(fileName) {
  if (!fileName) return ts.ScriptKind.TSX
  if (/\.[cm]?ts$/.test(fileName)) return ts.ScriptKind.TS
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS
  if (/\.jsx$/.test(fileName)) return ts.ScriptKind.JSX
  return ts.ScriptKind.TSX
}

/**
 * scrub() with its verdict: `clean` is false when TypeScript reports a syntax error, in which
 * case the blanking is best-effort and the caller must fail closed (analyzeSource does).
 * The parsed tree is returned too: node positions index `text` directly (offsets are kept).
 * @returns {{ text: string, clean: boolean, sf: ts.SourceFile }}
 */
export function scrubParsed(src, fileName) {
  const sf = ts.createSourceFile(fileName || 'unknown.tsx', src, ts.ScriptTarget.Latest, true, scriptKindFor(fileName))
  const clean = !(/** @type {any} */ (sf).parseDiagnostics?.length)
  const out = src.split('')
  const n = src.length
  const blank = (a, b) => {
    for (let k = Math.max(0, a); k < Math.min(b, n); k++) if (out[k] !== '\n') out[k] = ' '
  }
  // Trivia between two tokens: whitespace stays, everything else (comments, a shebang) is blanked.
  const blankTrivia = (a, b) => {
    for (let k = Math.max(0, a); k < Math.min(b, n); k++) if (!/\s/.test(src[k])) out[k] = ' '
  }
  let last = 0
  const visit = (node) => {
    const k = node.kind
    // A /** … */ comment is a node in the tree but still a comment: leave it to the trivia blanking.
    if (k >= ts.SyntaxKind.FirstJSDocNode && k <= ts.SyntaxKind.LastJSDocNode) return
    // A template with `${…}` substitutions (an expression, or a TYPE like `{${string}`): blank all of it
    // between the backticks, substitutions included.
    if (k === ts.SyntaxKind.TemplateExpression || k === ts.SyntaxKind.TemplateLiteralType) {
      const st = node.getStart(sf)
      blankTrivia(last, st)
      blank(st + 1, node.end - 1)
      last = node.end
      return
    }
    const kids = node.getChildren(sf)
    if (kids.length) {
      for (const c of kids) visit(c)
      return
    }
    // JSX text is not code: its pos is its start (it has no leading trivia).
    const st = k === ts.SyntaxKind.JsxText ? node.pos : node.getStart(sf)
    blankTrivia(last, st)
    if (k === ts.SyntaxKind.JsxText) blank(st, node.end)
    else if (k === ts.SyntaxKind.StringLiteral || k === ts.SyntaxKind.NoSubstitutionTemplateLiteral) blank(st + 1, node.end - 1)
    else if (k === ts.SyntaxKind.RegularExpressionLiteral) blank(st + 1, src.lastIndexOf('/', node.end - 1)) // keep the slashes and flags
    // Defence in depth: every other literal/template leaf is blanked too, so a kind added or missed above cannot leave a live
    // `{`, `}` or quote. In typescript 5.9 FirstLiteralToken (NumericLiteral=9) .. LastTemplateToken (TemplateTail=18) covers
    // NumericLiteral, BigIntLiteral, StringLiteral, JsxText, JsxTextAllWhiteSpaces, RegularExpressionLiteral,
    // NoSubstitutionTemplateLiteral, TemplateHead, TemplateMiddle, TemplateTail; digits (Numeric/BigInt) stay as they are.
    else if (k >= ts.SyntaxKind.FirstLiteralToken && k <= ts.SyntaxKind.LastTemplateToken && k !== ts.SyntaxKind.NumericLiteral && k !== ts.SyntaxKind.BigIntLiteral) {
      // Keep the delimiters: a template piece opens with ` or } and closes with ${ or `.
      const closesWithSubst = k === ts.SyntaxKind.TemplateHead || k === ts.SyntaxKind.TemplateMiddle
      if (k >= ts.SyntaxKind.TemplateHead) blank(st + 1, node.end - (closesWithSubst ? 2 : 1))
      else blank(st, node.end)
    }
    last = Math.max(last, node.end)
  }
  visit(sf)
  blankTrivia(last, n)
  return { text: out.join(''), clean, sf }
}

/**
 * Blank everything that is not code, keeping the length and every newline, so an index into the
 * result is an index into the file. Comments go entirely; string and template bodies are blanked
 * but their quotes stay; a regex literal keeps its slashes and flags (the denial-block `/`
 * check relies on them); JSX text goes (a gate name in it is not a call).
 *
 * Why the TypeScript parser and not a hand lexer: whether `/` opens a regex or divides, whether
 * `</b>{` is a closing tag or a less-than before a regex, and whether `it's` is JSX text or an
 * unterminated string all depend on the parse. A lexer that guesses wrong desyncs the brace count,
 * and findBody then runs an ungated GET's body over a sibling POST's gate. The parser's context
 * decides each token, so there is nothing to guess.
 */
export function scrub(src, fileName) {
  return scrubParsed(src, fileName).text
}

const lineAt = (src, idx) => src.slice(0, idx).split('\n').length

const PAIRS = { '(': ')', '[': ']', '{': '}', '<': '>' }

/** Match the bracket at `open` and return the index just past its partner. */
function matchPair(src, open) {
  const close = PAIRS[src[open]]
  if (!close) return -1
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === src[open]) depth++
    else if (src[i] === close) {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

const nextNonWs = (src, i) => {
  while (i < src.length && /\s/.test(src[i])) i++
  return i
}

/**
 * Find a function's `{ … }` body starting the scan just past its parameter
 * list. The hard part is the RETURN TYPE, because this codebase's actions all
 * declare one and it is nearly always an object literal:
 *
 *   ): Promise<{ ok: true; id: string } | { error: string }> {
 *
 * Naively taking "the first `{` after the parameters" matches the type literal
 * and yields a two-line body — which is what a first cut of this guard did, and
 * it reported 533 of 773 actions ungated including ones whose very first line is
 * `await requireAdmin()`. A guard that cries wolf on two thirds of the codebase
 * would have been switched off in a week, so the disambiguation matters.
 *
 * The rule: brace-match each candidate `{`, then look at what follows it. A
 * type literal is always followed by more type (`|`, `&`, `[`, `>`, `,`, `)`) or
 * by the body's own `{`. A body is followed by end-of-declaration.
 */
function findBody(src, afterParams) {
  let i = afterParams
  while (i < src.length) {
    i = nextNonWs(src, i)
    const c = src[i]
    if (c === undefined) return null
    if (c === '{') {
      const end = matchPair(src, i)
      if (end === -1) return null
      const after = src[nextNonWs(src, end)]
      // Still inside a return type — keep scanning past it.
      if (after && '|&[>,)=:'.includes(after)) { i = end; continue }
      return [i, end]
    }
    // ':' introduces the return type; '<'/'(' /'[' are type syntax to skip over.
    if (c === '<' || c === '(' || c === '[') {
      const end = matchPair(src, i)
      i = end === -1 ? i + 1 : end
      continue
    }
    if (c === '=' && src[i + 1] === '>') { i += 2; continue }
    if (c === ';') return null
    i++
  }
  return null
}

// ---------------------------------------------------------------------------
// Declaration extraction
// ---------------------------------------------------------------------------

// R9-B1: declarations are the module's TOP-LEVEL statements, read off the syntax tree — never a
// line-text + indent match. The earlier text scan resolved a name by the shallower of two matches,
// so a nested `; async function GET() {…}` inside an uncalled function displaced the real export
// and the guard judged the body that never runs. A name can only be declared once at the top level
// (overloads carry no body), so there is no "which one" to decide; if it ever is, fail closed.
// scrubParsed() keeps every offset, so a node's position indexes the scrubbed text directly.

const hasModifier = (node, kindOf) => Boolean(node.modifiers?.some((x) => x.kind === kindOf))
/** An initializer that is a function (or wraps one): `=>`, `function`, or a call such as withRateLimit(…). */
const FUNCTION_SHAPED = /=>|\bfunction\b|\(/

/** The names a binding pattern binds: `{ a, b: c }` binds a and c. `out` may be an array or a Set. */
function boundNames(nameNode, out = []) {
  if (ts.isIdentifier(nameNode)) out.push ? out.push(nameNode.text) : out.add(nameNode.text)
  else for (const el of nameNode.elements) if (ts.isBindingElement(el)) boundNames(el.name, out)
  return out
}

/** A node that opens its own function scope: nothing inside it runs as part of the enclosing body. */
const isScopeNode = (n) =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) ||
  ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isConstructorDeclaration(n) ||
  ts.isClassDeclaration(n) || ts.isClassExpression(n)

/**
 * The text of `root` (a function body, or a const initializer) with every NESTED function-like
 * node blanked (offset-preserving), so a scan of it sees only the statements the handler itself
 * runs. Credit (a gate, an acted-on verdict, an admin assert, a same-file helper edge) is read off
 * this text, never off the whole body: a gate inside a closure the handler never calls proves
 * nothing (#1667). Deliberately conservative about a local closure the handler DOES call
 * (`const run = async () => { await requireAdmin() }; await run()`, an IIFE): it earns no credit
 * either. The guard cannot tell a call from a mention by name, and no real handler in the repo
 * gates through one; the fix is to gate at the top level of the handler.
 *
 * Two shapes run inline and keep their credit, because the gate has finished before the handler
 * goes on (the repo's own gates use both — dar print route, option-lists gateOptionList):
 *   1. a NON-async function passed as the FIRST argument of forEach / filter / some / every / find* /
 *      reduce* (`SECTIONS.some((k) => canViewSection(access, k))`);
 *   2. a function (async or not) passed as the FIRST argument of `.map` / `.flatMap` whose call is a
 *      direct argument of `Promise.all(…)` (or spread into its array: `Promise.all([a(), ...ids.map(…)])`;
 *      a bare array element is NOT enough, Promise.all never awaits a promise array nested in its array)
 *      that is itself directly awaited, optionally through parentheses / `as` / `satisfies`:
 *      `await Promise.all(ids.map((id) => requireSupervisorCoverageOrAdmin(id, date)))`.
 * Only the FIRST argument is the callback the method runs (#1688). A function in any other slot is
 * forEach's thisArg, reduce's initial value and so on: it is never called, so it keeps nothing.
 *
 * A call to an ASYNC gate (ASYNC_GATES: `requireAdmin`, `requireSupervisorCoverageOrAdmin`, …) earns credit
 * only when its Promise is propagated before the handler goes on (#1690): `await gate()`,
 * `return gate()` / `return await gate()` at the handler's own level (or from an awaited-Promise.all
 * mapper), `const x = await gate()`, an expression-bodied handler or mapper `() => gate()`, either
 * branch of a returned `a ? gate() : b` / `a && gate()`, and an element of the array handed to an awaited
 * `Promise.all([gate(), …])`. Everything else is a fire-and-forget whose rejection is unhandled while the
 * handler carries on, so the call name is blanked and earns nothing: a bare `gate()` statement,
 * `void gate()`, `gate().then(…)` / `.catch(…)` (even awaited: the chain can swallow the denial),
 * `const p = gate()` never awaited, and ANY async gate inside a sync forEach / some / … callback (the
 * method discards the returned promise; `return gate()` there only leaves the callback). ONE swallowing chain is
 * credited, because its denial cannot get lost (catchNullGateCredit; the HANDLER's own statements only, never a same-file
 * helper reached through the closure walk, where the `return` would leave just the helper):
 *     const r = await G(args).catch(() => null)
 *     if (!r) return …
 * with every one of these holding, else the name is blanked as above: `G` is a direct call by plain name (or import
 * alias) of an ASYNC gate that is NOT a VERDICT_GATES key (a verdict gate answers a truthy `{ ok: false }` / Response,
 * which `!r` would not catch) and not a same-file helper; the chain is exactly `G(…).catch(H)` with no other link and
 * ONE argument H, an arrow / function expression (not a generator, any params) whose result is only the literal
 * `null` or `false` (`undefined` is a shadowable identifier, so it earns nothing) (expression body, or a block holding just that `return`); the `await` (through
 * parentheses only) is the initializer of a `const` with ONE declarator and a plain identifier name; the VERY NEXT
 * statement of the same block / case clause is an `if` whose condition is `!r` or a top-level `||` chain with a
 * `!r` disjunct (`!r && x`, `r === null`, `!other` earn nothing); its then-branch is a `return` / `throw`, or a
 * block whose LAST statement is one and which holds no `break` / `continue` anywhere; and the pair is not inside a
 * callback whose `return` only leaves the callback. Placement, nesting and conditional branches are judged exactly as
 * for `const x = await gate()`. A SYNC gate
 * (SYNC_GATES: `canViewSection`, `isAdminRole`, …) has finished when it returns, so a bare call to it, or
 * one inside a sync callback, keeps its credit.
 *
 * The same rule governs the closure walk's same-file edges. A helper declared in the file (`async`, or
 * typed `Promise<…>`, or a const wrapping an async function) passes its gates on to the caller only for a
 * PROPAGATED call, exactly as above; a bare / `void` / `.then` / `.catch` / unawaited-binding call, a call from a
 * sync forEach callback, or the helper handed BY REFERENCE to forEach / filter / … / an un-awaited map /
 * `.then` has its name blanked, so the edge is walked for hazards only (service role, mutations) and earns
 * no credit. A SYNC helper has finished when it returns and keeps its edge on any CALL, or as the first
 * argument of a sync iterator / mapper; a bare reference to it (`setTimeout(check)`, `const later = check`)
 * earns nothing (R2-F1). Passing the helper as the only handler of the declaration-root wrapper
 * (`withRateLimit(null, _impl)`) is not a discard and keeps the edge; beside an inline handler it does not (R2-F2).
 * A kept callback's own `return` statements are blanked (R1-B3): a `return` only leaves the
 * callback, so `ids.forEach((id) => { const d = assertX(id); if (d) return d })` is no handler
 * exit. A `throw` still propagates out of an awaited callback and keeps its credit.
 * Everything else stays nested: an ASYNC callback to forEach / filter / some / … is never awaited by
 * the method (its rejection is an unhandled one and the handler runs on), a `.map` nobody awaits,
 * `Promise.allSettled` (swallows the rejections), race / any, `.then(…)`, `later(async () => …)`.
 *
 * A `const` initializer is read as the function it wraps (only the FIRST such function; a sibling function
 * argument of the same call is blanked as nested): the arrow / function expression reached
 * through call arguments, parentheses, `as`, `satisfies`, `await` and conditional branches
 * (`export const GET = withRateLimit('k', async () => {…})`) is the handler itself, so its body is
 * walked, not blanked; a closure inside THAT is nested.
 */
const SYNC_ITERATORS = new Set(['forEach', 'filter', 'some', 'every', 'find', 'findIndex', 'findLast', 'findLastIndex', 'reduce', 'reduceRight'])
const MAPPERS = new Set(['map', 'flatMap'])
const isAsyncFn = (n) => Boolean(n.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))

/** Is `call` a direct argument of `Promise.all(…)` (or spread into its array literal) that is directly awaited? */
function inAwaitedPromiseAll(call) {
  let p = call.parent
  if (p && ts.isSpreadElement(p) && p.parent && ts.isArrayLiteralExpression(p.parent)) {
    call = p.parent
    p = call.parent
  }
  if (!p || !ts.isCallExpression(p) || !p.arguments.includes(call)) return false
  const callee = p.expression
  if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression) || callee.expression.text !== 'Promise' || callee.name.text !== 'all') return false
  let up = p.parent
  while (up && (ts.isParenthesizedExpression(up) || ts.isAsExpression(up) || ts.isSatisfiesExpression(up) || ts.isNonNullExpression(up))) up = up.parent
  return Boolean(up) && ts.isAwaitExpression(up)
}

/** Does the function `fn`, passed as an argument of `call`, run to completion before the handler goes on? */
function runsInline(call, fn) {
  if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression) || fn === call.expression) return false
  if (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) return false
  const method = call.expression.name.text
  // #1688: only the first argument is the callback the method calls.
  if (call.arguments[0] !== fn) return false
  if (SYNC_ITERATORS.has(method)) return !isAsyncFn(fn)
  return MAPPERS.has(method) && inAwaitedPromiseAll(call)
}

const isFunctionLike = (n) => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)

/** Does a `return` (or expression body) of the function `fn` hand its value to the handler's own result? */
function returnsToHandler(fn) {
  const par = fn?.parent
  // A kept callback of a sync iterator discards what it returns; an awaited-Promise.all mapper hands it on.
  if (par && ts.isCallExpression(par) && runsInline(par, fn)) return MAPPERS.has(par.expression.name.text)
  return true
}

/** Is the Promise a gate call produces propagated (awaited, or returned to the awaiting caller) before the handler goes on? */
function gatePromisePropagates(call) {
  let n = call
  for (;;) {
    const p = n.parent
    if (!p) return false
    if (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isNonNullExpression(p) || ts.isTypeAssertionExpression(p)) { n = p; continue }
    if (ts.isConditionalExpression(p) && p.condition !== n) { n = p; continue }
    if (ts.isBinaryExpression(p) && p.right === n && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind)) { n = p; continue }
    if (ts.isAwaitExpression(p)) return true
    if (ts.isReturnStatement(p)) {
      let f = p.parent
      while (f && !isFunctionLike(f)) f = f.parent
      return returnsToHandler(f)
    }
    if (ts.isArrowFunction(p) && p.body === n) return returnsToHandler(p)
    // `await Promise.all([gate(), …])`: the array is the call's argument, and the call is awaited.
    if (ts.isArrayLiteralExpression(p) && p.elements.includes(n)) return inAwaitedPromiseAll(p)
    return false
  }
}

/** The local names under which this file calls an ASYNC gate: the gate's own name plus any import alias of it. */
function asyncGateLocalNames(src) {
  const aliases = importAliases(src)
  const out = new Set()
  for (const g of ASYNC_GATES) if (!aliases.has(g)) out.add(g)
  for (const [local, orig] of aliases) if (ASYNC_GATES.has(orig)) out.add(local)
  return out
}

/** Strip parentheses, `as`, `satisfies`, `!`, `<T>` casts and `await` off an expression (what a handler chain looks through). */
function unwrapChain(e) {
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isAwaitExpression(e))) e = e.expression
  return e
}

/** A literal-ish value that can sit in a wrapper's option argument and cannot run a gate: kept as text. */
function isSimpleValue(e) {
  e = unwrapChain(e)
  if (!e) return false
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e) || ts.isNumericLiteral(e) || ts.isIdentifier(e)) return true
  if (e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword || e.kind === ts.SyntaxKind.NullKeyword) return true
  if (ts.isPrefixUnaryExpression(e)) return ts.isNumericLiteral(e.operand)
  if (ts.isPropertyAccessExpression(e)) return isSimpleValue(e.expression)
  if (ts.isArrayLiteralExpression(e)) return e.elements.every(isSimpleValue)
  if (ts.isObjectLiteralExpression(e)) {
    return e.properties.every((p) => ts.isShorthandPropertyAssignment(p) || (ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name) && isSimpleValue(p.initializer)))
  }
  return false
}

/**
 * The ROOT-TO-HANDLER CHAIN of a const initializer (R6): credit may come only from the wrapper calls that
 * actually produce the exported handler. Supported: the handler itself (a function), or a chain of calls
 * (callee before arguments, so a curried `withX(handler)(opts)` works; parentheses, `as`, `satisfies`, `!`,
 * `<T>` and `await` are looked through) leading to exactly ONE handler: an inline function, or, when the
 * initializer holds no inline function, a same-file helper handed over by reference. Returns
 *   { ok, handler, ranges }
 * where `ranges` are the text spans that survive (the handler, and each callee on the path with its own `(`);
 * ownBodyText blanks everything else, including every option argument whatever its shape (a call or
 * conditional used as an option is blanked, not a failure: it earns nothing either way). Any other shape on
 * the path (a conditional, `??` / `||` / `&&`, a comma, element access, an array or object literal in
 * handler position, or zero / several handlers where a function is expected) is `ok: false`: the whole
 * initializer earns nothing and a helper declared that way counts as async. A pure call chain with no function at all (`withX(CRON, imported)`)
 * is ok with no handler: the wrapper still wraps whatever it was given.
 */
function chainPlan(root, helpers) {
  const sf = root.getSourceFile()
  const keep = [] // nodes whose text survives
  const keepRanges = [] // plus raw [start, end) ranges (a callee together with its opening parenthesis)
  let handler = null
  let failed = false
  const inlineAnywhere = holdsInlineFunction(root)
  const setHandler = (n) => { if (handler) failed = true; handler = n; keep.push(n) }
  const walk = (e) => {
    if (failed) return
    const x = unwrapChain(e)
    if (ts.isArrowFunction(x) || ts.isFunctionExpression(x)) { setHandler(x); return }
    if (!ts.isCallExpression(x)) { failed = true; return }
    const callee = unwrapChain(x.expression)
    // The callee's text up to its `(` survives, so `calls(body, 'withCronHealth')` still sees the call.
    if (ts.isIdentifier(callee) || (ts.isPropertyAccessExpression(callee) && isSimpleValue(callee))) keepRanges.push([callee.getStart(sf), x.arguments.pos])
    else if (ts.isCallExpression(callee) || ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) walk(callee)
    else { failed = true; return }
    const refs = []
    for (const a of x.arguments) {
      if (holdsInlineFunction(a)) { walk(a); continue }
      const u = unwrapChain(a)
      if (!inlineAnywhere && ts.isIdentifier(u) && helpers.has(u.text)) refs.push(u)
      // Any other argument (an option, a constant) is NOT kept: calls() never needs its value, and a gate name
      // handed over by reference must not be left standing next to the handler's `(` (R7-B1).
    }
    if (refs.length > 1 || (refs.length === 1 && handler)) { failed = true; return }
    if (refs.length === 1) setHandler(refs[0])
  }
  walk(root)
  return failed ? { ok: false, handler: null, ranges: [] } : { ok: true, handler, ranges: [...keep.map((n) => [n.getStart(sf), n.end]), ...keepRanges] }
}

/** Strip parentheses, `as`, `satisfies`, `<T>` casts and `!` off an expression. */
function unwrapExpr(e) {
  while (e && (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e))) e = e.expression
  return e
}

/** The outermost parentheses / `as` / `satisfies` / `!` wrapper around `node` (or `node` itself). */
function wrapperTop(node) {
  let n = node
  while (n.parent && (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isSatisfiesExpression(n.parent) || ts.isNonNullExpression(n.parent) || ts.isTypeAssertionExpression(n.parent))) n = n.parent
  return n
}

/** Does the subtree of `node`, without entering a nested function, hold a call to one of `names`? */
function callsAnyOf(node, names) {
  let hit = false
  const walk = (n) => {
    if (hit) return
    if (ts.isCallExpression(n)) {
      const callee = unwrapExpr(n.expression)
      const id = callee && ts.isPropertyAccessExpression(callee) ? callee.name : callee
      if (id && ts.isIdentifier(id) && names.has(id.text)) { hit = true; return }
    }
    ts.forEachChild(n, (c) => { if (!isFunctionLike(c)) walk(c) })
  }
  walk(node)
  return hit
}

/**
 * Does the (non-async) function `fn` hand a call to one of `names` on to its own caller? That is an
 * expression body, or a `return` of the function itself (not of a nested function): it then returns a
 * Promise although nothing says so (#1738: `function check() { return requireAdmin() }`).
 */
function returnsCallTo(fn, names) {
  if (!fn.body) return false
  if (!ts.isBlock(fn.body)) return callsAnyOf(fn.body, names)
  let hit = false
  const walk = (n) => {
    if (hit) return
    if (ts.isReturnStatement(n)) { if (n.expression && callsAnyOf(n.expression, names)) hit = true; return }
    ts.forEachChild(n, (c) => { if (!isFunctionLike(c)) walk(c) })
  }
  walk(fn.body)
  return hit
}

/**
 * Same-file top-level helpers whose call returns a Promise: `async` or a `Promise` return type, read off
 * the declaration the scanner already parses. A const initializer is read as the function it wraps
 * (`cache(async () => …)`, `withRateLimit('k', async () => …)`); one with no function in it that the
 * scanner can see fails closed (treated as async). An un-annotated, non-async function that RETURNS a call to
 * an async gate or to an async helper is async too (#1738), computed to a fixpoint so a chain
 * `a → b → requireAdmin()` is caught whichever order it is declared in. The credit edge into such a
 * helper is kept only for a propagated call (see ownBodyText).
 */
function asyncHelperNames(src, sf) {
  const out = new Set()
  const promiseTyped = (fn) => Boolean(fn.type && /^Promise\b/.test(fn.type.getText(sf)))
  const candidates = [] // un-annotated sync functions: [name, function node]
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st)) {
      if (!st.name || !st.body) continue
      if (isAsyncFn(st) || promiseTyped(st)) out.add(st.name.text)
      else candidates.push([st.name.text, st])
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer || !FUNCTION_SHAPED.test(src.slice(d.initializer.getStart(sf), d.initializer.end))) continue
        // Fail closed: an unsupported initializer shape (R5, R6), no visible function, or a handler that is async /
        // Promise-typed makes the helper async.
        const plan = chainPlan(d.initializer, helperDeclNames(src, sf))
        const fn = plan.handler && (ts.isArrowFunction(plan.handler) || ts.isFunctionExpression(plan.handler)) ? plan.handler : null
        if (!plan.ok || !fn || isAsyncFn(fn) || promiseTyped(fn)) out.add(d.name.text)
        else candidates.push([d.name.text, fn])
      }
    }
  }
  for (let grew = true; grew;) {
    grew = false
    const names = new Set([...asyncGateLocalNames(src), ...out])
    for (const [name, fn] of candidates) {
      if (!out.has(name) && returnsCallTo(fn, names)) { out.add(name); grew = true }
    }
  }
  return out
}

/**
 * Does the identifier `node` stand where a call's callee is (`f()`, `(f)()`, `f!()`, `obj.f()`)? Its
 * promise is then handled by the call rule (gatePromisePropagates), not the by-reference rule.
 */
function isCalleeName(node) {
  let n = node
  if (n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) n = n.parent
  n = wrapperTop(n)
  return Boolean(n.parent) && ts.isCallExpression(n.parent) && n.parent.expression === n
}

/**
 * Does a same-file helper handed over BY REFERENCE (an identifier that is not a callee) still run to completion
 * before the handler goes on? An ALLOW-LIST (#1738), for ASYNC and SYNC helpers alike: the reference earns its
 * credit edge only
 *   (a) as an argument of the wrapper call that is the declaration's own initializer `root`, and only when
 *       that initializer holds NO inline function (`export const save = withRateLimit(null, _save)`): a
 *       reference beside an inline handler is something the wrapper may never invoke (R2-F2);
 *   (b) as the first argument of a mapper under an awaited `Promise.all` (`await Promise.all(ids.map(check))`), or
 *   (c) for a SYNC helper only, as the first argument of a sync iterator / mapper method, which runs it inline
 *       and to completion (`SECTIONS.some(canSee)`, `ids.forEach(check)`) (R2-F1).
 * Parentheses, `as`, `satisfies` and `!` around it are looked through first. Every other position is a
 * reference that may never run (`setTimeout(check)`, `after(check)`, `const later = check`, a thisArg, a
 * `.then` rejection slot, …) and earns nothing.
 */
function referenceEarnsCredit(node, root, sync = false) {
  const arg = wrapperTop(node)
  const call = arg.parent
  if (!call || !ts.isCallExpression(call) || !call.arguments.includes(arg)) return false
  if (wrapperTop(call) === root) return !holdsInlineFunction(root)
  if (!ts.isPropertyAccessExpression(call.expression) || call.arguments[0] !== arg) return false
  const method = call.expression.name.text
  if (sync && (SYNC_ITERATORS.has(method) || MAPPERS.has(method))) return true
  return MAPPERS.has(method) && inAwaitedPromiseAll(call)
}

/**
 * Does the subtree of `node` hold an inline function / class (an arrow, function expression, method …)
 * ANYWHERE, conditional branches and `await` included? Wider than wrappedFunctions on purpose: a reference
 * is the handler only when nothing inline sits in the same initializer (R3-F1).
 */
function holdsInlineFunction(node) {
  if (isScopeNode(node)) return true
  let hit = false
  ts.forEachChild(node, (c) => { if (!hit && holdsInlineFunction(c)) hit = true })
  return hit
}

/** Names of the top-level function-shaped declarations (what asyncHelperNames and declarations() read), async or not. */
function helperDeclNames(src, sf) {
  const out = new Set()
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st)) { if (st.name && st.body) out.add(st.name.text) }
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && FUNCTION_SHAPED.test(src.slice(d.initializer.getStart(sf), d.initializer.end))) out.add(d.name.text)
      }
    }
  }
  return out
}

/**
 * The local names under which this file calls a gate that may earn the `.catch(() => null)` credit
 * (see catchNullGateCredit): an ASYNC gate that is not a VERDICT gate and not a route-only enforcing
 * wrapper, by its own name or an import alias of it. A same-file helper of that name does not qualify.
 */
function catchNullGateNames(src, helpers) {
  const eligible = (g) => ASYNC_GATES.has(g) && !Object.hasOwn(VERDICT_GATES, g) && !ROUTE_ONLY_ENFORCING_GATES.includes(g)
  const aliases = importAliases(src)
  const out = new Set()
  for (const g of ASYNC_GATES) if (!aliases.has(g) && eligible(g)) out.add(g)
  for (const [local, orig] of aliases) if (eligible(orig)) out.add(local)
  for (const h of helpers) out.delete(h)
  return out
}

/** Strip parentheses (only) off an expression. */
function unwrapParens(e) {
  while (e && ts.isParenthesizedExpression(e)) e = e.expression
  return e
}

/**
 * Is `e` (parentheses looked through) the literal `null` or `false`? Never the identifier `undefined`: it is an
 * ordinary binding that a handler parameter or function-expression name can shadow (`.catch(undefined => undefined)`
 * returns the caught, truthy Error), while the `null` / `false` keywords cannot be shadowed.
 */
function isNullishLiteral(e) {
  e = unwrapParens(e)
  return Boolean(e) && (e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.FalseKeyword)
}

/** Is `h` an arrow / function expression whose whole result is the literal null or false? */
function isNullHandler(h) {
  if (!h || !(ts.isArrowFunction(h) || ts.isFunctionExpression(h)) || h.asteriskToken) return false
  if (!ts.isBlock(h.body)) return isNullishLiteral(h.body)
  const st = h.body.statements
  return st.length === 1 && ts.isReturnStatement(st[0]) && isNullishLiteral(st[0].expression)
}

/** `!r` (parentheses allowed around it and around `r`) for the identifier named `name`. */
function isNotIdentifier(e, name) {
  e = unwrapParens(e)
  if (!e || !ts.isPrefixUnaryExpression(e) || e.operator !== ts.SyntaxKind.ExclamationToken) return false
  const o = unwrapParens(e.operand)
  return Boolean(o) && ts.isIdentifier(o) && o.text === name
}

/** Is `!name` the whole condition, or one disjunct of a top-level `||` chain (a parenthesised sub-chain is not descended into)? */
function conditionExitsOnNot(cond, name) {
  const top = unwrapParens(cond)
  const disjuncts = (e) => (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.BarBarToken ? [...disjuncts(e.left), ...disjuncts(e.right)] : [e])
  return disjuncts(top).some((d) => isNotIdentifier(d, name))
}

/** Does the subtree hold a break or continue anywhere (nested functions included: fail closed)? */
function holdsJump(node) {
  let hit = false
  const walk = (n) => {
    if (hit) return
    if (ts.isBreakStatement(n) || ts.isContinueStatement(n)) { hit = true; return }
    ts.forEachChild(n, walk)
  }
  walk(node)
  return hit
}

const isExitStatement = (n) => Boolean(n) && (ts.isReturnStatement(n) || ts.isThrowStatement(n))

/**
 * Does the then-branch of a denial `if` leave the handler? A `return` / `throw` statement, or a block whose LAST
 * statement is one and which holds no break / continue anywhere (a `{ break; return }` never reaches the return).
 */
function thenBranchExits(stmt) {
  if (isExitStatement(stmt)) return true
  if (!stmt || !ts.isBlock(stmt) || stmt.statements.length === 0) return false
  return isExitStatement(stmt.statements[stmt.statements.length - 1]) && !holdsJump(stmt)
}

/**
 * #1738 follow-up: does `call`, a direct call of a gate, earn credit although its chain swallows rejections?
 * Only in the exact shape
 *   const r = await G(args).catch(() => null)          // also false, any params, expression or one-return body
 *   if (!r) return …                                    // the VERY NEXT statement of the same list
 * where the swallowed denial becomes a null and the next statement leaves the handler, so the gate still decides.
 * Every part is required (anything else earns nothing, the caller blanks the name):
 *   - `G` is a plain identifier in `names` (catchNullGateNames: an async gate that is NOT a verdict gate, whose
 *     truthy `{ ok: false }` / Response denial `!r` would not catch; never a same-file helper);
 *   - the chain is exactly `G(…).catch(H)`: no other link, `.catch` has ONE argument H, an arrow / function
 *     expression (not a generator) returning only the literal null or false (never the shadowable identifier undefined);
 *   - it is the initializer of a one-declarator `const` with a plain identifier name (parentheses allowed around the
 *     chain and around the `await`), and the declaration is a statement of a block / case clause;
 *   - the next sibling statement is an `if` whose condition is `!r` or a top-level `||` chain with a `!r` disjunct,
 *     and whose then-branch is a return / throw, or a block ending in one with no break / continue inside;
 *   - the exit is the handler's own (`inline` false): not inside a callback whose return only leaves the callback.
 */
function catchNullGateCredit(call, names, inline) {
  if (inline) return false
  const callee = call.expression
  if (!ts.isIdentifier(callee) || !names.has(callee.text)) return false
  const access = call.parent
  if (!access || !ts.isPropertyAccessExpression(access) || access.expression !== call || access.questionDotToken || access.name.text !== 'catch') return false
  const chain = access.parent
  if (!chain || !ts.isCallExpression(chain) || chain.expression !== access || chain.questionDotToken || chain.arguments.length !== 1) return false
  if (chain.typeArguments?.length || !isNullHandler(chain.arguments[0])) return false
  let up = chain.parent
  while (up && ts.isParenthesizedExpression(up)) up = up.parent
  if (!up || !ts.isAwaitExpression(up)) return false
  let top = up
  up = up.parent
  while (up && ts.isParenthesizedExpression(up)) { top = up; up = up.parent }
  const decl = up
  if (!decl || !ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name) || decl.initializer !== top) return false
  const list = decl.parent
  if (!ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const) || list.declarations.length !== 1) return false
  const stmt = list.parent
  if (!stmt || !ts.isVariableStatement(stmt)) return false
  const siblings = ts.isBlock(stmt.parent) ? stmt.parent.statements : ts.isCaseClause(stmt.parent) || ts.isDefaultClause(stmt.parent) ? stmt.parent.statements : null
  if (!siblings) return false
  const next = siblings[siblings.indexOf(stmt) + 1]
  if (!next || !ts.isIfStatement(next)) return false
  return conditionExitsOnNot(next.expression, decl.name.text) && thenBranchExits(next.thenStatement)
}

function ownBodyText(src, root, start, end, asyncGates = asyncGateLocalNames(src), helpers = new Set(), catchNullCredit = false) {
  // The one function the wrapper hands the call to: a sibling function argument of the same root call is
  // not the handler and is blanked as nested (R2-F2). Credit comes only from the root-to-handler chain
  // (chainPlan, R6): an unsupported initializer shape is blanked whole, a supported one keeps just the chain.
  const plan = ts.isBlock(root) ? null : chainPlan(root, helpers)
  const ambiguous = Boolean(plan) && !plan.ok
  const entryFns = plan?.handler && isScopeNode(plan.handler) ? [plan.handler] : []
  const catchNullGates = catchNullCredit ? catchNullGateNames(src, helpers) : new Set()
  const out = src.slice(start, end).split('')
  const blank = (a, b) => {
    for (let k = Math.max(a, start); k < Math.min(b, end); k++) if (out[k - start] !== '\n') out[k - start] = ' '
  }
  // `inline`: node is inside an inline callback's OWN body (no function scope between), where a
  // `return` only leaves the callback. Its keyword is overwritten with `break ` (same 6 chars, so
  // offsets hold), NOT spaces: spaces would turn `if (d) { return d; throw d; }` into
  // `if (d) { d; throw d; }`, which isPlainDenialBlock accepts as a denial acted on, though the
  // callback's return lets the handler carry on. `break` is a non-exit control word (CONTROL_WORD
  // rejects it, EXIT_START does not match it), so the block is no longer a plain denial.
  const visit = (node, entry, inline = false) => {
    if (inline && ts.isReturnStatement(node)) {
      const at = node.getStart(root.getSourceFile())
      const marker = 'break '
      for (let k = Math.max(at, start); k < Math.min(at + marker.length, end); k++) out[k - start] = marker[k - at]
    }
    // #1690: a call to an async gate whose promise is not propagated runs unawaited; its name is blanked, so
    // the credit scan never sees it (offset-preserving, like every other blanking here).
    // R2-F1: the same reference rule covers every same-file helper, sync ones included.
    if (ts.isIdentifier(node) && (asyncGates.has(node.text) || helpers.has(node.text)) && !isCalleeName(node) &&
      !referenceEarnsCredit(node, root, !asyncGates.has(node.text))) {
      blank(node.getStart(root.getSourceFile()), node.end)
    }
    if (ts.isCallExpression(node)) {
      const target = unwrapExpr(node.expression)
      const callee = ts.isPropertyAccessExpression(target) ? target.name : target
      if (ts.isIdentifier(callee) && asyncGates.has(callee.text) && !gatePromisePropagates(node) && !catchNullGateCredit(node, catchNullGates, inline)) {
        blank(callee.getStart(root.getSourceFile()), callee.end)
      }
    }
    if (isScopeNode(node)) {
      // With a wrapped handler chosen, ANY other function reached as an entry (a sibling argument, a
      // conditional branch or an awaited IIFE beside it) is nested, not the handler (R2-F2, R3-B1).
      const stray = (ambiguous || (entryFns.length > 0 && !entryFns.includes(node))) && !(node.parent && runsInline(node.parent, node))
      if (!entry || stray || ts.isClassDeclaration(node) || ts.isClassExpression(node) || !('body' in node) || !node.body) {
        blank(node.getStart(root.getSourceFile()), node.end)
        return
      }
      visit(node.body, false, inline)
      // The wrapped handler's own signature (parameters, return type) is not body text to scan.
      blank(node.getStart(root.getSourceFile()), node.body.getStart(root.getSourceFile()))
      // Separate the handler body from whatever the signature's blanked text joined it to (R7-B1).
      const bodyAt = node.body.getStart(root.getSourceFile())
      if (entryFns.includes(node) && bodyAt - 1 >= start && out[bodyAt - 1 - start] === ' ') out[bodyAt - 1 - start] = ';'
      return
    }
    const passes = ts.isCallExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node) ||
      ts.isConditionalExpression(node) || ts.isTypeAssertionExpression(node)
    ts.forEachChild(node, (c) => {
      const kept = runsInline(node, c)
      visit(c, (entry && passes) || kept, kept || (inline && !isScopeNode(c)))
    })
  }
  visit(root, true)
  if (plan) {
    const kept = plan.ranges
    const isKept = (k) => kept.some(([a, b]) => k >= a && k < b)
    for (let k = start; k < end; k++) {
      if (out[k - start] !== '\n' && !isKept(k)) out[k - start] = ' '
    }
    // A hard separator on each side of every kept range, so no kept text can join a neighbour into `name (` (R7-B1).
    for (const [a, b] of kept) {
      for (const k of [a - 1, b]) if (k >= start && k < end && !isKept(k) && out[k - start] === ' ') out[k - start] = ';'
    }
  }
  return out.join('')
}

/**
 * Every function-shaped TOP-LEVEL declaration in the file, exported or not, with its
 * body. The non-exported ones are the local helpers the call graph walks into —
 * post-inspections wraps its checks in a local `gate()`, and several action
 * files funnel every export through one `assertCan…()`.
 *
 * `const` declarations take their whole INITIALIZER as the body rather than an
 * arrow body, so a wrapped action — `export const x = withRateLimit('k', async
 * () => {…})` — is still read correctly.
 *
 * The returned Map also carries `dupes` (names declared more than once at the top level — the
 * caller must treat the file as unreadable) and `nested` (every name bound deeper than the top
 * level: not declarations the call graph can reach, but they still SHADOW a gate or a same-file
 * helper of the same name, see shadowsGate()).
 */
function declarations(src, sf) {
  // The handler's own statements with the catch-null credit on (see catchNullGateCredit); ownBody is the same
  // text without it, which is what every same-file helper edge reads.
  const ownBodyEntryText = (...args) => ownBodyText(...args, true)
  // Names whose call returns a Promise: the async gates (+ import aliases) and the async same-file helpers.
  const asyncGates = new Set([...asyncGateLocalNames(src), ...asyncHelperNames(src, sf)])
  const helpers = helperDeclNames(src, sf)
  const decls = new Map()
  const dupes = new Set()
  const nested = new Set()
  const add = (d) => {
    if (decls.has(d.name)) dupes.add(d.name)
    else decls.set(d.name, d)
  }
  const lets = ts.NodeFlags.Let | ts.NodeFlags.Const

  // Pass 1 — functions. A generator is not a server action shape the guard reads: it stays out of
  // the map, so an exported one is reported by the AST belt instead.
  for (const st of sf.statements) {
    if (!ts.isFunctionDeclaration(st) || !st.name || !st.body || st.asteriskToken) continue
    const declAt = st.getStart(sf)
    const bodyAt = st.body.getStart(sf)
    add({
      name: st.name.text,
      isExport: hasModifier(st, ts.SyntaxKind.ExportKeyword),
      declAt,
      body: src.slice(bodyAt, st.body.end),
      ownBody: ownBodyText(src, st.body, bodyAt, st.body.end, asyncGates, helpers),
      ownBodyEntry: ownBodyEntryText(src, st.body, bodyAt, st.body.end, asyncGates, helpers),
      sig: src.slice(declAt, bodyAt),
      aliasOf: null,
    })
  }

  // Pass 2 — `const`/`let` declarators with a function-shaped initializer. A plain `const X = 5` is not
  // an action. The exception is an exported ALIAS of a same-file function — `export const old = renamed`
  // is still a server endpoint, judged as the function it names (resolved below, once every declaration
  // is known).
  const aliases = []
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st) || !(st.declarationList.flags & lets)) continue
    const isExport = hasModifier(st, ts.SyntaxKind.ExportKeyword)
    const stAt = st.getStart(sf)
    st.declarationList.declarations.forEach((d, i) => {
      if (!ts.isIdentifier(d.name) || !d.initializer) return
      const initAt = d.initializer.getStart(sf)
      const body = src.slice(initAt, d.initializer.end)
      // A later declarator's signature starts at the declarator, not at the statement.
      const declAt = i === 0 ? stAt : d.getStart(sf)
      const sig = src.slice(declAt, initAt)
      if (!FUNCTION_SHAPED.test(body)) {
        if (isExport && ts.isIdentifier(d.initializer)) aliases.push({ name: d.name.text, ident: d.initializer.text, declAt: stAt, sig })
        return
      }
      add({ name: d.name.text, isExport, declAt: stAt, body, ownBody: ownBodyText(src, d.initializer, initAt, d.initializer.end, asyncGates, helpers), ownBodyEntry: ownBodyEntryText(src, d.initializer, initAt, d.initializer.end, asyncGates, helpers), sig, aliasOf: null })
    })
  }
  for (const a of aliases) {
    if (a.ident !== a.name && decls.has(a.ident)) add({ name: a.name, isExport: true, declAt: a.declAt, body: '', ownBody: '', ownBodyEntry: '', sig: a.sig, aliasOf: a.ident })
  }

  // `export { a, b as c }` — no 'use server' module uses this form today (every
  // action is declared `export async function`), but a guard whose selection
  // rule can be sidestepped by a stylistic choice is not a guard. A declaration
  // named in a LOCAL export list is promoted to exported (a `from` re-export names
  // another module's binding, and a type-only list names no value).
  for (const st of sf.statements) {
    if (!ts.isExportDeclaration(st) || st.isTypeOnly || st.moduleSpecifier || !st.exportClause || !ts.isNamedExports(st.exportClause)) continue
    for (const el of st.exportClause.elements) {
      if (el.isTypeOnly) continue
      const decl = decls.get((el.propertyName ?? el.name).text)
      if (decl) decl.isExport = true
    }
  }

  // R10-F3: EVERY identifier bound below the top level, whatever its shape — parameters (defaults and
  // destructuring included), any variable declaration with or without an initializer, binding
  // patterns, function / class / enum / namespace declarations and expression names, catch variables.
  // `nested` only ever SUBTRACTS credit (see shadowsGate), so recording too much can only turn a
  // pass into a finding. A declaration is top-level only when its statement is a direct child of sf.
  const visit = (node) => {
    if (ts.isParameter(node)) boundNames(node.name, nested)
    else if (ts.isVariableDeclaration(node)) {
      const list = node.parent
      const topLevel = ts.isVariableDeclarationList(list) && ts.isVariableStatement(list.parent) && list.parent.parent === sf
      if (!topLevel) boundNames(node.name, nested)
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)) && node.name && ts.isIdentifier(node.name)) {
      if (node.parent !== sf) nested.add(node.name.text)
    } else if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name) nested.add(node.name.text)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  decls.dupes = dupes
  decls.nested = nested
  return decls
}

const calls = (body, name) => new RegExp(`\\b${name}\\s*\\(`).test(body)

/**
 * `import { requireAdmin as ensureAdmin } from '@/lib/auth'` -> local name ->
 * imported name. The call site spells the LOCAL name, which is in no vocabulary
 * list, so an aliased gate read as no gate at all.
 *
 * A namespace import needs nothing: `authz.requireAdmin(` still contains the
 * gate name at a word boundary, so `calls()` already sees it (pinned in the
 * test so nobody "simplifies" that away).
 */
function importAliases(src) {
  const out = new Map()
  for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from/g)) {
    for (const part of m[1].split(',')) {
      const [orig, local] = part.trim().split(/\s+as\s+/)
      if (orig && local) out.set(local.trim(), orig.trim())
    }
  }
  return out
}

/**
 * Does the file bind `name` itself — at the top level, or anywhere below it? Used ONLY where a
 * name CREDITS a gate: the guard cannot resolve bindings lexically, so any binding of the name
 * removes the credit (a false finding, never a false pass). Lookups that SKIP a hazard check must
 * not use this; they read top-level declarations only.
 */
const shadowsGate = (decls, name) => decls.has(name) || Boolean(decls.nested?.has(name))

/**
 * Every LOCAL name that reaches `imported` in this file — its own name unless
 * that name is itself an alias of something else, plus any alias bound to it.
 *
 * Names that a same-file DECLARATION shadows are dropped: `calls()` is a name
 * test, so a local `async function requireAdmin() {}` that authorizes nothing
 * satisfied the gate for every export that called it. That is the one shape in
 * this guard that lets a genuinely ungated action through, so the name proves
 * nothing on its own and the closure walk into that declaration decides.
 */
function localNamesFor(imported, aliases, decls) {
  const out = []
  if (!aliases.has(imported)) out.push(imported)
  for (const [local, orig] of aliases) if (orig === imported) out.push(local)
  return out.filter((n) => !shadowsGate(decls, n))
}

/**
 * A same-file edge is any MENTION of the other declaration, not just a call.
 * The repo's rate-limit wrapper hands the implementation over by reference —
 *
 *   export const justifyViolation = withRateLimit(null, _justifyViolation)
 *
 * — so `_justifyViolation(` never appears anywhere, and requiring a call here
 * made every action written that way look ungated. Gate names themselves still
 * require a call: a gate passed by reference is not a gate that ran.
 */
const mentions = (body, name) => new RegExp(`\\b${name}\\b`).test(body)

/**
 * Does this body write rows? Only real data mutations count — `revalidatePath`
 * deliberately does NOT, because a cache-bust action mutates nothing and its
 * correct remedy is the READ axis. `slot-linking-actions.ts:revalidateManpowerPaths`
 * is the live example, and its own comment says so ("Read-shaped (it mutates no
 * rows)"). `.rpc(` is excluded for the same reason in reverse: most RPCs here
 * are readers, so it would misfile reads as writes.
 */
const MUTATION_RE = /\.(insert|update|upsert|delete|upload)\s*\(/

/**
 * Verbs that name a reader. Used ONLY to separate "no mutation seen, and it is
 * named like a reader" from "no mutation seen, but the name says nothing" —
 * because the closure walk stops at the file boundary, so an action that writes
 * exclusively through an IMPORTED helper shows no mutation marker. That case
 * has to stay `unclear` rather than be asserted read-only.
 */
const READ_VERB_RE =
  /^(get|list|load|fetch|search|find|count|export|preview|resolve|read|is|has|can|should)[A-Z0-9_]|^(covered|active)[A-Z0-9_]/

/**
 * Does this body — plus everything it calls that is declared in the same file —
 * reach a real gate? Returns { gated, via, weak, gates }.
 *
 * The whole closure is walked even after a gate is found, rather than returning
 * on the first hit. Tier 1 only needs "is there one"; the advisory tier below
 * needs to know whether a CLASSIFICATION gate is among them, and the classic
 * shape of that miss is `requireAdmin()` on line 1 with nothing else — which a
 * first-hit return reports as `via: 'requireAdmin'` and never looks past.
 */
function resolveAuthz(decls, entry, aliases = new Map(), ctx = {}) {
  const isRoute = ctx.kind === 'route'
  const seen = new Set()
  const seenCredit = new Set()
  const weak = new Set()
  const gates = new Set()
  const ignored = new Set() // returned-verdict calls whose denial is not acted on (routes)
  const closure = []
  // R11-B1: an entry is { name, credit }. A same-file helper whose name is also bound below the top level
  // may be that binding, so it earns NO credit (no gate, admin assert or verdict helper), but its body
  // still feeds every HAZARD check (service role, mutation, dynamic import, import-level closure), and
  // so do its callees. Over-collecting a hazard can only turn a pass into a finding.
  const stack = [{ name: entry, credit: true }]
  // Collected across the WHOLE closure, because deciding whether
  // requireSectionEdit is sufficient needs to know what else the action does —
  // the isAdmin assert is often a line or two away.
  let classificationOnly = false
  let adminAsserted = false
  let serviceRole = false
  let mutates = false
  let dynamicImport = false
  let via = null

  const gateList = isRoute ? GATE_VOCABULARY : REAL_GATES

  while (stack.length) {
    const { name, credit } = stack.pop()
    // A credited visit still runs after a hazard-only one (it collects the gates too); the reverse is a repeat.
    if (credit ? seenCredit.has(name) : seen.has(name)) continue
    seen.add(name)
    if (credit) seenCredit.add(name)
    const decl = decls.get(name)
    if (!decl) continue
    // Hazards read the WHOLE body (a closure's service-role read or mutation still counts); credit
    // reads only the handler's own statements (#1667, see ownBodyText()).
    const fullBody = decl.body
    // The catch-null credit (catchNullGateCredit) is read only off the entry's own statements: reached as a
    // helper, its `if (!r) return` would leave the helper and let the caller go on.
    const body = name === entry ? decl.ownBodyEntry : decl.ownBody
    closure.push(fullBody)

    if (SERVICE_ROLE_CLIENT.test(fullBody)) serviceRole = true
    if (isRoute && /\bimport\s*\(/.test(fullBody)) dynamicImport = true
    if (MUTATION_RE.test(fullBody)) mutates = true
    if (!credit) {
      for (const other of decls.keys()) {
        if (other !== name && !seen.has(other) && mentions(fullBody, other)) stack.push({ name: other, credit: false })
      }
      continue
    }

    const accessNames = localNamesFor('getAdminAccess', aliases, decls)
    if (ADMIN_ASSERT.test(body)) adminAsserted = true
    // Named like a gate? Then prove it decides something. Reached only through
    // the closure walk, because the call site no longer counts the name.
    if (REAL_GATE_SET.has(name) && LOCAL_ROLE_TEST.test(body)) {
      gates.add(`${name} (local role test)`)
      via ??= `${name} (local role test)`
    }
    // `mutates` is collected over the WHOLE closure (above, before the credit split): the export is
    // often a thin wrapper and the `.update()` lives in a same-file helper two hops down.

    for (const gate of gateList) {
      const names = localNamesFor(gate, aliases, decls)
      if (!names.some((n) => calls(body, n))) continue
      // A route must ACT on a returned verdict; the call alone is not a gate.
      const row = isRoute ? VERDICT_GATES[gate] : null
      if (row && verdictCalls(body, names, row).acted === 0) {
        ignored.add(gate)
        continue
      }
      gates.add(gate)
      if (CLASSIFICATION_ONLY_GATES.has(gate)) {
        classificationOnly = true
        via ??= gate
        continue
      }
      via ??= gate
    }
    // getAdminAccess() is a gate only when a privilege field is read off it.
    if (accessNames.some((n) => calls(body, n))) {
      if (ACCESS_ROLE_READ.test(body) || destructuredPrivilegeRead(body, accessNames, ROLE_FIELDS)) {
        gates.add('getAdminAccess + privilege read')
        via ??= 'getAdminAccess + privilege read'
      } else if (ACCESS_CLASSIFICATION_READ.test(body) || destructuredPrivilegeRead(body, accessNames, CLASSIFICATION_FIELDS)) {
        gates.add('getAdminAccess + classification read')
        via ??= 'getAdminAccess + classification read'
      } else {
        weak.add('getAdminAccess')
      }
    }
    for (const w of AUTHN_ONLY) if (calls(fullBody, w)) weak.add(w)

    // Walk into same-file callees (and referenced implementations — see mentions()).
    for (const other of decls.keys()) {
      if (other === name) continue
      // Mentioned only inside a nested closure: its hazards still count, it earns no credit (#1667).
      if (!mentions(body, other)) {
        if (mentions(fullBody, other) && !seen.has(other)) stack.push({ name: other, credit: false })
        continue
      }
      // F3: a same-file helper that RETURNS a denial passes the gates it holds on to its
      // caller only when the caller acts on that denial. Checked BEFORE the nested-binding
      // short-circuit: `ignored` is finding-side only, so a name bound elsewhere (an unrelated
      // function's parameter) must not hide an ignored verdict (#1674).
      const helperRow = isRoute ? ctx.verdictHelpers?.get(other) : null
      const verdict = helperRow ? verdictCalls(body, [other], helperRow) : null
      if (verdict && verdict.acted === 0 && verdict.total > 0 && !seenCredit.has(other)) ignored.add(other)
      // A name also bound below the top level may be that binding, not this declaration: no edge
      // (the credit-side rule — see shadowsGate()).
      if (decls.nested?.has(other)) {
        if (!seen.has(other)) stack.push({ name: other, credit: false })
        continue
      }
      if (seenCredit.has(other)) continue
      if (verdict) {
        if (verdict.acted > 0) stack.push({ name: other, credit: true })
        continue
      }
      stack.push({ name: other, credit: true })
    }
  }

  // A `const denied = H(…)` is itself a function-shaped declaration the walk enters, where the
  // bare call looks unacted; a gate that WAS acted on somewhere in the closure is not "ignored".
  const flags = { mutates, verdictIgnored: [...ignored].filter((g) => !gates.has(g)), dynamicImport }
  // A gate other than the classification-only one is what proves a role.
  const strong = [...gates].filter((g) => !CLASSIFICATION_ONLY_GATES.has(g))
  // Section-view gates alone, in front of a service-role read: the gate admits a
  // classified non-admin and nothing below it re-checks the role. The read may sit
  // one import away (F2), in a loader the handler calls.
  if (strong.length && !adminAsserted && strong.every((g) => CLASSIFICATION_AXIS_GATES.has(g))) {
    const imp = serviceRole ? { via: [], unresolvable: [] } : importLevelServiceRole(closure, decls, ctx)
    if (serviceRole || imp.via.length) {
      return {
        gated: false, via: strong[0], weak: [...weak], gates: [...gates], ...flags,
        sectionOnlyServiceRole: true, serviceRoleImports: serviceRole ? [] : imp.via,
      }
    }
    if (imp.unresolvable.length) {
      return {
        gated: false, via: strong[0], weak: [...weak], gates: [...gates], ...flags,
        unresolvableImports: imp.unresolvable,
      }
    }
  }
  if (strong.length) {
    return { gated: true, via: strong[0], weak: [...weak], gates: [...gates], ...flags }
  }
  if (classificationOnly) {
    return adminAsserted
      ? { gated: true, via: `${via} + isAdmin assert`, weak: [...weak], gates: [...gates], ...flags }
      : { gated: false, via, weak: [...weak], classificationOnly: true, gates: [...gates], ...flags }
  }
  return { gated: false, via: null, weak: [...weak], gates: [], ...flags }
}

/**
 * Which axis an advisory finding should be remedied on.
 *
 *   write   — a row mutation is visible in the closure. Pair the role gate with
 *             requireSectionEdit / requireAdminSectionEdit.
 *   read    — no mutation anywhere in the closure AND named like a reader. The
 *             remedy is the VIEW axis (getAdminAccess + canViewSection); adding
 *             an EDIT gate to a read-only action is wrong, and it is what this
 *             tier used to tell you to do.
 *   unclear — no mutation visible, but the name does not settle it. The walk
 *             stops at the file boundary, so a write done entirely through an
 *             imported helper lands here. Look before you gate.
 */
export function axisFor(name, mutates) {
  if (mutates) return 'write'
  return READ_VERB_RE.test(name) ? 'read' : 'unclear'
}

// ---------------------------------------------------------------------------
// File selection
// ---------------------------------------------------------------------------

function walk(dir, out = []) {
  let ents
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of ents) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name !== 'node_modules' && e.name !== '.next') walk(p, out)
    } else if (/\.tsx?$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name)) {
      out.push(p)
    }
  }
  return out
}

/**
 * Module-level `'use server'` — the directive must be the first statement, so a
 * leading licence/doc comment is allowed but nothing else is. An INLINE
 * `'use server'` inside a function body is a closure over already-authorized
 * render-time data and is not a separately-addressable export, so it is out of
 * scope here.
 */
function isServerActionModule(raw, scrubbed) {
  const head = scrubbed.replace(/^\s+/, '')
  const idx = scrubbed.search(/\S/)
  if (idx === -1) return false
  // scrub() blanked the string contents but kept the quotes, so the directive
  // reads as `''` / `""` after scrubbing — match against the raw text at the
  // same offset instead.
  return /^(['"])use server\1\s*;?/.test(raw.slice(idx))
}

// 🚨 Defect found while auditing negative coverage (see the tap-target guard's
// sibling bug): `(\S.*?)` on its own does not exclude the comment's own
// terminator. For a bare `/* authz-ok: */` — no reason at all — the first
// non-space character after the colon IS the `*` of `*/`, so the lazy capture
// group backtracks forward, swallows "*/" as if it were the reason, and the
// marker silently opts out an unreviewed export with reason "*/". The
// `(?!\*\/)` lookahead (already used by tap-target-matchers.mjs's OPT_OUT for
// the exact same shape) rules out starting the capture on the terminator.
const OPT_OUT = /(?:\/\/|\/\*|\*)[ \t]*authz-ok:[ \t]*(?!\*\/)(\S.*?)[ \t]*(?:\*\/)?$/

/**
 * The `authz-ok:` marker on, or in the comment block immediately above, this
 * line — returning the REASON, which is mandatory.
 *
 * There is deliberately no central allowlist file. The rate-limit ratchet has
 * one and PR #835 found it had rotted to 151 entries, every one justified as
 * "grandfathered, whittle down later" — a list nobody reads next to code nobody
 * re-reads. A marker cannot rot the same way: it moves with the function, and
 * anyone editing the action sees the claim they are inheriting. `--list` prints
 * every marker in one place, so the audit view survives.
 */
function optOutReason(rawLines, lineNo) {
  const own = OPT_OUT.exec(rawLines[lineNo - 1] ?? '')
  if (own) return own[1]
  for (let i = lineNo - 2; i >= 0; i--) {
    const t = (rawLines[i] ?? '').trim()
    if (t === '') continue
    const m = OPT_OUT.exec(t)
    if (m) return m[1]
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.endsWith('*/')) continue
    return null
  }
  return null
}

// ---------------------------------------------------------------------------
// TIER 2 (ADVISORY) — role-gated, but blind to the classification axis.
//
// Tier 1 asks "does anything authorize this at all". An action whose first line
// is `await requireAdmin()` answers yes and is never looked at again — and that
// is exactly the hole. `requireAdmin()` proves admin-TIER; it says nothing about
// WHICH admin. An accounting admin holding a `write` restriction on
// human-resources is still `isAdmin`, so `requireAdmin()` waves them through to
// a write the matrix says they may not make.
//
// Four HR employee writes shipped in that state — createEmployee /
// updateEmployee / deleteEmployee / upsertSupervisorProfile, all under
// /dashboard/admin/human-resources, all `requireAdmin()`-only, all reported
// clean by tier 1. The pairing they needed is the one lib/employees/reclassify.ts
// already used: the role gate AND `requireSectionEdit(<key>)`.
//
// WHY ADVISORY. On arrival this matches a backlog measured in dozens across
// every section. The `--strict` history on tier 1 is the argument: a rule
// switched on over a backlog that size teaches people to route around the guard
// rather than fix anything. It prints, it does not fail, and it comes with a
// per-finding count so the trend is visible. Promote it once the count reaches
// zero — the same way the classification-only rule was promoted in PR #887,
// with the backlog cleared first and the lenient tier deleted rather than left
// switched off.
//
// WHY THE KEY IS THE CALLING PAGE'S SECTION, NOT THE TABLE'S. The classification
// axis gates SECTIONS of the admin UI, not tables. `deleteEmployee` writes
// `employees`, but it is reachable only from the HR employee editor, so the key
// is `human-resources` — not some notional "employees" section. This is why the
// advisory keys on the FILE PATH: a co-located action file is the best available
// proxy for the page that calls it, and it is exactly how sectionKeyForPath
// resolves the page's own view gate. PR #890 recorded the corollary: reclassify
// actions carrying different keys in different files were CORRECT, because the
// key tracks the calling page. Do not "fix" a key to match the table.
// ---------------------------------------------------------------------------

/**
 * Gates that consult the classification axis (or something strictly stronger,
 * like super-admin). Reaching any one of these means the action is not blind to
 * WHICH admin is calling, which is all this tier asks.
 */
const CLASSIFICATION_GATES = new Set([
  'requireSectionEdit',
  'requireSectionView',
  'assertSectionView',
  'passesSectionView',
  'requireAdminSectionEdit',
  'requireAdminSection',
  'canViewSection',
  'canEditSection',
  'requireSettingsEdit',
  'requireSettingsEditAction',
  'canEditSettings',
  'requireSuperAdmin',
  'requireSuperAdminAction',
  'requireDocumentEdit',
  'canViewDiscipline',
  'canEditDiscipline',
  'requireDisciplineViewer',
  'requireDisciplineEditor',
  'canSeeClassification',
  'isManagerOf',
  'getAdminAccess + privilege read',
  'getAdminAccess + classification read',
  // lib/reports/edit-gates.ts — both end in requireSectionEdit('reports-sa').
  'assertCanEditCi',
  'assertCanEditUir',
  // lib/reports/filing-gates.ts — the gates that end in requireSectionEdit /
  // requireAdminSectionEdit / requireDisciplineEditor.
  'gateIasSave',
  'gateIasIncidentEdit',
  'gateInspectionFiling',
  'gateInspectionEdit',
  'gateDarAdmin',
])

/**
 * The section registry, read out of lib/admin-rbac/sections.ts at runtime
 * rather than copied here. A duplicated prefix list is a list that drifts: a
 * section added to the TS registry would silently stop being advised on, and
 * nothing would fail to say so. Parsing the real file keeps the two in lockstep
 * for free.
 */
export function loadSections() {
  const src = fs.readFileSync(path.join(ROOT, 'lib/admin-rbac/sections.ts'), 'utf8')
  const body = src.slice(src.indexOf('ADMIN_SECTIONS'), src.indexOf('ADMIN_CLASSIFICATIONS'))
  const out = []
  for (const m of body.matchAll(/key:\s*'([^']+)'\s*,\s*urlPrefixes:\s*\[([\s\S]*?)\]/g)) {
    const prefixes = [...m[2].matchAll(/'([^']+)'/g)].map((p) => p[1])
    out.push([m[1], prefixes])
  }
  if (!out.length) throw new Error('check-action-authz: could not parse ADMIN_SECTIONS from sections.ts')
  return out
}

/** Longest-prefix match — the same rule as sectionKeyForPath() in sections.ts. */
export function sectionKeyForPath(sections, pathname) {
  let bestKey = null
  let bestLen = -1
  for (const [key, prefixes] of sections) {
    for (const prefix of prefixes) {
      if ((pathname === prefix || pathname.startsWith(prefix + '/')) && prefix.length > bestLen) {
        bestLen = prefix.length
        bestKey = key
      }
    }
  }
  return bestKey
}

/**
 * The route an action file is co-located with: `app/x/(grp)/y/actions.ts` ->
 * `/x/y`. Route groups are stripped because they do not appear in the URL, and
 * so do not appear in a urlPrefix either. Only `app/` files have a route —
 * `lib/` and `components/` actions are shared across pages and have no single
 * calling section to infer, so this tier says nothing about them.
 */
export function routeForFile(rel) {
  if (!rel.startsWith('app/')) return null
  const dir = path.posix.dirname(rel.slice('app/'.length))
  if (dir === '.') return '/'
  return '/' + dir.split('/').filter((s) => s && !(s.startsWith('(') && s.endsWith(')'))).join('/')
}

/**
 * The advisory findings for one already-analyzed file. Split out of main() so
 * the unit tests can drive the rule directly — the interesting decisions
 * (route -> section, does the closure reach a classification gate, does an
 * authz-ok marker silence it) are all here rather than tangled in the reporting.
 *
 * An `authz-ok:` marker silences this tier too. It is the same claim tier 1
 * takes — "this export's authorization has been looked at and is correct" — and
 * a finding that cannot be marked is a finding people learn to scroll past.
 */
export function advisoryForFile(rel, exports, sections) {
  const route = routeForFile(rel)
  const section = route ? sectionKeyForPath(sections, route) : null
  if (!section) return []
  return exports
    .filter((e) => e.gated && !e.optedOut && !e.gates.some((g) => CLASSIFICATION_GATES.has(g)))
    .map((e) => ({
      file: rel, name: e.name, line: e.line, section, via: e.via,
      axis: axisFor(e.name, e.mutates),
    }))
}

// ---------------------------------------------------------------------------
// The analysis, over one file's text. Exported so the unit tests can drive it
// with synthetic sources instead of the real tree — same arrangement as
// check-wide-scope-filters.mjs / scripts/__tests__/check-wide-scope-filters.test.ts.
// ---------------------------------------------------------------------------

/**
 * The text of a declaration that can carry its return annotation. A `function` declaration's
 * `sig` already runs up to its body; a `const` declaration's `sig` stops at the `=`, so a
 * typed arrow — `const authorize = async (): Promise<Response | null> => {…}` — keeps the
 * annotation in the INITIALIZER HEAD, which is read here (everything before the body) — and
 * only here: a `function` declaration's body is never scanned for a head.
 */
function signatureOf(d) {
  // A `function` declaration's `body` is the `{…}` block itself: its text is not a head.
  if (!/=\s*$/.test(d.sig)) return d.sig
  const open = d.body.indexOf('(')
  let end = -1
  if (open !== -1) {
    const afterParams = matchPair(d.body, open)
    const range = afterParams === -1 ? null : findBody(d.body, afterParams)
    if (range) end = range[0]
  }
  if (end === -1) {
    const arrow = d.body.indexOf('=>')
    end = arrow === -1 ? 0 : arrow
  }
  return `${d.sig} ${d.body.slice(0, end)}`
}

/**
 * Same-file helpers that RETURN a denial instead of throwing (F3), with the verdict row
 * their callers must satisfy. A helper qualifies when either
 *   • its body returns the binding of a verdict gate of ANY family (`return denied` for a
 *     response-or-null gate; `const v = await requireAdminSectionEdit(…); if (!v.ok) return v;
 *     return v` for an `{ ok }` gate), or
 *   • its signature — for a `const` arrow, the initializer head — declares `Response | null` /
 *     `{ ok: … }` (critical-incident's `gateExport(): Promise<Response | null>`).
 * Whether it is a real gate is decided by the closure walk (it must hold one); this only
 * says "its caller has to act on what it returns". Deeper indirection is a stated limit.
 */
function verdictHelpersOf(decls, aliases) {
  const out = new Map()
  for (const d of decls.values()) {
    if (d.isExport && HTTP_METHOD_SET.has(d.name)) continue
    if (VERDICT_GATES[d.name] || ROUTE_ONLY_VERDICT_GATES.includes(d.name)) continue
    const sig = signatureOf(d)
    const async = /\basync\b|\bPromise\s*</.test(sig)
    let denial = null
    for (const [gate, row] of Object.entries(VERDICT_GATES)) {
      for (const n of localNamesFor(gate, aliases, decls)) {
        for (const m of d.body.matchAll(new RegExp(`(?:const|let)\\s+([\\w$]+)\\s*(?::[^=]*?)?=\\s*(?:await\\s+)?(?:[\\w$]+\\s*\\.\\s*)?${escRe(n)}\\s*\\(`, 'g'))) {
          if (new RegExp(`\\breturn\\s+(?:await\\s+)?${escRe(m[1])}(?![\\w$.(\\[])`).test(d.body)) denial ??= row.denial
        }
      }
    }
    if (!denial && /\b(?:Next)?Response\s*\|\s*null\b|\bnull\s*\|\s*(?:Next)?Response\b/.test(sig)) denial = 'response-or-null'
    if (!denial && /\{\s*ok\s*:\s*(?:true|false)\b/.test(sig)) denial = 'ok-field'
    if (denial) out.set(d.name, { async, denial })
  }
  return out
}

/**
 * Every exported HTTP method of a route module, found WITHOUT resolving any body, so a
 * shape the body resolver cannot follow is a finding instead of a silent miss.
 * `entry` is the same-file declaration that has to carry the gate; `problem` says why a
 * method cannot be judged (it is reported unless the export carries an authz-ok marker).
 * `export default` is not a Next route handler and is ignored.
 *
 * Read off the module's top-level statements (R9-B1), the same ones declarations() reads. An
 * ambient `export declare function GET` has no body here and is left to the AST belt.
 */
function routeMethodInventory(sf, src, decls) {
  const out = []
  const push = (method, idx, entry, problem = null, extraIdx = null) => out.push({ method, idx, entry, problem, extraIdx })
  const entryFor = (local) => (decls.has(local) ? local : null)
  for (const st of sf.statements) {
    const idx = st.getStart(sf)

    if (ts.isFunctionDeclaration(st)) {
      if (!hasModifier(st, ts.SyntaxKind.ExportKeyword) || hasModifier(st, ts.SyntaxKind.DefaultKeyword) || hasModifier(st, ts.SyntaxKind.DeclareKeyword)) continue
      if (!st.name || !HTTP_METHOD_SET.has(st.name.text)) continue
      const named = decls.has(st.name.text)
      push(st.name.text, idx, named ? st.name.text : null, named ? null : 'function body could not be located')
      continue
    }

    if (ts.isVariableStatement(st)) {
      if (!hasModifier(st, ts.SyntaxKind.ExportKeyword) || hasModifier(st, ts.SyntaxKind.DeclareKeyword)) continue
      const isVar = !(st.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const))
      // One or more declarators: `export const GET = a, POST = b`.
      for (const d of st.declarationList.declarations) {
        // Destructuring: `export const { GET } = handlers`.
        if (!ts.isIdentifier(d.name)) {
          for (const n of boundNames(d.name)) if (HTTP_METHOD_SET.has(n)) push(n, idx, null, 'destructured export — the handler is not a declaration in this file')
          continue
        }
        const name = d.name.text
        if (!HTTP_METHOD_SET.has(name)) continue
        if (isVar) { push(name, idx, null, '`export var` — not analyzable'); continue }
        const init = d.initializer
        if (init && FUNCTION_SHAPED.test(src.slice(init.getStart(sf), init.end)) && decls.has(name)) push(name, idx, name)
        else if (init && ts.isIdentifier(init)) {
          if (entryFor(init.text)) push(name, idx, init.text)
          else push(name, idx, null, `bound to '${init.text}', which is not declared in this file (an import)`)
        } else push(name, idx, null, 'initializer is not a function the guard can read')
      }
      continue
    }

    if (ts.isExportDeclaration(st)) {
      if (st.isTypeOnly) continue
      const clause = st.exportClause
      if (!clause) { push('*', idx, null, '`export * from` — the exported methods are unknowable'); continue }
      if (ts.isNamespaceExport(clause)) {
        if (HTTP_METHOD_SET.has(clause.name.text)) push(clause.name.text, idx, null, 're-exported from another module')
        continue
      }
      for (const el of clause.elements) {
        if (el.isTypeOnly) continue
        const exported = el.name.text
        const orig = (el.propertyName ?? el.name).text
        if (!HTTP_METHOD_SET.has(exported)) continue
        const at = el.getStart(sf)
        if (st.moduleSpecifier) push(exported, idx, null, 're-exported from another module', at)
        else if (entryFor(orig)) push(exported, idx, orig, null, at)
        else push(exported, idx, null, `exported binding '${orig}' is not declared in this file (an import)`, at)
      }
    }
  }
  return out
}


/**
 * Every name the module EXPORTS, read off the TypeScript syntax tree rather than the text
 * (R8-B2 belt): declarations() and routeMethodInventory() read the same top-level statements
 * but only the shapes they model (a generator, an ambient `declare`, a destructured binding, an
 * `export default <expression>`, `export * from` …); anything else they drop without a trace.
 * This list is everything the compiler says is exported, so analyzeSource can compare the two and
 * fail closed on any gap.
 *
 *   kind 'route'  → exported HTTP-method names (an `export { h as GET }` alias is GET) and `*`
 *                   for `export * from`; `export default` is not a route handler.
 *   kind 'action' → the LOCAL name of each exported function / variable / `export { local as … }`
 *                   binding (declarations() promotes a declaration by its local name), `default`
 *                   for an anonymous default export, and `*` for `export * from`.
 *
 * Types, interfaces, classes and enums are not server entry points and are left out.
 * @returns {{ name: string, line: number }[]}
 */
export function exportedNames(src, fileName, kind = 'action') {
  const sf = ts.createSourceFile(fileName || 'unknown.tsx', src, ts.ScriptTarget.Latest, true, scriptKindFor(fileName))
  const isRoute = kind === 'route'
  const out = []
  const seen = new Set()
  const add = (name, node) => {
    if (isRoute && !HTTP_METHOD_SET.has(name) && name !== '*') return
    if (seen.has(name)) return
    seen.add(name)
    out.push({ name, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 })
  }
  const has = (node, kindOf) => Boolean(node.modifiers?.some((x) => x.kind === kindOf))
  const bound = (nameNode, node) => {
    if (ts.isIdentifier(nameNode)) add(nameNode.text, node)
    else for (const el of nameNode.elements) if (ts.isBindingElement(el)) bound(el.name, node)
  }
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && has(st, ts.SyntaxKind.ExportKeyword)) {
      if (has(st, ts.SyntaxKind.DefaultKeyword)) {
        if (!isRoute) add(st.name?.text ?? 'default', st)
      } else if (st.name) add(st.name.text, st)
    } else if (ts.isVariableStatement(st) && has(st, ts.SyntaxKind.ExportKeyword)) {
      for (const d of st.declarationList.declarations) bound(d.name, st)
    } else if (ts.isExportDeclaration(st)) {
      if (st.isTypeOnly) continue
      const clause = st.exportClause
      if (!clause) add('*', st)
      else if (ts.isNamespaceExport(clause)) add(clause.name.text, st)
      else {
        for (const el of clause.elements) {
          if (el.isTypeOnly) continue
          add(isRoute ? el.name.text : (el.propertyName ?? el.name).text, st)
        }
      }
    } else if (ts.isExportAssignment(st) && !isRoute && !st.isExportEquals) add('default', st)
  }
  return out
}

/** The syntax-tree exports that the text scan did not find. */
export function missingExports(astExports, foundNames) {
  return astExports.filter((x) => !foundNames.has(x.name))
}

/**
 * @param {string} raw
 * @param {{ kind?: 'action' | 'route', file?: string, readModule?: (spec: string, fromFile?: string) => ({ file: string, text: string } | null) }} [opts]
 *   kind 'route' analyses an App Router route module (no 'use server' needed, methods found by
 *   routeMethodInventory); readModule enables the one-import-level service-role rule (F2).
 * @returns {{ isServerModule: boolean, kind: string, exports: any[] }}
 */
export function analyzeSource(raw, opts = {}) {
  const kind = opts.kind ?? 'action'
  const { text: src, clean, sf } = scrubParsed(raw, opts.file)
  const isRoute = kind === 'route'
  if (!isRoute && !isServerActionModule(raw, src)) return { isServerModule: false, kind, exports: [] }
  // The parser rejected the file: the blanking (and so every body the analysis finds) cannot be
  // trusted. Report each export ungated with a reason rather than guess at its gates.
  const NOT_CLEAN = 'the file does not parse cleanly; the guard cannot tokenize it safely'

  const rawLines = raw.split('\n')
  const decls = declarations(src, sf)
  // A top-level name declared twice cannot be told apart by the guard: fail closed, marker or not.
  const dupMsg = decls.dupes.size ? `'${[...decls.dupes][0]}' is declared more than once at the top level, so the guard cannot tell which declaration a call reaches` : null
  const readable = clean && !dupMsg
  const aliases = importAliases(src)
  const ctx = {
    kind,
    file: opts.file,
    readModule: opts.readModule,
    imports: opts.readModule ? importBindings(src, raw) : null,
    verdictHelpers: isRoute ? verdictHelpersOf(decls, aliases) : null,
  }
  const exports = []
  const shape = (name, line, extra) => {
    const { markerLines = [], ...rest } = extra
    // A file that does not parse is never opted out: a marker cannot vouch for what the guard could not read.
    const reason = !readable ? null : optOutReason(rawLines, line) ?? markerLines.map((l) => optOutReason(rawLines, l)).find((x) => x != null) ?? null
    return {
      name, line, gated: false, via: null, weak: [], gates: [], mutates: false,
      classificationOnly: false, sectionOnlyServiceRole: false, verdictIgnored: [],
      serviceRoleImports: [], unresolvableImports: [], unresolvable: null,
      ...rest, optedOut: reason !== null, reason,
    }
  }
  const judge = (name, entry, line, markerLines) => {
    if (!readable) return exports.push(shape(name, line, { markerLines, unresolvable: clean ? dupMsg : NOT_CLEAN }))
    const res = resolveAuthz(decls, entry, aliases, ctx)
    exports.push(shape(name, line, {
      markerLines,
      gated: res.gated, via: res.via, weak: res.weak, gates: res.gates,
      mutates: Boolean(res.mutates),
      classificationOnly: Boolean(res.classificationOnly),
      sectionOnlyServiceRole: Boolean(res.sectionOnlyServiceRole),
      serviceRoleImports: res.serviceRoleImports ?? [],
      unresolvableImports: res.unresolvableImports ?? [],
      verdictIgnored: res.verdictIgnored ?? [],
      ...(isRoute && res.dynamicImport
        ? { gated: false, unresolvable: 'dynamic import() in the handler closure — a delegation the guard cannot follow' }
        : {}),
    }))
  }

  // R8-B2 belt: the syntax tree's list of exports against the names the text scan found. An export
  // the scan could not see is reported unresolvable — the same fail-closed path as an unparseable
  // file — instead of being silently skipped (and so silently "clean").
  const beltCheck = (found) => {
    for (const x of missingExports(exportedNames(raw, opts.file, kind), found)) {
      exports.push(shape(x.name, x.line, {
        unresolvable: `'${x.name}' is exported, but the guard's text scan did not find it (an export shape it cannot read), so its gates were never checked`,
      }))
    }
  }

  if (isRoute) {
    for (const item of routeMethodInventory(sf, src, decls)) {
      const line = lineAt(src, item.idx)
      const markerLines = item.extraIdx != null ? [lineAt(src, item.extraIdx)] : []
      if (item.problem || !readable) exports.push(shape(item.method, line, { markerLines, unresolvable: !clean ? NOT_CLEAN : dupMsg ?? item.problem }))
      else judge(item.method, item.entry, line, markerLines)
    }
    if (clean) beltCheck(new Set(exports.map((e) => e.name)))
    if (!clean && !exports.length) exports.push(shape('(file)', 1, { unresolvable: NOT_CLEAN }))
    return { isServerModule: false, kind, exports }
  }

  const foundActions = new Set()
  for (const decl of decls.values()) {
    if (!decl.isExport) continue
    foundActions.add(decl.name)
    // An alias is the function it names, so that function's authz-ok marker covers it too.
    const target = decl.aliasOf ? decls.get(decl.aliasOf) : null
    judge(decl.name, decl.aliasOf ?? decl.name, lineAt(src, decl.declAt), target ? [lineAt(src, target.declAt)] : [])
  }
  if (clean) beltCheck(foundActions)
  if (!clean && !exports.length) exports.push(shape('(file)', 1, { unresolvable: NOT_CLEAN }))
  return { isServerModule: true, kind, exports }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

/**
 * Reads a module for the one-import-level rule. `@/x` is `./x` (tsconfig `@/*` -> `./*`);
 * a relative specifier resolves from the importing file. Tries x.ts, x.tsx, x/index.ts,
 * x/index.tsx. Never leaves the repo root.
 */
function makeModuleReader() {
  const cache = new Map()
  return (spec, fromFile = '') => {
    const base = spec.startsWith('@/') ? path.join(ROOT, spec.slice(2)) : path.resolve(ROOT, path.dirname(fromFile), spec)
    if (!base.startsWith(ROOT + path.sep)) return null
    if (cache.has(base)) return cache.get(base)
    let found = null
    for (const cand of [base, base + '.ts', base + '.tsx', path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
      try {
        if (!fs.statSync(cand).isFile() || !/\.tsx?$/.test(cand)) continue
        found = { file: path.relative(ROOT, cand).split(path.sep).join('/'), text: fs.readFileSync(cand, 'utf8') }
        break
      } catch { /* try the next candidate */ }
    }
    cache.set(base, found)
    return found
  }
}

/** What is wrong with one export, in the words the report prints. */
export function describeFinding(e) {
  if (e.unresolvable) return `unresolvable (${e.unresolvable})`
  if (e.unresolvableImports?.length) {
    return `classification-gate-only (${e.via}) and the called import ${e.unresolvableImports.join(', ')} cannot be resolved to a module the guard can read (a barrel more than one hop deep, or a missing file)`
  }
  if (e.sectionOnlyServiceRole) {
    const where = e.serviceRoleImports?.length ? ` — the service-role client is one import away: ${e.serviceRoleImports.join(', ')}` : ''
    return `classification-gate-only before a service-role read (${e.via} admits a classified non-admin)${where}`
  }
  if (e.classificationOnly) return `classification-only (${e.via ?? CLASSIFICATION_ONLY_GATE} passes every non-admin through)`
  if (e.verdictIgnored?.length) {
    return `verdict ignored (${e.verdictIgnored.join(', ')} returns its denial; act on it as the very next statement: \`const denied = await X(); if (denied) return denied\` / \`if (!v.ok) return …\`)`
  }
  if (e.weak.length) return `weak-only (${e.weak.join(', ')})`
  return 'no check at all'
}

function main() {
  const argv = new Set(process.argv.slice(2))
  const fresh = []
  const exempt = []
  const advisory = []
  const sections = loadSections()
  const readModule = makeModuleReader()
  let total = 0
  let routeTotal = 0

  // The classification-only rule (requireSectionEdit as the ONLY gate) is now
  // ENFORCED, on the same footing as every other finding — see the block
  // comment on CLASSIFICATION_ONLY_GATE for what it catches and why it is a
  // real hole rather than a style nit.
  //
  // It shipped in PR #842 behind a `--strict` flag because it matched 87
  // actions on arrival, and gating a merge on a backlog that size only teaches
  // people to ignore the guard. PR #884 cleared the `clients` slice by hand and
  // the PR that added this comment cleared the remaining 87, so the flag is
  // gone rather than left switched off: a two-tier guard whose default tier is
  // the lenient one is a guard that silently stops catching the thing it was
  // written for. Deliberately NOT converted to an allowlist — a rule that got
  // turned on is honest; an 87-entry exemption list that never shrinks is what
  // PR #835 had to spend a PR cleaning up.

  for (const dir of SCAN_DIRS) {
    for (const file of walk(path.join(ROOT, dir))) {
      const raw = fs.readFileSync(file, 'utf8')
      const rel = path.relative(ROOT, file).split(path.sep).join('/')
      if (/^app\/.*\/route\.tsx?$/.test(rel) || /^app\/route\.tsx?$/.test(rel)) {
        for (const e of analyzeSource(raw, { kind: 'route', file: rel, readModule }).exports) {
          routeTotal++
          if (e.gated) continue
          const row = { kind: 'route', file: rel, name: e.name, line: e.line, reason: e.reason, finding: describeFinding(e) }
          if (e.optedOut) exempt.push(row)
          else fresh.push(row)
        }
        continue
      }
      if (!raw.includes('use server')) continue
      const { isServerModule, exports } = analyzeSource(raw, { kind: 'action', file: rel, readModule })
      if (!isServerModule) continue

      // TIER 2 — advisory; see the block comment above CLASSIFICATION_GATES.
      advisory.push(...advisoryForFile(rel, exports, sections))
      for (const e of exports) {
        total++
        if (e.gated) continue
        const row = { kind: 'action', file: rel, name: e.name, line: e.line, reason: e.reason, finding: describeFinding(e) }
        if (e.optedOut) exempt.push(row)
        else fresh.push(row)
      }
    }
  }

  // Imported-loader action findings block like every other finding. They once shipped as a
  // printed advisory past a count threshold; that made the exit code FLIP to 0 as violations
  // grew (R1-B1), so there is deliberately no count-based downgrade anywhere in this guard.
  const freshActions = fresh.filter((r) => r.kind === 'action')
  const freshRoutes = fresh.filter((r) => r.kind === 'route')

  if (argv.has('--json')) {
    console.log(
      JSON.stringify(
        { fresh, exempt, advisory, total, routeTotal },
        null,
        2,
      ),
    )
    process.exit(fresh.length ? 1 : 0)
  }

  // The audit view. Every exemption in the codebase, in one place, with the
  // reason each one claims — so "what is exempt and why" stays answerable
  // without a central list to keep in sync.
  if (argv.has('--list')) {
    console.log(
      `Scanned ${total} exported server actions and ${routeTotal} route handler exports — ${fresh.length + exempt.length} reach no gate ` +
        `(${exempt.length} marked authz-ok, ${fresh.length} unreviewed).\n`,
    )
    for (const f of [...exempt].sort((a, b) => a.file.localeCompare(b.file))) {
      console.log(`  ok  [${f.kind}] ${f.file}:${f.line}  ${f.name}\n        ${f.reason}`)
    }
    for (const f of fresh) console.log(`  !!  [${f.kind}] ${f.file}:${f.line}  ${f.name}  — ${f.finding}`)
    console.log()
  }

  if (freshRoutes.length) {
    console.error(`\n✖ ${freshRoutes.length} route handler export(s) with no real authorization check:\n`)
    for (const f of freshRoutes) {
      console.error(`  ${f.file}:${f.line}`)
      console.error(`    ${f.name} — ${f.finding}`)
    }
    console.error(`
An App Router route handler (app/**/route.ts) is a public HTTP endpoint. No layout
guards it, and the middleware's /dashboard/admin redirect is a redirect convenience,
not the authorization boundary. Gate every exported method:

  throwing / redirecting   await requireAdmin() / requireSaOrAdmin() / requireSupervisorOrAdmin() /
                           requireAdminSection('<key>')
  returned verdict         ACT on it as the very next statement:
                             const denied = await requireAdminExportAccess()   // Response | null
                             if (denied) return denied
                             const view = await requireSectionView('<key>')    // { ok }
                             if (!view.ok) return Response.json({ error: 'Forbidden' }, { status: 403 })
                           (cron: \`const denied = assertCronAuth(request); if (denied) return denied\`,
                            or wrap the handler in withCronHealth; webhook: verifyResendWebhook).
  before a service-role read   a section gate alone (requireAdminSection / canViewSection) admits a
                           classified non-admin: ALSO check \`.isAdmin\` / call requireAdmin() — the
                           service-role client reads one import away count too.

Authorization is not CSRF protection: state-changing POSTs keep rejectUnsafeRequest
(lib/http/route-guard.ts). A GET is not proof of read-only. Next derives HEAD from GET
and answers OPTIONS itself, so HEAD is judged through GET and OPTIONS through its own export.
A zero exit is static evidence, not runtime proof.

A route that is genuinely public or delegates to a helper the guard cannot follow is
marked IN PLACE, on the export line or in the comment block above it, naming the
category and the helper you read:

  // authz-ok: public-by-design — <why>
  // authz-ok: delegates to <helper> in <file>, which calls <gate>
`)
  }

  if (freshActions.length) {
    console.error(`\n✖ ${freshActions.length} server action(s) with no real authorization check:\n`)
    for (const f of freshActions) {
      console.error(`  ${f.file}:${f.line}`)
      console.error(`    ${f.name}() — ${f.finding}`)
    }
    console.error(`
A 'use server' export is its own POST endpoint. Anyone with a session can call
it directly; the gate on the page that renders the form does not apply.

FIX IT with the gate its own siblings already use — do not invent one:
  admin section write   await requireSectionEdit('<section-key>')      // {ok} result
  admin-only table      await requireAdminSectionEdit('<key>', '<label>')
  admin section view    await requireAdminSection('<section-key>')     // redirects
  app settings          await requireSettingsEditAction()
  super-admin only      await requireSuperAdminAction()
  supervisor / SA       await requireSupervisorOrAdmin() / requireSaOrAdmin()
  DTR / DMC scope       await requireSAScope() + getAccessibleDetachmentIds()

NOT a fix: auth.getUser() proves authentication, not authorization. Neither
does getAdminAccess() by itself — it returns a non-null snapshot for ANY signed-in
account, so \`if (!access)\` means "not signed in", not "not allowed". Read a
privilege off it (canEditSection / isSuperAdmin / …) or use a require* gate.

"classification-gate-only before a service-role read" means canViewSection /
canEditSection / canSeeClassification / requireAdminSection (or a view-axis
sibling) is the ONLY gate in front of
createAdminClient(). Those return true for a profile that holds
admin_classifications but no admin role, and the service-role read bypasses RLS,
so nothing else re-checks the caller. Add the role, inline, as PR #1606 did:

  if (!access || !access.isAdmin || !canViewSection(access, '<key>')) return <deny>

(for a requireAdminSection caller, capture its return and test \`.isAdmin\`).

"classification-only" means requireSectionEdit() is the ONLY gate. That call
narrows ADMINS by classification and returns { ok: true } for every non-admin
(lib/admin-rbac/require.ts:33), so on its own it authorizes nobody. Two fixes,
and which one is right depends on who legitimately calls the action:

  admin-only surface        swap it for requireAdminSectionEdit('<key>', '<label>')
                            — same gate plus an explicit isAdmin assert.
  supervisors / SAs use it  KEEP requireSectionEdit and add the role gate that
                            authorizes them: requireSupervisorOrAdmin() /
                            requireSaOrAdmin() / requireSAScope().

Do NOT widen a Promise<void> action to a result shape just to carry the denial —
throw, the way its own callers already expect failure.

If the action is genuinely exempt, mark it in place and say WHICH category
applies — there is no central allowlist to add it to, on purpose:

  // authz-ok: self-scoped — every row is keyed to the caller's own user.id
  // authz-ok: public-by-design — pre-session onboarding, no profile exists yet
  // authz-ok: token-scoped — authorized by the unguessable token in the args
  // authz-ok: delegates to <helper> in <file>, which calls <gate>

Run \`npm run lint:authz -- --list\` to see every existing exemption and its
reason. See .github/workflows/README.md.
`)
  }

  // TIER 2, advisory — printed on stdout and never affecting the exit code.
  if (advisory.length) {
    const byKey = advisory.reduce((a, r) => ((a[r.section] = (a[r.section] ?? 0) + 1), a), {})
    const spread = Object.entries(byKey).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')
    const byAxis = advisory.reduce((a, r) => ((a[r.axis] = (a[r.axis] ?? 0) + 1), a), {})
    const axisSpread = ['write', 'read', 'unclear']
      .filter((k) => byAxis[k]).map((k) => `${byAxis[k]} ${k}`).join(', ')
    console.log(
      `\nℹ action-authz (advisory): ${advisory.length} role-gated action(s) under a classified ` +
        `section reach no classification gate — ${spread}.` +
        `\n  Remedy axis: ${axisSpread}.`,
    )
    if (argv.has('--advisory') || argv.has('--list')) {
      for (const a of advisory.sort((x, y) => x.file.localeCompare(y.file) || x.line - y.line)) {
        console.log(
          `  ~~  [${a.axis.padEnd(7)}] ${a.file}:${a.line}  ${a.name}()  [${a.section}]  — gated by ${a.via} only`,
        )
      }
      console.log(`
requireAdmin() proves admin-TIER, not WHICH admin. An admin carrying a 'write'
restriction on this section is still isAdmin, so a role gate alone lets them do
what the classification matrix denies — the shape that shipped four HR employee
writes ungated.

WHICH REMEDY DEPENDS ON WHETHER THE ACTION WRITES. Each finding above is tagged
with the axis it needs; applying the wrong one is its own bug, because an EDIT
gate on a read-only action denies readers the matrix never meant to deny.

  [write]   — a row mutation (.insert/.update/.upsert/.delete/.upload) is
              visible in the action's same-file closure. Pair the existing role
              gate with the EDIT axis; do not replace it:

                await requireAdmin()                            // keep — the role
                const gate = await requireSectionEdit('<key>')   // add  — which admin
                if (!gate.ok) return { error: gate.error }

              Admin-only surfaces can use requireAdminSectionEdit('<key>', '<label>')
              instead, which is the same gate plus the isAdmin assert.

  [read]    — no mutation anywhere in the closure, and the name reads like a
              reader. Use the VIEW axis, degrading the way the surface's other
              readers already degrade (see getRehireFlagForGuard,
              getSupervisorAssignmentsForEmployee):

                const access = await getAdminAccess()
                if (!canViewSection(access, '<key>')) return { error: 'Not authorised' }

              Do NOT reach for requireSectionEdit here — it is the write axis.

  [unclear] — no mutation visible, but the name does not settle it. This tier's
              closure walk stops at the FILE boundary, so an action that writes
              only through an imported helper lands here. Read the action, then
              apply whichever of the two above it actually is.

The key is the section the CALLING PAGE lives under (what this tier infers from
the file path), NOT the table being touched — see #890. A Promise<void> action
throws instead of widening to a result shape. An action that is genuinely fine
as-is takes the same marker tier 1 uses — // authz-ok: <why> — which silences
both tiers.

This tier is ADVISORY: it prints, it never fails the build. Run
\`npm run lint:authz -- --advisory\` for this list on demand.
`)
    } else {
      console.log(`  Run \`npm run lint:authz -- --advisory\` for the list.`)
    }
  }

  if (fresh.length) process.exit(1)
  if (!argv.has('--list')) {
    console.log(
      `✓ action-authz: ${total} exported server actions and ${routeTotal} route handler exports — ` +
        `${exempt.length} marked authz-ok, 0 unreviewed.`,
    )
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main()
