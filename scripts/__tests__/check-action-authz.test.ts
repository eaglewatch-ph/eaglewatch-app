import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, it, expect, vi } from 'vitest'
import {
  analyzeSource,
  advisoryForFile,
  routeForFile,
  sectionKeyForPath,
  loadSections,
  describeFinding,
  scrub,
  exportedNames,
  missingExports,
  SERVICE_ROLE_MODULES,
  GATE_VOCABULARY,
  ASYNC_GATES,
} from '../check-action-authz.mjs'

// These scan the whole repo (or run the analyzer over many sources); under machine load they pass alone but exceed the 15 s
// default (and 60 s was still tight with the CLI spawns on a loaded machine), so the file gets a longer per-test timeout (its per-test 180 s overrides below still apply).
vi.setConfig({ testTimeout: 120_000 })

type Export = {
  name: string
  line: number
  gated: boolean
  via: string | null
  weak: string[]
  /** Every gate reached across the resolved closure, not just the first. */
  gates: string[]
  /** Reached only requireSectionEdit, which waves every non-admin through. */
  classificationOnly: boolean
  /** Only section-view gates stand before a createAdminClient() read (admits a classified non-admin). */
  sectionOnlyServiceRole: boolean
  /** A row mutation is visible somewhere in the same-file closure. */
  mutates: boolean
  optedOut: boolean
}
type Result = { isServerModule: boolean; exports: Export[] }

const analyze = (src: string) => analyzeSource(src) as Result
const find = (src: string, name: string) => analyze(src).exports.find((e) => e.name === name)!
/** What the guard would actually report: ungated and not opted out. */
const flagged = (src: string) =>
  analyze(src)
    .exports.filter((e) => !e.gated && !e.optedOut)
    .map((e) => e.name)

// ---------------------------------------------------------------------------
// The four shapes PR #835 found by hand, reduced to their structure. Each is
// the real code's skeleton — see the PR body for the originals.
// ---------------------------------------------------------------------------

describe('the shapes PR #835 found by hand', () => {
  it('flags an action with no check of any kind (supervisors-portal/roster)', () => {
    const src = `'use server'
export async function setGuardRemarks(rowId: string, remarks: string) {
  const supabase = await createClient()
  await supabase.from('roster_rows').update({ remarks }).eq('id', rowId)
  return { ok: true }
}
`
    expect(flagged(src)).toEqual(['setGuardRemarks'])
    expect(find(src, 'setGuardRemarks').weak).toEqual([])
  })

  it('flags authentication mistaken for authorization (dar-coverage grantCoverage)', () => {
    const src = `'use server'
export async function grantCoverage(input: {
  detachmentId: string
  coveringEmployeeId: string
}): Promise<{ ok: true; id: string } | { error: string }> {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  const { data } = await supabase.from('dar_supervisor_coverage').insert(input)
  return { ok: true, id: data.id }
}
`
    expect(flagged(src)).toEqual(['grantCoverage'])
    // "weak-only" is the more alarming report of the two: it LOOKS checked.
    expect(find(src, 'grantCoverage').weak).toContain('getUser')
  })

  it('flags `if (!access)` on getAdminAccess() — a snapshot is not a decision', () => {
    const src = `'use server'
export async function previewNotificationAudience(kind: string) {
  const access = await getAdminAccess()
  if (!access) return { error: 'Forbidden' }
  return loadRecipients(kind)
}
`
    expect(flagged(src)).toEqual(['previewNotificationAudience'])
    expect(find(src, 'previewNotificationAudience').weak).toContain('getAdminAccess')
  })

  it('clears the same action once a privilege is actually read off the snapshot', () => {
    const src = `'use server'
export async function previewNotificationAudience(kind: string) {
  const access = await getAdminAccess()
  if (!canViewSection(access, 'deployment')) return { error: 'Forbidden' }
  return loadRecipients(kind)
}
`
    expect(flagged(src)).toEqual([])
  })

  it('flags an ungated reader sitting beside gated writers (slot-actions getSlotHistory)', () => {
    const src = `'use server'
export async function addSlot(input: { detachmentId: string }) {
  const gate = await requireAdminSectionEdit('clients', 'manage slots')
  if (!gate.ok) return { error: gate.error }
  return { ok: true }
}

export async function getSlotHistory(slotId: string) {
  const supabase = await createClient()
  return supabase.from('slot_history').select('guard_name, phone').eq('slot_id', slotId)
}
`
    // The whole point of scanning per-export: addSlot's gate must not launder
    // the file. A file-level scan reports this file clean.
    expect(flagged(src)).toEqual(['getSlotHistory'])
  })
})

// ---------------------------------------------------------------------------
// Body extraction. A first cut of this guard sliced each body from one export
// to the next and let the FIRST `{` after the parameter list be the body — which
// matched the object-literal types this codebase writes on nearly every action.
// It reported 533 of 773 actions ungated, including ones whose first statement
// is `await requireAdmin()`. These are the regression tests for that.
// ---------------------------------------------------------------------------

describe('body extraction', () => {
  it('is not fooled by an object-literal PARAMETER type', () => {
    const src = `'use server'
export async function grantCoverage(input: {
  detachmentId: string
  from: string
}) {
  await requireAdmin()
  return { ok: true }
}
`
    expect(flagged(src)).toEqual([])
    expect(find(src, 'grantCoverage').via).toBe('requireAdmin')
  })

  it('is not fooled by an object-literal RETURN type', () => {
    const src = `'use server'
export async function createDetachment(
  _prev: { error?: string },
  formData: FormData
): Promise<{ error?: string; ok?: true; warning?: string }> {
  await requireAdmin()
  return { ok: true }
}
`
    expect(flagged(src)).toEqual([])
  })

  it('is not fooled by a union of object literals inside a generic', () => {
    const src = `'use server'
export async function f(id: string): Promise<{ ok: true; id: string } | { error: string }> {
  await requireAdmin()
  return { ok: true, id }
}
`
    expect(flagged(src)).toEqual([])
  })

  it('stops at the declaring function — a LATER export does not launder an earlier one', () => {
    const src = `'use server'
export async function ungated(id: string) {
  return read(id)
}

export async function gated(id: string) {
  await requireAdmin()
  return read(id)
}
`
    expect(flagged(src)).toEqual(['ungated'])
  })
})

// ---------------------------------------------------------------------------
// In-file call graph. Load-bearing: post-inspections wraps its checks in a
// local `gate()` helper, and several action files funnel every export through
// one shared private check.
// ---------------------------------------------------------------------------

describe('same-file call graph', () => {
  it('follows a local helper that holds the gate', () => {
    const src = `'use server'
async function gate() {
  await requireAdmin()
  return requireSectionEdit('post-inspections')
}

export async function saveRound(input: { id: string }) {
  const g = await gate()
  if (!g.ok) return { error: g.error }
  return { ok: true }
}
`
    expect(flagged(src)).toEqual([])
  })

  it('follows delegation to a gated sibling export', () => {
    const src = `'use server'
export async function updateOne(id: string) {
  const g = await requireSectionEdit('deployment')
  if (!g.ok || !g.access.isAdmin) return { error: 'Forbidden' }
  return write(id)
}

export async function updateMany(ids: string[]) {
  for (const id of ids) await updateOne(id)
  return { ok: true }
}
`
    expect(flagged(src)).toEqual([])
  })

  it('resolves through two hops without looping on mutual recursion', () => {
    const src = `'use server'
async function a() { return b() }
async function b() { return a() || requireSuperAdminAction() }

export async function purge() {
  const g = await a()
  if (!g.ok) return { error: g.error }
  return { ok: true }
}
`
    expect(flagged(src)).toEqual([])
  })

  it('does not credit a gate that is only named in a STRING', () => {
    const src = `'use server'
export async function save(id: string) {
  const supabase = await createClient()
  await supabase.from('t').update({ id })
  return { error: 'requireSectionEdit(clients) was not called' }
}
`
    expect(flagged(src)).toEqual(['save'])
  })

  it('does not credit a gate that is only named in a comment', () => {
    const src = `'use server'
// TODO: call requireAdmin() here
export async function save(id: string) {
  return write(id)
}
`
    expect(flagged(src)).toEqual(['save'])
  })
})

// ---------------------------------------------------------------------------
// Module selection + opt-out
// ---------------------------------------------------------------------------

describe('module selection', () => {
  it('ignores a module without the directive', () => {
    const src = `
export async function notAnAction(id: string) {
  return read(id)
}
`
    expect(analyze(src).isServerModule).toBe(false)
  })

  it('accepts the directive under a leading doc comment', () => {
    const src = `// lib/foo/actions.ts — the thing
/* block */
'use server'

export async function save(id: string) {
  return write(id)
}
`
    expect(analyze(src).isServerModule).toBe(true)
    expect(flagged(src)).toEqual(['save'])
  })

  it('ignores an INLINE `use server` inside a function body', () => {
    // Not a separately-addressable export — it closes over already-authorized
    // render-time data, so it is out of scope for this guard.
    const src = `export default async function Page() {
  async function act(fd: FormData) {
    'use server'
    await write(fd)
  }
  return <form action={act} />
}
`
    expect(analyze(src).isServerModule).toBe(false)
  })

  it('reads a wrapped action — export const x = withRateLimit(…)', () => {
    const src = `'use server'
export const bulkPurge = withRateLimit('purge', async (ids: string[]) => {
  await requireSuperAdminAction()
  return { ok: true }
})
`
    expect(flagged(src)).toEqual([])
  })

  it('flags a wrapped action that is rate-limited but NOT authorized', () => {
    // A rate limit bounds how OFTEN; it never bounds WHO. The two ratchets are
    // deliberately separate checks.
    const src = `'use server'
export const bulkPurge = withRateLimit('purge', async (ids: string[]) => {
  return { ok: true }
})
`
    expect(flagged(src)).toEqual(['bulkPurge'])
  })
})

describe('the authz-ok opt-out', () => {
  it('honours a marker on the export line', () => {
    const src = `'use server'
export async function signOutAction() { // authz-ok: self-scoped — clears the caller's own session
  await supabase.auth.signOut()
}
`
    expect(flagged(src)).toEqual([])
    expect(find(src, 'signOutAction').optedOut).toBe(true)
  })

  it('honours a marker in the doc comment above the export', () => {
    const src = `'use server'
// authz-ok: public-by-design — pre-session onboarding, before a profile exists
export async function submitProfileSetup(fd: FormData) {
  return rpc('submit_profile_setup', fd)
}
`
    expect(flagged(src)).toEqual([])
  })

  it('requires a reason after the marker', () => {
    const src = `'use server'
// authz-ok:
export async function save(id: string) {
  return write(id)
}
`
    expect(flagged(src)).toEqual(['save'])
  })

  it('is NOT satisfied by an empty reason in the block-comment form', () => {
    // Regression: `(\S.*?)` on its own does not exclude the comment's own
    // terminator. For a bare `/* authz-ok: */` the first non-space character
    // after the colon IS the `*` of `*/`, so the lazy capture backtracked
    // forward and swallowed "*/" as if it were the reason — the same shape
    // as the tap-target guard's `tap-ok:\s*\S` bug (fixed there via the same
    // `(?!\*\/)` lookahead this guard's OPT_OUT now also uses).
    const src = `'use server'
export async function save(id: string) { /* authz-ok: */
  return write(id)
}
`
    expect(flagged(src)).toEqual(['save'])
    expect(find(src, 'save').optedOut).toBe(false)
  })

  it('does not let a marker leak past an intervening statement to the next export', () => {
    const src = `'use server'
// authz-ok: self-scoped — writes only the caller's own prefs row
export async function savePrefs(v: string) {
  return write(v)
}

export async function saveAnyonesPrefs(userId: string, v: string) {
  return write(userId, v)
}
`
    expect(flagged(src)).toEqual(['saveAnyonesPrefs'])
  })
})

describe('the `export { … }` list form', () => {
  // Not hypothetical. lib/dashboard/actions/launchpad.ts declares eight count
  // helpers as plain `async function` and exports them in a trailing list — so
  // each is its own POST endpoint. An earlier cut of this guard only understood
  // `export async function` and saw none of them.
  it('flags an action exported via an `export { … }` list', () => {
    const src = `'use server'
async function purgeEverything(id: string) {
  return wipe(id)
}
export { purgeEverything }
`
    expect(flagged(src)).toEqual(['purgeEverything'])
  })

  it('follows a rename in the export list back to the declaration', () => {
    const src = `'use server'
async function purge(id: string) {
  return wipe(id)
}
export { purge as purgeEverything }
`
    expect(flagged(src)).toEqual(['purge'])
  })

  it('does not flag a helper that is declared but never exported', () => {
    const src = `'use server'
async function internalHelper(id: string) {
  return wipe(id)
}
export async function purge(id: string) {
  await requireSuperAdminAction()
  return internalHelper(id)
}
`
    expect(flagged(src)).toEqual([])
  })
})

describe('the withRateLimit(null, _impl) wrapper', () => {
  // The repo's rate-limit wrapper hands the implementation over BY REFERENCE,
  // so `_impl(` never appears. An earlier cut of the guard only followed
  // `name(` edges and reported every action written this way as ungated —
  // justifyViolation, bulkJustifyAudit and getGuardDoc201Summary among them,
  // all of which do gate.
  it('follows the implementation passed by reference', () => {
    const src = `'use server'
async function _justifyViolation(user: { id: string }, id: string) {
  await requireSupervisorOrAdmin()
  return write(id)
}

export const justifyViolation = withRateLimit(null, _justifyViolation)
`
    expect(flagged(src)).toEqual([])
  })

  it('still flags it when the referenced implementation has no gate', () => {
    const src = `'use server'
async function _justifyViolation(user: { id: string }, id: string) {
  return write(id)
}

export const justifyViolation = withRateLimit(null, _justifyViolation)
`
    expect(flagged(src)).toEqual(['justifyViolation'])
  })

  it('does not credit a GATE that is merely passed by reference', () => {
    // A gate handed to something else is not a gate that ran.
    const src = `'use server'
export const check = withRateLimit(null, requireAdmin)
`
    expect(flagged(src)).toEqual(['check'])
  })
})

// ---------------------------------------------------------------------------
// requireSectionEdit is the one gate that does not prove a ROLE. It applies the
// classification axis, which only narrows admins — lib/admin-rbac/require.ts:33
// returns { ok: true } for every non-admin. PR #664 retrofitted eleven
// guard-movement wrappers with this call and nothing else.
// ---------------------------------------------------------------------------

describe('classification-only gating', () => {
  it('flags an action whose only gate is requireSectionEdit', () => {
    const src = `'use server'
export async function emailDdo(ddoId: string) {
  const gate = await requireSectionEdit('materials')
  if (!gate.ok) return { ok: false, error: gate.error }
  return sendDdoEmail(ddoId)
}
`
    expect(flagged(src)).toEqual(['emailDdo'])
    expect(find(src, 'emailDdo').classificationOnly).toBe(true)
  })

  it('accepts it once the caller is also proven to be an admin', () => {
    const src = `'use server'
export async function emailDdo(ddoId: string) {
  const gate = await requireSectionEdit('materials')
  if (!gate.ok || !gate.access.isAdmin) return { ok: false, error: 'Forbidden' }
  return sendDdoEmail(ddoId)
}
`
    expect(flagged(src)).toEqual([])
  })

  it('accepts it when paired with a real role gate', () => {
    const src = `'use server'
export async function reviewSAPayroll(id: string) {
  await requireSupervisorOrAdmin()
  const gate = await requireSectionEdit('reports-admin')
  if (!gate.ok) return { error: gate.error }
  return approve(id)
}
`
    expect(flagged(src)).toEqual([])
  })

  it('accepts requireAdminSectionEdit, which asserts isAdmin internally', () => {
    const src = `'use server'
export async function saveAward(id: string) {
  const gate = await requireAdminSectionEdit('clients', 'manage loyalty awards')
  if (!gate.ok) return { error: gate.error }
  return write(id)
}
`
    expect(flagged(src)).toEqual([])
  })

  it('reports classification-only distinctly from no-check-at-all', () => {
    const src = `'use server'
export async function gatedByClassification(id: string) {
  const g = await requireSectionEdit('materials')
  if (!g.ok) return { error: g.error }
  return write(id)
}

export async function notGatedAtAll(id: string) {
  return write(id)
}
`
    expect(find(src, 'gatedByClassification').classificationOnly).toBe(true)
    expect(find(src, 'notGatedAtAll').classificationOnly).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// TIER 2 (advisory) — role-gated, but blind to the classification axis.
//
// requireAdmin() proves admin-TIER, never WHICH admin. An admin carrying a
// 'write' restriction on a section is still isAdmin, so a role gate alone lets
// them make a write the classification matrix denies. That is how four HR
// employee writes shipped with tier 1 reporting them clean.
// ---------------------------------------------------------------------------

const SECTIONS = loadSections() as Array<[string, string[]]>
/** The tier-2 findings a file would produce, as `name` strings. */
const advised = (rel: string, src: string) =>
  (advisoryForFile(rel, analyze(src).exports, SECTIONS) as Array<{ name: string }>).map((a) => a.name)
const advisedRow = (rel: string, src: string) =>
  advisoryForFile(rel, analyze(src).exports, SECTIONS) as Array<{ name: string; section: string }>

describe('tier 2 — the whole closure is collected, not just the first gate', () => {
  // The regression this guards: resolveAuthz used to `return` the moment it saw
  // any real gate. An action whose first line is `await requireAdmin()` reported
  // via:'requireAdmin' and the walk never looked at the requireSectionEdit two
  // lines down — so tier 2 could not tell the two apart.
  it('records both gates when an action pairs the role and classification axes', () => {
    const src = `'use server'
export async function updateEmployee(id: string) {
  await requireAdmin()
  const gate = await requireSectionEdit('human-resources')
  if (!gate.ok) return { error: gate.error }
  return write(id)
}
`
    const e = find(src, 'updateEmployee')
    expect(e.gated).toBe(true)
    expect(e.gates).toContain('requireAdmin')
    expect(e.gates).toContain('requireSectionEdit')
  })

  it('still reports a role gate as `via` so tier 1 output is unchanged', () => {
    const src = `'use server'
export async function deleteEmployee(id: string) {
  await requireAdmin()
  return drop(id)
}
`
    expect(find(src, 'deleteEmployee').via).toBe('requireAdmin')
  })
})

describe('tier 2 — route to section key', () => {
  it('maps an action file to the route it is co-located with', () => {
    expect(routeForFile('app/dashboard/admin/human-resources/employees/actions.ts'))
      .toBe('/dashboard/admin/human-resources/employees')
  })

  it('strips route groups, which never appear in a URL or a urlPrefix', () => {
    expect(routeForFile('app/(kiosk)/kiosk/actions.ts')).toBe('/kiosk')
  })

  it('has no route for a shared lib/ or components/ action', () => {
    expect(routeForFile('lib/dtr-actions.ts')).toBeNull()
    expect(routeForFile('components/quick-file/doc201-actions.ts')).toBeNull()
  })

  it('resolves longest-prefix-first, so manhour/dmc beats manhour', () => {
    expect(sectionKeyForPath(SECTIONS, '/dashboard/admin/manhour/dmc/x')).toBe('manhour-dmc')
    expect(sectionKeyForPath(SECTIONS, '/dashboard/admin/manhour/archive')).toBe('manhour')
  })

  it('reads the real registry rather than a copy of it', () => {
    // A duplicated prefix list drifts silently: a section added to sections.ts
    // would just stop being advised on. Parsing the real file is what keeps the
    // two in lockstep, so assert the parse actually found the registry.
    expect(SECTIONS.length).toBeGreaterThan(10)
    expect(SECTIONS.map(([k]) => k)).toContain('human-resources')
  })
})

describe('tier 2 — what it advises on', () => {
  const HR = 'app/dashboard/admin/human-resources/employees/actions.ts'

  it('advises on a requireAdmin-only write under a classified section', () => {
    const src = `'use server'
export async function createEmployee(fd: FormData) {
  await requireAdmin()
  return insert(fd)
}
`
    expect(advised(HR, src)).toEqual(['createEmployee'])
    expect(advisedRow(HR, src)[0].section).toBe('human-resources')
  })

  it('stays silent once the classification gate is paired in', () => {
    const src = `'use server'
export async function createEmployee(fd: FormData) {
  await requireAdmin()
  const gate = await requireSectionEdit('human-resources')
  if (!gate.ok) return { error: gate.error }
  return insert(fd)
}
`
    expect(advised(HR, src)).toEqual([])
  })

  it('accepts a stronger gate — super-admin subsumes the classification axis', () => {
    const src = `'use server'
export async function purge(id: string) {
  const gate = await requireSuperAdminAction()
  if (!gate.ok) return { error: gate.error }
  return drop(id)
}
`
    expect(advised(HR, src)).toEqual([])
  })

  it('says nothing about a file outside every section (Manage Users is ungated by design)', () => {
    // The 4 standalone admin NavItems — Manage Users, App Settings, Audit Log,
    // Cron Health — carry no section key on purpose, so there is no key to
    // suggest and inventing one would be worse than silence.
    const src = `'use server'
export async function bulkAssignRole(id: string) {
  await requireAdmin()
  return update(id)
}
`
    expect(advised('app/dashboard/admin/users/actions.ts', src)).toEqual([])
  })

  it('says nothing about a shared lib/ action, which has no single calling page', () => {
    const src = `'use server'
export async function editDtrEntry(id: string) {
  await requireAdmin()
  return update(id)
}
`
    expect(advised('lib/dtr-actions.ts', src)).toEqual([])
  })

  it('leaves an ungated export to tier 1 rather than double-reporting it', () => {
    const src = `'use server'
export async function noCheck(id: string) {
  return update(id)
}
`
    expect(flagged(src)).toEqual(['noCheck'])
    expect(advised(HR, src)).toEqual([])
  })

  it('is silenced by the same authz-ok marker tier 1 takes', () => {
    const src = `'use server'
// authz-ok: self-scoped — every row is keyed to the caller's own user.id
export async function dismissMyBanner(id: string) {
  await requireAdmin()
  return update(id)
}
`
    expect(advised(HR, src)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// TIER 2 — the remedy AXIS.
//
// The advisory tier used to print the write pairing (requireSectionEdit) under
// every finding. 43 of the 46 live findings are read-only actions, whose
// correct remedy is the VIEW axis — so the printed advice was wrong for almost
// all of them, and following it would gate readers on an EDIT privilege.
// ---------------------------------------------------------------------------

describe('tier 2 — read vs write remedy axis', () => {
  const HR = 'app/dashboard/admin/human-resources/employees/actions.ts'
  const axisOf = (rel: string, src: string, name: string) =>
    (advisoryForFile(rel, analyze(src).exports, SECTIONS) as Array<{ name: string; axis: string }>)
      .find((a) => a.name === name)?.axis

  it('calls a visible row mutation a write', () => {
    const src = `'use server'
export async function markThing(id: string) {
  await requireAdmin()
  const supabase = await createClient()
  await supabase.from('t').update({ read_at: 'x' }).eq('id', id)
  return { ok: true }
}
`
    expect(axisOf(HR, src, 'markThing')).toBe('write')
  })

  it('finds the mutation through a same-file helper, not just the export body', () => {
    const src = `'use server'
async function persist(id: string) {
  const supabase = await createClient()
  return supabase.from('t').insert({ id })
}
export async function recordThing(id: string) {
  await requireAdmin()
  return persist(id)
}
`
    expect(axisOf(HR, src, 'recordThing')).toBe('write')
  })

  it('calls a reader-named action with no mutation a read', () => {
    const src = `'use server'
export async function getThings() {
  await requireAdmin()
  const supabase = await createClient()
  return supabase.from('t').select('id')
}
`
    expect(axisOf(HR, src, 'getThings')).toBe('read')
  })

  it('reads a verb followed by a digit — list3rdDayLogs is a reader', () => {
    const src = `'use server'
export async function list3rdDayLogs() {
  await requireAdmin()
  const supabase = await createClient()
  return supabase.from('t').select('id')
}
`
    expect(axisOf(HR, src, 'list3rdDayLogs')).toBe('read')
  })

  it('does NOT count revalidatePath as a mutation — a cache-bust writes no rows', () => {
    // slot-linking-actions.ts:revalidateManpowerPaths is the live case, and its
    // own comment says "Read-shaped (it mutates no rows)". Counting it as a
    // write would prescribe an EDIT gate for an action that edits nothing.
    const src = `'use server'
export async function revalidateThings() {
  await requireAdmin()
  revalidatePath('/a')
}
`
    expect(axisOf(HR, src, 'revalidateThings')).not.toBe('write')
  })

  it('stays unclear when nothing settles it, rather than guessing read', () => {
    // The closure walk stops at the FILE boundary, so an action that writes
    // only through an imported helper shows no mutation marker. Asserting
    // read-only there would print the wrong remedy with full confidence.
    const src = `'use server'
import { doTheWrite } from './helper'
export async function submitThing(id: string) {
  await requireAdmin()
  return doTheWrite(id)
}
`
    expect(axisOf(HR, src, 'submitThing')).toBe('unclear')
  })
})

// ---------------------------------------------------------------------------
// GATE SPELLINGS — measured 2026-09-07 as CONTROL/ABSENT/EXOTIC triples against
// the real guard, run end-to-end over a fixture planted in lib/.
//
// Two of the three are noise (a correctly-gated action reported as unreviewed);
// the third is the silent one, and it is the guard's core promise:
//
//   • DESTRUCTURED privilege read — `const { isAdmin } = await getAdminAccess()`.
//     `ACCESS_PRIVILEGE_READ` needs a literal `.`, so this reads as trap #3
//     ("getAdminAccess() on its own") and the action is reported. LOUD.
//   • IMPORT-ALIASED gate — `import { requireAdmin as ensureAdmin }`. The call
//     site spells the local name, which is in no vocabulary list. LOUD.
//     (A NAMESPACE import already works: `authz.requireAdmin(` still contains
//     the gate name at a word boundary. Pinned below so nobody "fixes" it.)
//   • A same-file declaration that SHADOWS a gate's name. `calls(body, gate)`
//     is a name test, so `async function requireAdmin() {}` — a local that
//     authorizes nothing — satisfied the guard for every export that called it.
//     SILENT, and it is the one shape here that lets an ungated action pass.
//     Two files in this tree declare such a local today; both are real gates,
//     and both stay green below because the walk into them finds the proof.
const one = (src: string) => {
  const r = analyzeSource(src) as { isServerModule: boolean; exports: Export[] }
  expect(r.isServerModule).toBe(true)
  expect(r.exports).toHaveLength(1)
  return r.exports[0]
}
const action = (imports: string, body: string) =>
  `'use server'\n${imports}\n\nexport async function doThing(id: string): Promise<{ ok: boolean }> {\n${body}\n  return { ok: Boolean(id) }\n}\n`

describe('gate spellings', () => {
  it('CONTROL — a dotted privilege read gates, and getAdminAccess alone does not', () => {
    expect(one(action(`import { getAdminAccess } from '@/lib/admin-rbac/access'`,
      `  const access = await getAdminAccess()\n  if (!access?.isAdmin) throw new Error('Forbidden')`)).gated).toBe(true)
    expect(one(action(`import { getAdminAccess } from '@/lib/admin-rbac/access'`,
      `  const access = await getAdminAccess()\n  if (!access) throw new Error('Forbidden')`)).gated).toBe(false)
  })

  it('reads a DESTRUCTURED privilege read off getAdminAccess', () => {
    expect(one(action(`import { getAdminAccess } from '@/lib/admin-rbac/access'`,
      `  const { isAdmin } = await getAdminAccess()\n  if (!isAdmin) throw new Error('Forbidden')`)).gated).toBe(true)
  })

  // NEGATIVE — the destructure must come off getAdminAccess. `roles` pulled
  // off a profile row is not an authorization decision, and treating it as one
  // would hand every action a free pass.
  it('does not accept a destructure off something that is not getAdminAccess', () => {
    expect(one(action(`import { createClient } from '@/lib/supabase/server'`,
      `  const supabase = await createClient()\n  const { roles } = await supabase.from('profiles').single()\n  if (!roles) throw new Error('no')`)).gated).toBe(false)
  })

  it('CONTROL — an unaliased gate import gates', () => {
    expect(one(action(`import { requireAdmin } from '@/lib/auth'`, `  await requireAdmin()`)).gated).toBe(true)
  })

  it('reads an IMPORT-ALIASED gate', () => {
    expect(one(action(`import { requireAdmin as ensureAdmin } from '@/lib/auth'`, `  await ensureAdmin()`)).gated).toBe(true)
  })

  it('still reads a NAMESPACE-imported gate (regression — this already worked)', () => {
    expect(one(action(`import * as authz from '@/lib/auth'`, `  await authz.requireAdmin()`)).gated).toBe(true)
  })

  // NEGATIVE — aliasing must resolve the IMPORTED name, not the local one. A
  // local alias of something that is not a gate is not a gate.
  it('does not accept an alias of a non-gate', () => {
    expect(one(action(`import { createClient as requireAdmin } from '@/lib/supabase/server'`,
      `  await requireAdmin()`)).gated).toBe(false)
  })
})

describe('a same-file declaration that shadows a gate name', () => {
  const withLocal = (localBody: string) =>
    `'use server'\n\nimport { createClient } from '@/lib/supabase/server'\n\n` +
    `async function requireAdmin(): Promise<void> {\n${localBody}\n}\n\n` +
    `export async function doThing(id: string): Promise<{ ok: boolean }> {\n  await requireAdmin()\n  await createClient()\n  return { ok: Boolean(id) }\n}\n`

  it('CONTROL — with no local of that name, the imported gate counts', () => {
    expect(one(action(`import { requireAdmin } from '@/lib/auth'`, `  await requireAdmin()`)).gated).toBe(true)
  })

  it('does not count a local that authorizes nothing', () => {
    expect(one(withLocal(`  // deliberately no authorization at all`)).gated).toBe(false)
  })

  it('counts a local whose own body reaches a real gate', () => {
    expect(one(withLocal(`  const { data } = await (await createClient()).auth.getUser()\n  if (!hasSuperAdminRole(data?.roles)) throw new Error('Forbidden')`)).gated).toBe(true)
  })

  it('counts a local that tests role membership itself', () => {
    expect(one(withLocal(`  const supabase = await createClient()\n  const { data: profile } = await supabase.from('profiles').select('roles').single()\n  if (!profile?.roles?.includes('admin')) throw new Error('Admin only.')`)).gated).toBe(true)
  })

  // NEGATIVE — a local that merely NAMES roles without testing membership is
  // not a gate. Reading a column is not a decision.
  it('does not count a local that only reads roles without testing them', () => {
    expect(one(withLocal(`  const supabase = await createClient()\n  const { data: profile } = await supabase.from('profiles').select('roles').single()\n  console.log(profile?.roles)`)).gated).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The READ axis (requireSectionView / assertSectionView). These are the
// members of the requireSectionEdit family added when the 49-finding advisory
// backlog was cleared: there had been nothing for a READ action to call, which
// is why so many of them reached no classification gate at all.
//
// They inherit requireSectionEdit's non-admin passthrough, so they carry its
// hazard too — hence a CONTROL row (the ordinary spelling is seen), a
// FAIL-OPEN row per helper (alone, each must still be reported), and a PAIRED
// row (the pairing is what clears both tiers). Add a ROW here, not a one-off.
// ---------------------------------------------------------------------------

describe('the read axis — requireSectionView / assertSectionView', () => {
  const reader = (gate: string) => `'use server'
export async function readThing(): Promise<string[]> {
  ${gate}
  return []
}
`

  it('CONTROL — a plain role gate is seen, and is not classification-only', () => {
    const e = find(reader(`await requireAdmin()`), 'readThing')
    expect(e.gated).toBe(true)
    expect(e.classificationOnly).toBe(false)
  })

  it('flags requireSectionView ALONE — it waves every non-admin through', () => {
    const src = reader(`const v = await requireSectionView('manhour')\n  if (!v.ok) return []`)
    expect(flagged(src)).toEqual(['readThing'])
    expect(find(src, 'readThing').classificationOnly).toBe(true)
  })

  it('flags assertSectionView ALONE for the same reason', () => {
    const src = reader(`await assertSectionView('manhour')`)
    expect(flagged(src)).toEqual(['readThing'])
    expect(find(src, 'readThing').classificationOnly).toBe(true)
  })

  it('accepts the pairing, and records the view gate for tier 2', () => {
    const src = reader(`await requireAdmin()\n  await assertSectionView('manhour')`)
    expect(flagged(src)).toEqual([])
    expect(find(src, 'readThing').gates).toContain('assertSectionView')
  })

  it('satisfies the advisory tier — a paired read is no longer advised on', () => {
    const src = reader(`await requireAdmin()\n  const v = await requireSectionView('manhour')\n  if (!v.ok) return []`)
    const rel = 'app/dashboard/admin/manhour/archive/actions.ts'
    expect(advisoryForFile(rel, analyze(src).exports, loadSections())).toEqual([])
  })

  it('CONTROL — the same reader WITHOUT the view gate is advised on', () => {
    const src = reader(`await requireAdmin()`)
    const rel = 'app/dashboard/admin/manhour/archive/actions.ts'
    const out = advisoryForFile(rel, analyze(src).exports, loadSections())
    expect(out.map((f: { name: string; section: string }) => [f.name, f.section])).toEqual([['readThing', 'manhour']])
  })

  // passesSectionView(access, key) is the boolean form (the McDonald's Stores Import file link uses it,
  // so an admin holding the sa role keeps the link on reports-sa). Same passthrough, same three rows.
  it('flags passesSectionView ALONE — it waves every non-admin through', () => {
    const src = reader(`const access = await getAdminAccess()\n  if (!access || !passesSectionView(access, 'manhour')) return []`)
    expect(flagged(src)).toEqual(['readThing'])
    expect(find(src, 'readThing').classificationOnly).toBe(true)
  })

  it('satisfies the advisory tier when paired with a role gate', () => {
    const src = reader(`if (!isAdminRole(roles)) return []\n  const access = await getAdminAccess()\n  if (!access || !passesSectionView(access, 'manhour')) return []`)
    const rel = 'app/dashboard/admin/manhour/archive/actions.ts'
    expect(flagged(src)).toEqual([])
    expect(find(src, 'readThing').gates).toContain('passesSectionView')
    expect(advisoryForFile(rel, analyze(src).exports, loadSections())).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Section-view gates before a SERVICE-ROLE read (hard rule h13).
//
// canViewSection / requireAdminSection return true for a profile that holds
// admin_classifications but NO admin role. Behind them a createAdminClient()
// read bypasses RLS, so the section gate alone authorizes nobody who matters.
// PR #1606 fixed the DMC pair by hand; this rule keeps the shape from returning.
// ---------------------------------------------------------------------------

describe('section-view gate before a service-role read', () => {
  const action = (gate: string, extra = '') => `'use server'
export async function readThing(id: string) {
  ${gate}
  ${extra}
  const admin = createAdminClient()
  return admin.from('things').select('*').eq('id', id)
}
`

  it('flags canViewSection ALONE before createAdminClient()', () => {
    const src = action(
      `const access = await getAdminAccess()\n  if (!canViewSection(access, 'manhour-dmc')) return { ok: false, error: 'Forbidden' }`,
    )
    expect(flagged(src)).toEqual(['readThing'])
    expect(find(src, 'readThing').sectionOnlyServiceRole).toBe(true)
  })

  it('flags requireAdminSection ALONE before createAdminClient()', () => {
    expect(flagged(action(`await requireAdminSection('clients')`))).toEqual(['readThing'])
  })

  it('accepts it once `.isAdmin` is read off the access snapshot', () => {
    const src = action(
      `const access = await getAdminAccess()\n  if (!access || !access.isAdmin || !canViewSection(access, 'manhour-dmc')) return { ok: false, error: 'Forbidden' }`,
    )
    expect(flagged(src)).toEqual([])
  })

  it('accepts a captured requireAdminSection return with an isAdmin check', () => {
    const src = action(`const access = await requireAdminSection('clients')\n  if (!access.isAdmin) return { ok: false, error: 'Forbidden' }`)
    expect(flagged(src)).toEqual([])
  })

  it('accepts the section gate paired with a real role gate', () => {
    expect(flagged(action(`await requireAdmin()\n  await requireAdminSection('clients')`))).toEqual([])
  })

  // canEditSection (write axis) and canSeeClassification (own-classification membership) share the passthrough:
  // neither reads isAdmin, so a classified non-admin clears them.
  it('flags canEditSection ALONE before createAdminClient()', () => {
    const src = action(
      `const access = await getAdminAccess()\n  if (!canEditSection(access, 'deployment')) return { ok: false, error: 'Forbidden' }`,
    )
    expect(flagged(src)).toEqual(['readThing'])
    expect(find(src, 'readThing').sectionOnlyServiceRole).toBe(true)
  })

  it('flags canSeeClassification ALONE before createAdminClient()', () => {
    const src = action(
      `const access = await getAdminAccess()\n  if (!canSeeClassification(access, 'discipline')) return { ok: false, error: 'Forbidden' }`,
    )
    expect(flagged(src)).toEqual(['readThing'])
  })

  it('accepts canEditSection once `.isAdmin` is also read', () => {
    const src = action(
      `const access = await getAdminAccess()\n  if (!access?.isAdmin || !canEditSection(access, 'deployment')) return { ok: false, error: 'Forbidden' }`,
    )
    expect(flagged(src)).toEqual([])
  })

  it('CONTROL — canEditSection alone WITHOUT a service-role client is not flagged', () => {
    const src = `'use server'
export async function readThing(id: string) {
  const access = await getAdminAccess()
  if (!canEditSection(access, 'deployment')) return { ok: false, error: 'Forbidden' }
  const sb = await createClient()
  return sb.from('things').select('*').eq('id', id)
}
`
    expect(flagged(src)).toEqual([])
  })

  it('CONTROL — the same section-only gate WITHOUT a service-role client is not flagged', () => {
    const src = `'use server'
export async function readThing(id: string) {
  const access = await getAdminAccess()
  if (!canViewSection(access, 'manhour-dmc')) return { ok: false, error: 'Forbidden' }
  const sb = await createClient()
  return sb.from('things').select('*').eq('id', id)
}
`
    expect(flagged(src)).toEqual([])
  })

  // #1628: the isAdmin proof is read from the SCRUBBED source (comments and string bodies blanked), so prose naming it proves nothing.
  const sectionGate = `const access = await getAdminAccess()\n  if (!canViewSection(access, 'manhour-dmc')) return { ok: false, error: 'Forbidden' }`

  it('CONTROL — `.isAdmin` named only in a // comment does not count as a proof', () => {
    const src = action(sectionGate, '// access.isAdmin is enforced by the layout')
    expect(flagged(src)).toEqual(['readThing'])
    expect(find(src, 'readThing').sectionOnlyServiceRole).toBe(true)
  })

  it('CONTROL — `.isAdmin` named only in a /* */ comment does not count as a proof', () => {
    const src = action(sectionGate, '/* the layout checks access.isAdmin, and isAdminRole(roles) too */')
    expect(flagged(src)).toEqual(['readThing'])
    expect(find(src, 'readThing').sectionOnlyServiceRole).toBe(true)
  })

  it('CONTROL — `.isAdmin` named only in a string literal does not count as a proof', () => {
    const src = action(sectionGate, "const note = 'access.isAdmin is enforced by the layout'")
    expect(flagged(src)).toEqual(['readThing'])
  })

  it('a real `.isAdmin` read still clears it when a comment sits beside it', () => {
    const src = action(
      `const access = await getAdminAccess()\n  // admins only: the section gate admits classified non-admins\n  if (!access?.isAdmin || !canViewSection(access, 'manhour-dmc')) return { ok: false, error: 'Forbidden' }`,
    )
    expect(flagged(src)).toEqual([])
  })

  it('a string containing // does not swallow the real `.isAdmin` read after it', () => {
    const src = action(
      sectionGate,
      "const base = 'http://example.test'\n  if (!access?.isAdmin) return { ok: false, error: 'Forbidden' }",
    )
    expect(flagged(src)).toEqual([])
  })

  it('a string containing // does not hide a following comment-only mention', () => {
    const src = action(sectionGate, "const base = 'http://example.test' // access.isAdmin is enforced by the layout")
    expect(flagged(src)).toEqual(['readThing'])
  })

  it('finds the service-role client in a same-file helper', () => {
    const src = `'use server'
async function load(id: string) {
  return createAdminClient().from('things').select('*').eq('id', id)
}
export async function readThing(id: string) {
  await requireAdminSection('clients')
  return load(id)
}
`
    expect(flagged(src)).toEqual(['readThing'])
  })

  it('is silenced by the usual authz-ok marker', () => {
    const src = `'use server'
// authz-ok: the section key is admin-only in the registry
export async function readThing(id: string) {
  await requireAdminSection('clients')
  return createAdminClient().from('things').select('*').eq('id', id)
}
`
    expect(flagged(src)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// App Router route handlers (app/**/route.ts) — route-authz plan, Part 1b.
// ---------------------------------------------------------------------------

type RouteExport = Export & {
  unresolvable: string | null
  verdictIgnored: string[]
  serviceRoleImports: string[]
  unresolvableImports: string[]
  reason: string | null
}
type Mods = Record<string, string>
const readerOf = (mods: Mods) => (spec: string) => (spec in mods ? { file: spec, text: mods[spec] } : null)
const routeOf = (src: string, mods?: Mods, file = 'app/api/x/route.ts') =>
  analyzeSource(src, { kind: 'route', file, ...(mods ? { readModule: readerOf(mods) } : {}) }).exports as RouteExport[]
/** What the guard would report for a route module: [method] for each ungated, un-marked export. */
const routeFlagged = (src: string, mods?: Mods) => routeOf(src, mods).filter((e) => !e.gated && !e.optedOut).map((e) => e.name)
const routeFind = (src: string, name: string, mods?: Mods) => routeOf(src, mods).find((e) => e.name === name)!
const actionWith = (src: string, mods: Mods) =>
  analyzeSource(src, { kind: 'action', file: 'app/x/actions.ts', readModule: readerOf(mods) }).exports as RouteExport[]

describe('route modules — discovery', () => {
  it('analyzes a module with no use-server directive and ignores non-method exports', () => {
    const src = `import { requireAdmin } from '@/lib/auth'
export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'
export const maxDuration = 60
export async function GET() {
  await requireAdmin()
  return Response.json({})
}
`
    expect(routeOf(src).map((e) => e.name)).toEqual(['GET'])
    expect(routeFlagged(src)).toEqual([])
    expect(analyzeSource(src, { kind: 'route' }).isServerModule).toBe(false)
  })

  it('flags an ungated GET and an ungated sibling POST separately', () => {
    const src = `export async function GET() { return Response.json({ ok: 1 }) }
export async function POST() { await requireAdmin(); return Response.json({}) }
`
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it('ignores export default (not a Next route handler)', () => {
    expect(routeOf(`export default function handler() { return 1 }`)).toEqual([])
  })

  it('without kind the module is still an action module (needs the directive)', () => {
    expect(analyzeSource(`export async function GET() { return 1 }`).isServerModule).toBe(false)
    expect(analyzeSource(`export async function GET() { return 1 }`).exports).toEqual([])
  })

  it('judges every method name: GET POST PUT PATCH DELETE HEAD OPTIONS', () => {
    const src = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
      .map((m) => `export async function ${m}() { return new Response() }`)
      .join('\n')
    expect(routeFlagged(src)).toEqual(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
  })

  it('judges an exported HEAD / OPTIONS on its own (a gated GET does not cover them)', () => {
    const src = `export async function GET() { await requireAdmin(); return new Response() }
export async function HEAD() { return new Response() }
export async function OPTIONS() { return new Response(null, { status: 204 }) }
`
    expect(routeFlagged(src)).toEqual(['HEAD', 'OPTIONS'])
  })
})

describe('route modules — every export shape is inventoried before any body is resolved', () => {
  const gatedFn = `async function handler() { await requireAdmin(); return new Response() }\n`
  const bareFn = `async function handler() { return new Response() }\n`

  it('`export const GET = localIdentifier` resolves to the same-file declaration (gated)', () => {
    expect(routeFlagged(`${gatedFn}export const GET = handler\n`)).toEqual([])
  })

  it('`export const GET = localIdentifier` resolves to the same-file declaration (ungated)', () => {
    expect(routeFlagged(`${bareFn}export const GET = handler\n`)).toEqual(['GET'])
  })

  it('`export const GET = importedBinding` is unresolvable', () => {
    const src = `import { handler } from './handler'\nexport const GET = handler\n`
    expect(routeFlagged(src)).toEqual(['GET'])
    expect(routeFind(src, 'GET').unresolvable).toMatch(/not declared in this file/)
  })

  it('`export const GET = obj.member` (not a function the guard can read) is unresolvable', () => {
    const src = `import { handlers } from './h'\nexport const GET = handlers.GET\n`
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it('`export { handler as GET, handler as POST }` — the EXPORTED alias is the method; both are judged', () => {
    expect(routeFlagged(`${gatedFn}export { handler as GET, handler as POST }\n`)).toEqual([])
    expect(routeFlagged(`${bareFn}export { handler as GET, handler as POST }\n`)).toEqual(['GET', 'POST'])
  })

  it('`export { handler }` is not a method export (the exported name is `handler`)', () => {
    expect(routeOf(`${bareFn}export { handler }\n`)).toEqual([])
  })

  it('`export { imported as GET }` of an import binding is unresolvable', () => {
    const src = `import { impl } from './impl'\nexport { impl as GET }\n`
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it('`export { GET } from \'…\'` and `export { x as GET } from \'…\'` are re-exports: flagged', () => {
    expect(routeFlagged(`export { GET } from './impl'\n`)).toEqual(['GET'])
    expect(routeFlagged(`export { x as POST } from './impl'\n`)).toEqual(['POST'])
    expect(routeFind(`export { GET } from './impl'\n`, 'GET').unresolvable).toMatch(/re-exported/)
  })

  it('`export * from` is flagged — the methods are unknowable', () => {
    const src = `export * from './impl'\n`
    expect(routeFlagged(src)).toEqual(['*'])
  })

  it('`export * as ns from` exports only `ns` — not a method, not flagged', () => {
    expect(routeOf(`export * as impl from './impl'\n`)).toEqual([])
  })

  it('`export const { GET } = …`, `export var GET` and a multi-declarator export are flagged (F10)', () => {
    expect(routeFlagged(`import h from './h'\nexport const { GET, POST } = h\n`)).toEqual(['GET', 'POST'])
    expect(routeFlagged(`export var GET = async () => new Response()\n`)).toEqual(['GET'])
    // A later declarator is a top-level declaration like any other (R9-B1: read off the syntax tree): its own
    // body is judged — gated here, ungated below.
    expect(routeFlagged(`export const a = 1, GET = async () => { await requireAdmin(); return new Response() }\n`)).toEqual([])
    expect(routeFlagged(`export const a = 1, GET = async () => new Response()\n`)).toEqual(['GET'])
  })

  it('`export const GET = async () => {…}` and a typed arrow are judged', () => {
    expect(routeFlagged(`export const GET = async () => new Response()\n`)).toEqual(['GET'])
    expect(routeFlagged(`export const GET: RouteHandler = async () => { await requireAdmin(); return new Response() }\n`)).toEqual([])
  })

  it('a dynamic import() inside the handler closure is flagged unresolvable (F10)', () => {
    const src = `export async function GET() {
  await requireAdmin()
  const { run } = await import('./run')
  return run()
}
`
    expect(routeFlagged(src)).toEqual(['GET'])
    expect(routeFind(src, 'GET').unresolvable).toMatch(/dynamic import/)
  })

  it('a commented-out export is not an export', () => {
    expect(routeOf(`// export async function GET() {}\n/* export { x as POST } */\n`)).toEqual([])
  })
})

describe('route modules — the authz-ok marker', () => {
  it('on the export line, with a reason', () => {
    const src = `export async function GET() { // authz-ok: public-by-design — health probe
  return new Response()
}
`
    expect(routeFlagged(src)).toEqual([])
    expect(routeFind(src, 'GET').optedOut).toBe(true)
    expect(routeFind(src, 'GET').reason).toMatch(/public-by-design/)
  })

  it('in the comment block above, for a function and a const export', () => {
    expect(routeFlagged(`// authz-ok: public-by-design — clock\nexport async function GET() { return new Response() }\n`)).toEqual([])
    expect(routeFlagged(`// authz-ok: delegates to h in ./h, which calls requireAdmin\nexport const GET = async () => run()\n`)).toEqual([])
  })

  it('without a reason opts nothing out', () => {
    expect(routeFlagged(`// authz-ok:\nexport async function GET() { return new Response() }\n`)).toEqual(['GET'])
    expect(routeFlagged(`/* authz-ok: */\nexport async function GET() { return new Response() }\n`)).toEqual(['GET'])
  })

  it('on an export list statement covers each method in it', () => {
    const src = `async function handler() { return new Response() }
// authz-ok: public-by-design — anonymous status page
export { handler as GET, handler as POST }
`
    expect(routeFlagged(src)).toEqual([])
  })

  it('on a re-export and on `export *`', () => {
    expect(routeFlagged(`// authz-ok: delegates to ./impl, which calls requireAdmin\nexport { GET } from './impl'\n`)).toEqual([])
    expect(routeFlagged(`// authz-ok: delegates to ./impl, which calls requireAdmin\nexport * from './impl'\n`)).toEqual([])
  })

  it('a marker on one export does not cover its sibling', () => {
    const src = `// authz-ok: public-by-design — health
export async function GET() { return new Response() }
export async function POST() { return new Response() }
`
    expect(routeFlagged(src)).toEqual(['POST'])
  })

  it('a marker above one specifier inside a multi-line export list covers that method only', () => {
    const src = `async function a() { return new Response() }
async function b() { return new Response() }
export {
  // authz-ok: public-by-design — ping
  a as GET,
  b as POST,
}
`
    expect(routeFlagged(src)).toEqual(['POST'])
  })
})

describe('route modules — enforcing gates (throw / redirect themselves)', () => {
  const withGate = (call: string) => `export async function GET() {\n  ${call}\n  return Response.json({})\n}\n`

  it.each([
    ['requireAdmin', `await requireAdmin()`],
    ['requireAdminSection', `await requireAdminSection('clients')`],
    ['requireSaOrAdmin', `await requireSaOrAdmin()`],
    ['requireSaSupervisorOrAdmin', `await requireSaSupervisorOrAdmin()`],
    ['requireSupervisorOrAdmin', `await requireSupervisorOrAdmin()`],
    ['requireSupervisorCoverageOrAdmin', `await requireSupervisorCoverageOrAdmin(detId, day)`],
    ['getAdminContext', `await getAdminContext()`],
    ['requireSuperAdmin', `await requireSuperAdmin()`],
  ])('%s passes as a bare call', (_n, call) => {
    expect(routeFlagged(withGate(call))).toEqual([])
  })

  it('requireSaSupervisorOrAdmin also satisfies an action', () => {
    expect(flagged(`'use server'\nexport async function a() { await requireSaSupervisorOrAdmin(); return 1 }`)).toEqual([])
  })

  it('an authentication-only call is not a gate', () => {
    expect(routeFlagged(withGate(`const { data } = await supabase.auth.getUser()`))).toEqual(['GET'])
    expect(routeFind(withGate(`const { data } = await supabase.auth.getUser()`), 'GET').weak).toContain('getUser')
  })

  it('withCronHealth is the gate for the handler it wraps', () => {
    const src = `export const GET = withCronHealth(CRON, async (sb) => {\n  await sb.from('x').select('*')\n  return {}\n})\n`
    expect(routeFlagged(src)).toEqual([])
  })

  it('a gate reached through an aliased import still counts', () => {
    const src = `import { requireAdmin as ensureAdmin } from '@/lib/auth'\nexport async function GET() { await ensureAdmin(); return new Response() }\n`
    expect(routeFlagged(src)).toEqual([])
  })
})

describe('route modules — returned-verdict gates must be ACTED ON (VERDICT_GATES contracts)', () => {
  // [helper, async?, call, denial-test-ok, predicate-from-another-family]
  const ROWS: Array<[string, boolean, string, string, string]> = [
    ['assertCronAuth', false, 'assertCronAuth(request)', 'if (denied) return denied', 'if (!denied.ok) return denied'],
    ['requireAdminExportAccess', true, 'requireAdminExportAccess()', 'if (denied) return denied', 'if (!denied.ok) return denied'],
    ['verifyResendWebhook', false, 'verifyResendWebhook({ payload, headers, secret, nowMs: 1 })', 'if (!denied.ok) return new Response("no", { status: 401 })', 'if (denied instanceof Response) return denied'],
    ['requireSectionView', true, `requireSectionView('reports-sa')`, 'if (!denied.ok) return Response.json({}, { status: 403 })', 'if (denied instanceof Response) return denied'],
    ['requireSectionEdit', true, `requireSectionEdit('clients')`, 'if (!denied.ok) throw new Error("x")', 'if (denied) return denied'],
    ['requireSAScope', true, 'requireSAScope()', 'if (denied.error) return new Response("no", { status: 403 })', 'if (!denied.ok) return denied'],
  ]

  const make = (call: string, awaited: boolean, test: string, between = '') =>
    `export async function GET(request: Request) {\n  const denied = ${awaited ? 'await ' : ''}${call}\n${between}  ${test}\n  const sb = createAdminClient()\n  return Response.json(await sb.from('t').select('*'))\n}\n`

  // "Counts" = the helper is among the gates the closure reached. Asserted on `gates` (not on the
  // verdict) so the section-view / section-edit rows, which are classification-only by design, are
  // tested just as strictly as the strong ones.
  const counts = (src: string, name: string) => routeFind(src, 'GET').gates.includes(name)

  describe.each(ROWS)('%s', (name, isAsync, call, okTest, wrongFamily) => {
    it('counts when the verdict is bound, awaited as needed, and tested as the very next statement', () => {
      expect(counts(make(call, isAsync, okTest), name)).toBe(true)
      expect(routeFind(make(call, isAsync, okTest), 'GET').verdictIgnored).toEqual([])
    })

    it('a bare call (result ignored) is NOT a gate', () => {
      const src = `export async function GET(request: Request) {\n  ${isAsync ? 'await ' : ''}${call}\n  return Response.json({})\n}\n`
      expect(counts(src, name)).toBe(false)
      expect(routeFind(src, 'GET').verdictIgnored).toContain(name)
    })

    it('the test with its exit removed is NOT a gate', () => {
      expect(counts(make(call, isAsync, okTest.replace(/\s*(return|throw)\b.*$/, ' {}')), name)).toBe(false)
      expect(counts(make(call, isAsync, okTest.replace(/(return|throw)\b.*$/, 'console.warn("x")')), name)).toBe(false)
    })

    it('a test from the wrong predicate family is NOT a gate', () => {
      expect(counts(make(call, isAsync, wrongFamily), name)).toBe(false)
    })

    it('an exit that comes AFTER a createAdminClient( / data read is NOT a gate', () => {
      expect(counts(make(call, isAsync, okTest, `  const sb0 = createAdminClient()\n`), name)).toBe(false)
      expect(counts(make(call, isAsync, okTest, `  await supabase.from('t').select('*')\n`), name)).toBe(false)
    })

    if (isAsync) {
      it('a missing await is NOT a gate (a Promise is always truthy / has no .ok)', () => {
        expect(counts(make(call, false, okTest), name)).toBe(false)
      })
    } else {
      it('an unneeded await on the sync helper is harmless', () => {
        expect(counts(make(call, true, okTest), name)).toBe(true)
      })
    }
  })

  it('a block-bodied test whose exit is nested in another condition is NOT a gate', () => {
    const src = make('assertCronAuth(request)', false, 'if (denied) { if (verbose) return denied }')
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it('a block-bodied test with the exit at its top level is a gate', () => {
    expect(routeFlagged(make('assertCronAuth(request)', false, 'if (denied) {\n    console.warn("x")\n    return denied\n  }'))).toEqual([])
  })

  it('an || tail may hold &&, ?., calls and bracketed ternaries/commas (R8-B1)', () => {
    for (const t of [
      'if (denied || a && b) return denied',
      'if (denied || a?.b) return denied',
      'if (denied || (a ? b : c)) return denied',
      'if (denied || f(a, b)) return denied',
      'if (denied || [a, b].length) return denied',
      'if (denied || !a.b.c) return denied',
    ]) {
      expect(counts(make('assertCronAuth(request)', false, t), 'assertCronAuth'), t).toBe(true)
    }
  })

  it('`denied !== null`, `!v.ok || …`, `v.ok === false` and a redirect() exit are accepted', () => {
    expect(counts(make('assertCronAuth(request)', false, 'if (denied !== null) return denied'), 'assertCronAuth')).toBe(true)
    expect(counts(make(`requireSectionView('k')`, true, 'if (!denied.ok || !denied.access.isAdmin) return new Response()'), 'requireSectionView')).toBe(true)
    expect(counts(make(`requireSectionView('k')`, true, 'if (denied.ok === false) return new Response()'), 'requireSectionView')).toBe(true)
    expect(counts(make(`requireSectionView('k')`, true, `if (!denied.ok) redirect('/dashboard')`), 'requireSectionView')).toBe(true)
  })

  describe('the exit must be a real statement-start exit (R1-B3)', () => {
    const cron = (test: string) => make('assertCronAuth(request)', false, test)

    it.each([
      ['an assignment to a name that merely starts with return', "if (denied) { returnTo = '/login' }"],
      ['a brace-less assignment to returnTo', "if (denied) returnTo = '/login'"],
      ['a call to a name that merely starts with throw', 'if (denied) { throwaway() }'],
      ['a redirect() guarded by a short-circuit', "if (denied) { shouldRedirect && redirect('/login') }"],
      ['a redirect() in a ternary branch', "if (denied) { cond ? redirect('/login') : log() }"],
      ['a notFound() in a ternary branch', 'if (denied) { cond ? notFound() : log() }'],
      ['a return inside a nested if block', 'if (denied) {\n    if (verbose) {\n      return denied\n    }\n  }'],
      ['a conditional expression with no exit token', 'if (denied) { cond ? 1 : 2; x = cond || y }'],
      // R2-B1: an exit reached only on some path through a nested control statement.
      ['an else branch on the next line after a nested if block', 'if (denied) {\n    if (verbose) { log() } else\n      return denied\n  }'],
      ['an else branch on the same line after a nested if block', 'if (denied) {\n    if (verbose) { log() } else return denied\n  }'],
      ['an else-block after a nested if block', 'if (denied) {\n    if (verbose) { log() } else {\n      return denied\n    }\n  }'],
      ['an else branch after a brace-less nested if', 'if (denied) {\n    if (verbose) log()\n    else return denied\n  }'],
      ['an else-if chain', 'if (denied) {\n    if (a) { log() } else if (b) {\n      return denied\n    } else\n      return denied\n  }'],
      ['a brace-less nested if with the return on the next line', 'if (denied) {\n    if (verbose)\n      return denied\n  }'],
      ['a brace-less nested if with a multi-line returned object', 'if (denied) {\n    if (verbose) return {\n      error: 1,\n    }\n  }'],
      ['a for loop with the return on the next line', 'if (denied) {\n    for (const x of xs)\n      return denied\n  }'],
      ['a for loop with a same-line return', 'if (denied) { for (const x of xs) return denied }'],
      ['a while loop with the return on the next line', 'if (denied) {\n    while (more())\n      return denied\n  }'],
      ['a while loop with a braced return', 'if (denied) {\n    while (more()) { return denied }\n  }'],
      ['a do-while loop body', 'if (denied) {\n    do { return denied } while (more())\n  }'],
      ['a switch case', 'if (denied) {\n    switch (mode) { case 1: return denied }\n  }'],
      // R3-B1: an operator- or member-leading continuation line must not hide an `else`.
      ['an operator-leading continuation before an else', 'if (denied) {\n    if (verbose)\n      log()\n      && log2();\n    else\n      return denied\n  }'],
      ['a block whose last line continues with && before an else', 'if (denied) {\n    if (x) { a()\n && b() } else\n      return denied\n  }'],
      ['a member-chain continuation before an else', 'if (denied) {\n    if (verbose)\n      logger\n        .info(\'x\')\n    else\n      return denied\n  }'],
      // R3-F1: an exit inside a comment or a string/template literal is not an exit.
      ['a multi-line block comment holding the return', 'if (denied) {\n    /* temporarily off\n    return denied\n    */\n    log()\n  }'],
      ['a line comment holding the return', 'if (denied) {\n    // return denied\n    log()\n  }'],
      ['a template literal holding \\nreturn denied', 'if (denied) {\n    const msg = `x\nreturn denied`\n  }'],
      ['a string holding the return', "if (denied) { log('return denied') }"],
      // Whitelist: any control word, short-circuit, ternary, arrow, label or second exit at depth 0.
      ['a try/catch around the exit', 'if (denied) {\n    try { log() } catch {}\n    return denied\n  }'],
      ['a nullish fallback before the exit', 'if (denied) {\n    x ??= y\n    return denied\n  }'],
      ['a ternary before the exit', 'if (denied) {\n    const r = a ? 1 : 2\n    return denied\n  }'],
      ['a short-circuit before the exit', 'if (denied) {\n    a && b()\n    return denied\n  }'],
      ['an arrow function whose body is the exit', 'if (denied) {\n    const f = () =>\n      redirect(\'/x\')\n    log(f)\n  }'],
      ['a labelled block', 'if (denied) {\n    out: { log() }\n    return denied\n  }'],
      ['two exits', 'if (denied) {\n    return denied\n    return other\n  }'],
      ['an exit that is not last', 'if (denied) {\n    return denied;\n    log()\n  }'],
      ['a block without any exit', 'if (denied) {\n    log()\n  }'],
      ['a lone non-exit statement after a stray semicolon', 'if (denied) ; return denied'],
      // Previously accepted (a nested conditional statement BEFORE an unconditional exit); the
      // whitelist rejects every depth-0 control statement rather than reasoning about them.
      ['a conditional statement before the exit', 'if (denied) {\n    if (verbose) { log() } else\n      log2()\n    return denied\n  }'],
      ['a for loop before the exit', 'if (denied) {\n    for (const x of xs)\n      log(x)\n    return denied\n  }'],
      ['an else-if chain before the exit', 'if (denied) {\n    if (a) { log() } else if (b) log2()\n    return denied\n  }'],
      ['a multi-line-return if before the exit', 'if (denied) {\n    if (verbose) return {\n      error: 1,\n    }\n    return denied\n  }'],
      // R4-B1: a jump statement makes the final exit unreachable.
      ['a break before the exit', 'if (denied) {\n    break\n    return denied\n  }'],
      ['a break; before the exit', 'if (denied) { break; return denied }'],
      ['a continue before the exit', 'if (denied) { continue; return denied }'],
      ['a labelled continue before the exit', 'if (denied) { continue outer; return denied }'],
      ['a labelled break before the exit', 'if (denied) { break outer; return denied }'],
      ['a break inside a do-while that wraps the whole check', 'if (denied) { log(); break\n    return denied }'],
      ['a while loop before the exit', "if (denied) {\n    while (more()) { step() }\n    throw new Error('x')\n  }"],
      // R8-B1: the tail after `||` must not be able to make a truthy `denied` skip the exit.
      ['a ternary in the || tail that never exits', 'if (denied || true ? false : false) return denied'],
      ['a ternary in the || tail that picks a variable', 'if (denied || skip ? false : denied) return denied'],
      ['a comma in the || tail', 'if (denied || a, false) return denied'],
      ['a comma after a parenthesised || tail', 'if (denied || (a), false) return denied'],
      ['a !ok test with a ternary || tail', 'if (!denied || x ? false : true) return denied'],
    ])('%s is NOT an enforced denial', (_label, test) => {
      expect(routeFlagged(cron(test))).toEqual(['GET'])
    })

    it('real exits still count: return, bare return, throw, redirect(), permanentRedirect(), notFound()', () => {
      for (const t of [
        'if (denied) return denied',
        'if (denied) { return }',
        'if (denied) { log(); return denied }',
        "if (denied) throw new Error('x')",
        "if (denied) { redirect('/login') }",
        "if (denied) { permanentRedirect('/login') }",
        'if (denied) { notFound() }',
        'if (denied) {\n    log()\n    return denied\n  }',
        // Plain statements before the one final exit.
        'if (denied) {\n    const x: string = \'a\'\n    log(x?.length, a && b)\n    return denied\n  }',
        "if (denied) { redirect('/dashboard') }",
        'if (denied) { return new Response(null, { status: 403 }); }',
        'if (denied) {\n    return Response.json(\n      { error: 1 },\n      { status: 403 },\n    )\n  }',
        "if (denied) throw new Error('Forbidden')",
        // Names that merely start with break/continue are plain identifiers.
        'if (denied) {\n    breakdown(continueUrl)\n    return denied\n  }',
      ]) {
        expect(routeFlagged(cron(t)), t).toEqual([])
      }
    })
  })

  it('R4-B1: a break/continue around the check keeps the protected work reachable (Codex trace)', () => {
    for (const jump of ['break', 'continue']) {
      const src = `export async function GET(request: Request) {\n  do {\n    const denied = assertCronAuth(request)\n    if (denied) { ${jump}; return denied }\n  } while (false)\n  return Response.json(await createAdminClient().from('t').select('*'))\n}\n`
      expect(routeFind(src, 'GET').verdictIgnored, jump).toContain('assertCronAuth')
      expect(routeFlagged(src), jump).toEqual(['GET'])
    }
  })

  describe('regex literals cannot desync the denial check (R4-F1)', () => {
    // The handler ends right after the protected return, so the only exit after a desynced block is that return;
    // the trailing regex holds the \} that balances a regex-hidden \{ so the old scanner closed the handler at it.
    const cron = (test: string) =>
      `export async function GET(request: Request) {\n  const denied = assertCronAuth(request)\n  ${test}\n  return sensitiveData\n}\nconst CLOSE = /\\}/\n`

    it.each([
      // Fable trace 1: the unbalanced \{ inside the regex used to close the block at the function's }.
      ['an unbalanced brace in a regex, then an open return', 'if (denied) { x = /^\\{/ }'],
      // Fable trace 2: the apostrophe used to blank the nested if.
      ['an apostrophe regex hiding a nested conditional return', "if (denied) { x = /'/; if (a) return denied }"],
      ['a double-quote regex hiding a nested conditional return', 'if (denied) { x = /"/; if (a) return denied }'],
      ['a backtick regex hiding a nested conditional return', 'if (denied) { x = /`/; if (a) return denied }'],
      ['a closing-brace regex', 'if (denied) { x = /}/; if (a) return denied }'],
      ['a regex after a close paren the scanner cannot classify', "if (denied) { x = (y) /'/; if (a) return denied }"],
      ['a division in the block', 'if (denied) { x = a / b; return denied }'],
      ['a regex test with a clean return (any / in a denial block is rejected)', 'if (denied) { log(/x/.test(y)); return denied }'],
    ])('%s is NOT an enforced denial', (_label, test) => {
      const e = routeFind(cron(test), 'GET')
      // Either the verdict is ignored, or the scrubbed body is so unbalanced the function cannot be located (also flagged).
      expect(e.verdictIgnored.includes('assertCronAuth') || e.unresolvable !== null).toBe(true)
      expect(routeFlagged(cron(test))).toEqual(['GET'])
    })

    describe('/> and </ where an expression is expected are regex literals (R5-F1)', () => {
      // The regex's { (or }) used to stay live, so findBody ran the ungated GET over the sibling POST's gate.
      it.each([
        ['a /> regex', "const x = s.replace(/>{/g, '')", "const y = s.replace(/>}/g, '')"],
        ['a </ regex', 'const n = a</{/.source.length', 'const m = a</}/.source.length'],
        ['a </b> less-than-then-regex', 'const n = a</b>{/.source.length', 'const m = a</b>}/.source.length'],
        ['a </ b> less-than-then-regex', 'const n = a</ b>{/.source.length', 'const m = a</ b>}/.source.length'],
        ['a </> less-than-then-regex', 'const n = a</>{/.source.length', 'const m = a</>}/.source.length'],
      ])('%s cannot hide an ungated GET behind a sibling POST gate', (_label, open, close) => {
        const src = `export async function GET(request: Request) {
    ${open}
    return Response.json(await createAdminClient().from('t').select('*'))
  }
  export async function POST(request: Request) {
    const denied = assertCronAuth(request)
    if (denied) return denied
    return Response.json(1)
  }
  ${close}
  `
        expect(routeFlagged(src)).toContain('GET')
      })
    })

    describe('template-literal TYPES are not code (R6-F1)', () => {
      // A `{${string}` type used to keep its { live (TemplateHead leaf), so findBody ran the ungated GET over the sibling POST's gate.
      const routes = (inGet: string, tail: string) => `export async function GET(request: Request) {
    ${inGet}
    return Response.json(await createAdminClient().from('t').select('*'))
  }
  export async function POST(request: Request) {
    const denied = assertCronAuth(request)
    if (denied) return denied
    return Response.json(1)
  }
  ${tail}
  `
      it.each([
        ['an open brace in the head', 'type W = `{${string}`', 'type V = `}${string}`'],
        ['an open brace in a middle piece', 'type W = `a${string}{${number}b`', 'type V = `a${string}}${number}b`'],
        ['an open brace in the tail', 'type W = `${string}{`', 'type V = `${string}}`'],
        ['a quote in the head', "type W = `'${string}`", "type V = `${string}'`"],
      ])('%s cannot hide an ungated GET behind a sibling POST gate', (_label, open, close) => {
        expect(routeFlagged(routes(open, close))).toContain('GET')
      })

      it('a balanced template type inside a gated GET stays gated (no false positive)', () => {
        const src = `export async function GET(request: Request) {
    const denied = assertCronAuth(request)
    if (denied) return denied
    type W = \`{\${string}}\`
    return Response.json(1)
  }
  `
        expect(routeFlagged(src)).toEqual([])
      })
    })

    describe('JSX text is not code (R5-F1 class)', () => {
      const tsx = (src: string) => routeOf(src, undefined, 'app/api/x/route.tsx')
      const flaggedTsx = (src: string) => tsx(src).filter((e) => !e.gated && !e.optedOut).map((e) => e.name)
      const withGet = (jsxLine: string) => `export async function GET(request: Request) {
    const view = (
      ${jsxLine}
    )
    return Response.json(await createAdminClient().from('t').select('*'), { view })
  }
  export async function POST(request: Request) {
    const denied = assertCronAuth(request)
    if (denied) return denied
    return Response.json(1)
  }
  `
      it.each([
        ['an apostrophe', "<p>it's {x}</p>"],
        ['a backtick', '<p>`</p>'],
        ['a gate call spelled out', '<p>assertCronAuth(request)</p>'],
        ['a gate call with a denial test spelled out', '<p>const denied = assertCronAuth(request); if (denied) return denied</p>'],
        ['an entity and a comparison', '<p>a &gt; b, 1 &lt; 2</p>'],
      ])('%s in JSX text leaves the ungated GET flagged', (_label, jsxLine) => {
        expect(flaggedTsx(withGet(jsxLine))).toEqual(['GET'])
      })

      it('a backtick in JSX text does not swallow the sibling POST (it is still found, and gated)', () => {
        const src = withGet('<p>`</p>').replace('return Response.json(1)', 'return Response.json(`a ${1}`)')
        expect(tsx(src).map((e) => `${e.name}:${e.gated}`)).toEqual(['GET:false', 'POST:true'])
      })

      it('a valid .tsx handler with JSX and a real gate stays unflagged', () => {
        const src = `export async function GET(request: Request) {
    const denied = assertCronAuth(request)
    if (denied) return denied
    const view = <p className="a">it's {String(1)} \`ok\`</p>
    return Response.json({ view })
  }
  `
        expect(flaggedTsx(src)).toEqual([])
      })
    })

    it('a file that does not parse cleanly is reported ungated and unresolvable (fail closed)', () => {
      const src = `export async function GET(request: Request) {
    const denied = assertCronAuth(request)
    if (denied) return denied
    return Response.json({ a: (1 )
  }
  export async function POST(request: Request) {
    return Response.json(1)
  }
  `
      // The tree's error recovery may swallow a later statement (here the unclosed paren takes POST), so only
      // what survives is listed; every listed export is still ungated, unresolvable and un-opt-out-able.
      const out = routeOf(src)
      expect(out.map((e) => e.name)).toContain('GET')
      for (const e of out) {
        expect(e.gated).toBe(false)
        expect(e.unresolvable).toMatch(/does not parse cleanly/)
      }
      expect(routeFlagged(src)).toContain('GET')
    })

    it('a syntax error local to one handler still lists every export, all unresolvable', () => {
      const src = `export async function GET(request: Request) {
    const denied = assertCronAuth(request)
    if (denied) return denied
    const = 1
    return Response.json(1)
  }
  export async function POST(request: Request) {
    return Response.json(1)
  }
  `
      const out = routeOf(src)
      expect(out.map((e) => e.name).sort()).toEqual(['GET', 'POST'])
      for (const e of out) expect(e.unresolvable).toMatch(/does not parse cleanly/)
      expect(routeFlagged(src).sort()).toEqual(['GET', 'POST'])
    })

    it('an action module that does not parse cleanly is reported ungated and unresolvable (fail closed)', () => {
      const src = "'use server'\nexport async function a() {\n  await requireAdmin()\n  return { ok: ( }\n}\n"
      const out = (analyzeSource(src, { kind: 'action', file: 'app/x/actions.ts' }) as Result & { exports: RouteExport[] }).exports
      expect(out.length).toBeGreaterThan(0)
      for (const e of out) {
        expect(e.gated).toBe(false)
        expect(e.unresolvable).toMatch(/does not parse cleanly/)
      }
    })

    it('the plain shape without a slash is still a gate', () => {
      expect(routeFlagged(cron('if (denied) {\n    log(1)\n    return denied\n  }'))).toEqual([])
    })

    it('a regex ELSEWHERE in the handler does not stop a plain denial from counting', () => {
      const src = `export async function GET(request: Request) {\n  const q = (new URL(request.url).searchParams.get('q') ?? '').replace(/'/g, '').replace(/{/g, '')\n  const denied = assertCronAuth(request)\n  if (denied) return denied\n  return Response.json(await createAdminClient().from('t').select('*'))\n}\n`
      expect(routeFlagged(src)).toEqual([])
    })
  })

  it('ok-field verdicts: the plain early-return shapes real routes use are accepted', () => {
    for (const t of [
      "if (!denied.ok) throw new Error('Forbidden')",
      'if (!denied.ok) { log(); return denied }',
      "if (!denied.ok) { redirect('/dashboard') }",
    ]) {
      expect(counts(make(`requireSectionView('k')`, true, t), 'requireSectionView'), t).toBe(true)
    }
  })

  it('`if (denied && other)` weakens the test and is NOT accepted', () => {
    expect(routeFlagged(make('assertCronAuth(request)', false, 'if (denied && other) return denied'))).toEqual(['GET'])
  })

  it('an inverted test (`if (!denied) return`) is NOT a gate for a response-or-null helper', () => {
    expect(routeFlagged(make('assertCronAuth(request)', false, 'if (!denied) return denied'))).toEqual(['GET'])
  })

  it('a typed binding and an aliased import are recognised', () => {
    const src = `import { assertCronAuth as cronAuth } from '@/lib/cron/auth'
export async function GET(request: Request) {
  const denied: Response | null = cronAuth(request)
  if (denied) return denied
  return Response.json({})
}
`
    expect(routeFlagged(src)).toEqual([])
  })

  it('a verdict gate acted on is a strong gate: it satisfies a service-role read', () => {
    const src = make('requireAdminExportAccess()', true, 'if (denied) return denied')
    expect(routeFind(src, 'GET').sectionOnlyServiceRole).toBe(false)
    expect(routeFind(src, 'GET').gated).toBe(true)
  })

  it('a section-view verdict acted on is classification-only (still needs a role gate)', () => {
    const src = `export async function GET() {
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return new Response('no', { status: 403 })
  return Response.json({})
}
`
    expect(routeFlagged(src)).toEqual(['GET'])
    expect(routeFind(src, 'GET').classificationOnly).toBe(true)
    expect(routeFlagged(src.replace('const view', 'await requireSaOrAdmin()\n  const view'))).toEqual([])
  })
})

describe('route modules — route-only gates are kind-isolated', () => {
  it('an ACTION calling assertCronAuth / verifyResendWebhook / withCronHealth still has no gate', () => {
    expect(flagged(`'use server'\nexport async function a(r: Request) { const d = assertCronAuth(r); if (d) return d; return 1 }`)).toEqual(['a'])
    expect(flagged(`'use server'\nexport async function a() { const v = verifyResendWebhook({}); if (!v.ok) return 1; return 2 }`)).toEqual(['a'])
    expect(flagged(`'use server'\nexport const a = withCronHealth(CRON, async () => ({}))`)).toEqual(['a'])
  })

  it('actions keep presence semantics for the shared verdict helpers (no verdict flips)', () => {
    // A bare call still counts for an action: requireAdminExportAccess is strong, requireSectionView classification-only.
    expect(flagged(`'use server'\nexport async function a() { await requireAdminExportAccess(); return 1 }`)).toEqual([])
    expect(flagged(`'use server'\nexport async function a() { await requireSectionView('k'); return 1 }`)).toEqual(['a'])
  })

  it('the same bare call is NOT a gate in a route', () => {
    expect(routeFlagged(`export async function GET() { await requireAdminExportAccess(); return new Response() }`)).toEqual(['GET'])
  })
})

describe('route modules — same-file helper inheritance (F3)', () => {
  const helper = `async function authorize(): Promise<Response | null> {
  try {
    await requireSaOrAdmin()
  } catch {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }
  return null
}
`
  it('passes when the caller acts on the helper`s returned denial', () => {
    const src = `${helper}export async function GET() {
  const denied = await authorize()
  if (denied) return denied
  return Response.json({})
}
`
    expect(routeFlagged(src)).toEqual([])
  })

  it('FAILS when the caller`s `if` is removed', () => {
    const src = `${helper}export async function GET() {
  const denied = await authorize()
  return Response.json({ denied })
}
`
    expect(routeFlagged(src)).toEqual(['GET'])
    expect(routeFind(src, 'GET').verdictIgnored).toContain('authorize')
  })

  it('FAILS when the caller does not await an async helper', () => {
    const src = `${helper}export async function GET() {
  const denied = authorize()
  if (denied) return denied
  return Response.json({})
}
`
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it('FAILS when the helper is called as a bare statement', () => {
    expect(routeFlagged(`${helper}export async function GET() {\n  await authorize()\n  return Response.json({})\n}\n`)).toEqual(['GET'])
  })

  it('a helper that returns a verdict-gate denial binding inherits the response-or-null row', () => {
    const src = `function authorize(request: Request) {
  const denied = assertCronAuth(request)
  if (denied) return denied
  return null
}
export async function GET(request: Request) {
  const d = authorize(request)
  return Response.json({ d })
}
export async function POST(request: Request) {
  const d = authorize(request)
  if (d) return d
  return Response.json({})
}
`
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it('a Response|null helper that holds no gate does not make its caller gated', () => {
    const src = `async function validate(): Promise<Response | null> { return null }
export async function GET() {
  const denied = await validate()
  if (denied) return denied
  return Response.json({})
}
`
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it('the inner verdict gate of the helper must itself be acted on', () => {
    const src = `async function authorize(): Promise<Response | null> {
  await requireAdminExportAccess()
  return null
}
export async function GET() {
  const denied = await authorize()
  if (denied) return denied
  return Response.json({})
}
`
    expect(routeFlagged(src)).toEqual(['GET'])
  })
})

describe('route modules — same-file wrappers whose verdict a caller can ignore (R1-B2)', () => {
  const read = `  const sb = createAdminClient()\n  return Response.json(await sb.from('t').select('*'))\n`

  describe('an {ok} gate wrapped by an inferred-return helper', () => {
    const helper = `async function authorize() {
  const v = await requireAdminSectionEdit('clients', 'export')
  if (!v.ok) return v
  return v
}
`
    it('a caller that ignores the wrapper verdict does NOT inherit the gate', () => {
      const src = `${helper}export async function GET() {\n  await authorize()\n${read}}\n`
      expect(routeFlagged(src)).toEqual(['GET'])
      expect(routeFind(src, 'GET').verdictIgnored).toContain('authorize')
    })

    it('binding the verdict without testing .ok is not enough either', () => {
      const src = `${helper}export async function GET() {\n  const v = await authorize()\n${read}}\n`
      expect(routeFlagged(src)).toEqual(['GET'])
    })

    it('a caller that tests .ok as the very next statement and exits inherits the gate', () => {
      const src = `${helper}export async function GET() {\n  const v = await authorize()\n  if (!v.ok) return Response.json({}, { status: 403 })\n${read}}\n`
      expect(routeFlagged(src)).toEqual([])
    })

    it('a caller that tests .ok but does not exit is not a gate', () => {
      const src = `${helper}export async function GET() {\n  const v = await authorize()\n  if (!v.ok) console.warn('x')\n${read}}\n`
      expect(routeFlagged(src)).toEqual(['GET'])
    })

    it('a caller that forgets to await the async wrapper is not a gate', () => {
      const src = `${helper}export async function GET() {\n  const v = authorize()\n  if (!v.ok) return Response.json({}, { status: 403 })\n${read}}\n`
      expect(routeFlagged(src)).toEqual(['GET'])
    })

    it('a wrapper that returns a field of the verdict is not a verdict helper', () => {
      const src = `async function whoAmI() {
  const v = await requireAdminSectionEdit('clients', 'export')
  if (!v.ok) throw new Error('no')
  return v.access
}
export async function GET() {
  await whoAmI()
${read}}
`
      expect(routeFlagged(src)).toEqual([])
    })
  })

  describe('a `function` declaration body is never read as an initializer head (R2-F2)', () => {
    // The helper THROWS on denial (a real gate, nothing to act on). Its body merely contains
    // text the initializer-head scan would mistake for a return annotation or an async arrow.
    const throwing = (first: string) => `async function authorize() {
  ${first}
  if (flag()) { log() }
  await requireSaOrAdmin()
  return 1
}
`
    it.each([
      ['a leading `let r: Response | null = null`', 'let r: Response | null = null'],
      ['a leading `let r: { ok: true } | null = null`', 'let r: { ok: true } | null = null'],
      ['a leading nested `const run = async () =>`', 'const run = async () => 1'],
    ])('a throwing helper starting with %s is NOT a verdict helper', (_label, first) => {
      const src = `${throwing(first)}export async function GET() {\n  await authorize()\n${read}}\n`
      expect(routeFlagged(src)).toEqual([])
      expect(routeFind(src, 'GET').verdictIgnored ?? []).not.toContain('authorize')
    })

    it('a SYNC verdict helper with a nested async arrow in its body is not made async', () => {
      const src = `function authorize(request: Request) {
  const run = async () => 1
  if (flag()) { log() }
  const denied = assertCronAuth(request)
  if (denied) return denied
  return null
}
export async function GET(request: Request) {
  const denied = authorize(request)
  if (denied) return denied
${read}}
`
      expect(routeFlagged(src)).toEqual([])
    })

    it('a function declaration whose own signature says Response | null still is one', () => {
      const src = `async function authorize(): Promise<Response | null> {\n  const e = await requireAdminExportAccess()\n  return null\n}\nexport async function GET() {\n  await authorize()\n${read}}\n`
      expect(routeFlagged(src)).toEqual(['GET'])
    })
  })

  describe('a typed const arrow with the return annotation in the initializer head', () => {
    const helper = `const authorize = async (): Promise<Response | null> => {
  try {
    await requireSaOrAdmin()
  } catch {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }
  return null
}
`
    it('a caller that ignores the verdict does NOT inherit the gate', () => {
      const src = `${helper}export async function GET() {\n  await authorize()\n${read}}\n`
      expect(routeFlagged(src)).toEqual(['GET'])
      expect(routeFind(src, 'GET').verdictIgnored).toContain('authorize')
    })

    it('a caller that acts on the verdict inherits the gate', () => {
      const src = `${helper}export async function GET() {\n  const denied = await authorize()\n  if (denied) return denied\n${read}}\n`
      expect(routeFlagged(src)).toEqual([])
    })

    it('the same holds for a non-async arrow, a function expression and an {ok} annotation', () => {
      const sync = `const authorize = (): Response | null => {\n  try { assertCronAuth() } catch { return Response.json({}, { status: 403 }) }\n  return null\n}\n`
      expect(routeFlagged(`${sync}export async function GET() {\n  authorize()\n${read}}\n`)).toEqual(['GET'])
      const expr = helper.replace('async (): Promise<Response | null> =>', 'async function (): Promise<Response | null>')
      expect(routeFlagged(`${expr}export async function GET() {\n  await authorize()\n${read}}\n`)).toEqual(['GET'])
      const okAnn = `const authorize = async (): Promise<{ ok: true } | { ok: false }> => {\n  await requireSaOrAdmin()\n  return { ok: true }\n}\n`
      expect(routeFlagged(`${okAnn}export async function GET() {\n  await authorize()\n${read}}\n`)).toEqual(['GET'])
      expect(routeFlagged(`${okAnn}export async function GET() {\n  const v = await authorize()\n  if (!v.ok) return new Response()\n${read}}\n`)).toEqual([])
    })
  })
})

describe('route modules — a section gate before a service-role read', () => {
  const route = (gate: string) => `export async function GET() {
  ${gate}
  const admin = createAdminClient()
  return Response.json(await admin.from('t').select('*'))
}
`
  it('flags requireAdminSection ALONE before createAdminClient() in the same file', () => {
    const src = route(`await requireAdminSection('clients')`)
    expect(routeFlagged(src)).toEqual(['GET'])
    expect(routeFind(src, 'GET').sectionOnlyServiceRole).toBe(true)
  })

  it('accepts it once `.isAdmin` is read off the access', () => {
    expect(routeFlagged(route(`const access = await requireAdminSection('clients')\n  if (!access.isAdmin) return new Response('no', { status: 403 })`))).toEqual([])
  })

  it('accepts it with a real role gate', () => {
    expect(routeFlagged(route(`await requireAdmin()\n  await requireAdminSection('clients')`))).toEqual([])
  })

  it('CONTROL: `.isAdmin` only in a comment or a string proves nothing', () => {
    expect(routeFlagged(route(`await requireAdminSection('clients')\n  // access.isAdmin is checked elsewhere`))).toEqual(['GET'])
    expect(routeFlagged(route(`await requireAdminSection('clients')\n  const note = 'access.isAdmin'`))).toEqual(['GET'])
  })

  it('a section gate with no service-role client anywhere passes (RLS binds the session client)', () => {
    expect(routeFlagged(`export async function GET() {\n  await requireAdminSection('clients')\n  return Response.json(await supabase.from('t').select('*'))\n}\n`)).toEqual([])
  })
})

describe('one import level — a classification-axis gate in front of a service-role loader (F2)', () => {
  const handler = (imp: string, call: string, gate = `await requireAdminSection('clients')`) => `${imp}
export async function GET() {
  ${gate}
  const rows = await ${call}
  return Response.json(rows)
}
`
  const LOADER = `import { createAdminClient } from '@/lib/supabase/admin'\nexport async function loadRows() { return createAdminClient().from('t').select('*') }\n`
  const CLEAN = `import { createClient } from '@/lib/supabase/server'\nexport async function loadRows() { return (await createClient()).from('t').select('*') }\n`

  it('flags a route whose imported loader constructs the service-role client', () => {
    const src = handler(`import { loadRows } from '@/lib/x/loader'`, 'loadRows()')
    const e = routeFind(src, 'GET', { '@/lib/x/loader': LOADER })
    expect(e.gated).toBe(false)
    expect(e.sectionOnlyServiceRole).toBe(true)
    expect(e.serviceRoleImports).toEqual(['@/lib/x/loader'])
  })

  it('flags an ACTION the same way (both kinds)', () => {
    const src = `'use server'\n` + handler(`import { loadRows } from '@/lib/x/loader'`, 'loadRows()').replace('export async function GET', 'export async function readThing')
    const e = actionWith(src, { '@/lib/x/loader': LOADER }).find((x) => x.name === 'readThing')!
    expect(e.gated).toBe(false)
    expect(e.sectionOnlyServiceRole).toBe(true)
    expect(e.serviceRoleImports).toEqual(['@/lib/x/loader'])
  })

  it('a loader without a service-role client passes', () => {
    expect(routeFlagged(handler(`import { loadRows } from '@/lib/x/loader'`, 'loadRows()'), { '@/lib/x/loader': CLEAN })).toEqual([])
  })

  it('CONTROL: `createAdminClient(` only in a comment (or string) of the loader passes', () => {
    const commented = `// we deliberately never call createAdminClient() here\nexport async function loadRows() { return 1 }\n`
    const stringy = `export async function loadRows() { return 'createAdminClient()' }\n`
    const src = handler(`import { loadRows } from '@/lib/x/loader'`, 'loadRows()')
    expect(routeFlagged(src, { '@/lib/x/loader': commented })).toEqual([])
    expect(routeFlagged(src, { '@/lib/x/loader': stringy })).toEqual([])
  })

  it('a loader that only imports the admin client module counts', () => {
    const importsOnly = `import { createAdminClient as mk } from '@/lib/supabase/admin'\nexport async function loadRows() { return mk() }\n`
    expect(routeFlagged(handler(`import { loadRows } from '@/lib/x/loader'`, 'loadRows()'), { '@/lib/x/loader': importsOnly })).toEqual(['GET'])
  })

  it('a loader that imports lib/employees/pii-lookup (service-role by contract) counts', () => {
    const pii = `import { loadEmployeePii } from '@/lib/employees/pii-lookup'\nexport async function loadRows() { return loadEmployeePii([]) }\n`
    expect(routeFlagged(handler(`import { loadRows } from '@/lib/x/loader'`, 'loadRows()'), { '@/lib/x/loader': pii })).toEqual(['GET'])
    expect(SERVICE_ROLE_MODULES.has('@/lib/employees/pii-lookup')).toBe(true)
  })

  it('calling pii-lookup directly from the handler counts too', () => {
    const pii = `import { createAdminClient } from '@/lib/supabase/admin'\nexport async function loadEmployeePii() { return createAdminClient() }\n`
    expect(routeFlagged(handler(`import { loadEmployeePii } from '@/lib/employees/pii-lookup'`, 'loadEmployeePii([])'), { '@/lib/employees/pii-lookup': pii })).toEqual(['GET'])
  })

  it('a role check (`.isAdmin`, requireAdmin) makes the loader fine', () => {
    const src = handler(`import { loadRows } from '@/lib/x/loader'`, 'loadRows()', `await requireAdmin()\n  await requireAdminSection('clients')`)
    expect(routeFlagged(src, { '@/lib/x/loader': LOADER })).toEqual([])
    const src2 = handler(`import { loadRows } from '@/lib/x/loader'`, 'loadRows()', `const a = await requireAdminSection('clients')\n  if (!a.isAdmin) return new Response('no')`)
    expect(routeFlagged(src2, { '@/lib/x/loader': LOADER })).toEqual([])
  })

  it('a gate on the role axis is not second-guessed: requireAdmin alone + service-role loader passes', () => {
    expect(routeFlagged(handler(`import { loadRows } from '@/lib/x/loader'`, 'loadRows()', `await requireAdmin()`), { '@/lib/x/loader': LOADER })).toEqual([])
  })

  it('an import that is never called does not count', () => {
    const src = `import { loadRows } from '@/lib/x/loader'\nexport async function GET() {\n  await requireAdminSection('clients')\n  return Response.json({})\n}\n`
    expect(routeFlagged(src, { '@/lib/x/loader': LOADER })).toEqual([])
  })

  it('a package import (not @/ or relative) is ignored', () => {
    const src = handler(`import { loadRows } from 'some-package'`, 'loadRows()')
    expect(routeFlagged(src, { 'some-package': LOADER })).toEqual([])
  })

  it('a type-only import is ignored', () => {
    const src = `import type { loadRows } from '@/lib/x/loader'\nexport async function GET() {\n  await requireAdminSection('clients')\n  return Response.json(loadRows())\n}\n`
    expect(routeFlagged(src, { '@/lib/x/loader': LOADER })).toEqual([])
  })

  it('a relative specifier is resolved too', () => {
    const src = handler(`import { loadRows } from './loader'`, 'loadRows()')
    expect(routeFlagged(src, { './loader': LOADER })).toEqual(['GET'])
  })

  it('a DEFAULT import is followed', () => {
    const def = `import { createAdminClient } from '@/lib/supabase/admin'\nexport default async function loadRows() { return createAdminClient() }\n`
    expect(routeFlagged(handler(`import loadRows from '@/lib/x/loader'`, 'loadRows()'), { '@/lib/x/loader': def })).toEqual(['GET'])
    expect(routeFlagged(handler(`import loadRows from '@/lib/x/loader'`, 'loadRows()'), { '@/lib/x/loader': CLEAN })).toEqual([])
  })

  it('a NAMESPACE import is followed', () => {
    const src = handler(`import * as loader from '@/lib/x/loader'`, 'loader.loadRows()')
    expect(routeFlagged(src, { '@/lib/x/loader': LOADER })).toEqual(['GET'])
    expect(routeFlagged(src, { '@/lib/x/loader': CLEAN })).toEqual([])
  })

  it('a default + named combined import is followed for both bindings', () => {
    const src = handler(`import base, { loadRows } from '@/lib/x/loader'`, 'loadRows()')
    expect(routeFlagged(src, { '@/lib/x/loader': LOADER })).toEqual(['GET'])
  })

  describe('barrels are followed ONE hop', () => {
    const src = handler(`import { loadRows } from '@/lib/x'`, 'loadRows()')

    it('named re-export -> the module that provides it', () => {
      const mods = { '@/lib/x': `export { loadRows } from '@/lib/x/loader'\n`, '@/lib/x/loader': LOADER }
      expect(routeFlagged(src, mods)).toEqual(['GET'])
      expect(routeFlagged(src, { ...mods, '@/lib/x/loader': CLEAN })).toEqual([])
    })

    it('an aliased named re-export follows the original name', () => {
      const mods = { '@/lib/x': `export { rows as loadRows } from '@/lib/x/loader'\n`, '@/lib/x/loader': LOADER.replace('loadRows', 'rows') }
      expect(routeFlagged(src, mods)).toEqual(['GET'])
    })

    it('`export *` -> narrowed to the star target that really defines the name', () => {
      const mods = {
        '@/lib/x': `export * from '@/lib/x/a'\nexport * from '@/lib/x/b'\n`,
        '@/lib/x/a': `import { createAdminClient } from '@/lib/supabase/admin'\nexport function other() { return createAdminClient() }\n`,
        '@/lib/x/b': `export async function loadRows() { return 1 }\n`,
      }
      expect(routeFlagged(src, mods)).toEqual([])
      expect(routeFlagged(src, { ...mods, '@/lib/x/b': LOADER })).toEqual(['GET'])
    })

    it('a second barrel hop is UNRESOLVABLE -> a finding (unless marked)', () => {
      const mods = {
        '@/lib/x': `export * from '@/lib/x/inner'\n`,
        '@/lib/x/inner': `export * from '@/lib/x/loader'\n`,
        '@/lib/x/loader': LOADER,
      }
      const e = routeFind(src, 'GET', mods)
      expect(e.gated).toBe(false)
      expect(e.unresolvableImports).toEqual(['@/lib/x/inner'])
      expect(routeFlagged(src.replace('export async function GET', '// authz-ok: loadRows reads through the session client; verified in ./loader\nexport async function GET'), mods)).toEqual([])
    })

    it('a module the guard cannot read is UNRESOLVABLE for a classification-only gate', () => {
      expect(routeFlagged(src, {})).toEqual(['GET'])
      expect(routeFind(src, 'GET', {}).unresolvableImports).toEqual(['@/lib/x'])
    })
  })

  it('without a module reader the rule is off (the legacy in-file behaviour)', () => {
    expect(routeFlagged(handler(`import { loadRows } from '@/lib/x/loader'`, 'loadRows()'))).toEqual([])
  })

  it('the finding text names the loader', () => {
    const src = handler(`import { loadRows } from '@/lib/x/loader'`, 'loadRows()')
    expect(describeFinding(routeFind(src, 'GET', { '@/lib/x/loader': LOADER }))).toMatch(/one import away: @\/lib\/x\/loader/)
  })
})

describe('getAdminAccess + a privilege read (F9)', () => {
  const act = (read: string) => `'use server'
export async function readThing() {
  const access = await getAdminAccess()
  ${read}
  const admin = createAdminClient()
  return admin.from('t').select('*')
}
`
  it('a CLASSIFICATION read (`.classifications`) before a service-role read is classification-axis: flagged', () => {
    const src = act(`if (!access || !access.classifications.includes('hr')) return []`)
    expect(flagged(src)).toEqual(['readThing'])
    expect(find(src, 'readThing').sectionOnlyServiceRole).toBe(true)
    expect(find(src, 'readThing').gates).toContain('getAdminAccess + classification read')
  })

  it('`.restrictions` and a destructured `{ managerClassifications }` read are classification-axis too', () => {
    expect(flagged(act(`if (!access || access.restrictions.length) return []`))).toEqual(['readThing'])
    expect(flagged(act(``).replace('const access = await getAdminAccess()', 'const { managerClassifications } = await getAdminAccess()'))).toEqual(['readThing'])
  })

  it('a ROLE read (`isAdmin`, `isSuperAdmin`, `isDepartmentManager`, `roles`) is strong', () => {
    expect(flagged(act(`if (!access?.isAdmin) return []`))).toEqual([])
    expect(flagged(act(`if (!access?.isSuperAdmin) return []`))).toEqual([])
    expect(flagged(act(`if (!access?.isDepartmentManager) return []`))).toEqual([])
    expect(flagged(act(`if (!access?.roles.includes('hr')) return []`))).toEqual([])
    expect(find(act(`if (!access?.roles.includes('hr')) return []`), 'readThing').gates).toContain('getAdminAccess + privilege read')
  })

  it('a classification read is still a gate where no service-role client is reachable', () => {
    const src = `'use server'\nexport async function readThing() {\n  const access = await getAdminAccess()\n  if (!access?.classifications.length) return []\n  return supabase.from('t').select('*')\n}\n`
    expect(flagged(src)).toEqual([])
  })

  it('the same split applies to a route', () => {
    const route = `export async function GET() {
  const access = await getAdminAccess()
  if (!access || !access.classifications.length) return new Response('no', { status: 403 })
  const admin = createAdminClient()
  return Response.json(await admin.from('t').select('*'))
}
`
    expect(routeFlagged(route)).toEqual(['GET'])
    expect(routeFlagged(route.replace('classifications.length', 'isAdmin'))).toEqual([])
  })
})

describe('the CLI report', () => {
  it('--json rows carry kind: action | route and the totals', async () => {
    const { spawnSync } = await import('node:child_process')
    const { fileURLToPath } = await import('node:url')
    const script = fileURLToPath(new URL('../check-action-authz.mjs', import.meta.url))
    const r = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    const out = JSON.parse(r.stdout)
    expect(out.total).toBeGreaterThan(0)
    expect(out.routeTotal).toBeGreaterThan(0)
    for (const row of [...out.fresh, ...out.exempt]) expect(['action', 'route']).toContain(row.kind)
    // Exit code unchanged: non-zero exactly when something unreviewed is left.
    expect(r.status).toBe(out.fresh.length ? 1 : 0)
  }, 180_000)
})

describe('the CLI exit code never depends on how many findings there are (R1-B1)', () => {
  /**
   * Copies the script into a throwaway tree (ROOT is derived from the script's own
   * location) holding N server actions that each reach a classification-only gate in
   * front of an imported service-role loader, and returns the exit status.
   */
  async function exitFor(count: number) {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { spawnSync } = await import('node:child_process')
    const { fileURLToPath } = await import('node:url')
    const real = fileURLToPath(new URL('../..', import.meta.url))
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'authz-b1-'))
    try {
      const put = (rel: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true })
        fs.writeFileSync(path.join(dir, rel), text)
      }
      put('scripts/check-action-authz.mjs', fs.readFileSync(path.join(real, 'scripts/check-action-authz.mjs'), 'utf8'))
      // the script imports `typescript`; resolve it from the repo's install
      fs.symlinkSync(path.join(real, 'node_modules'), path.join(dir, 'node_modules'))
      put('lib/admin-rbac/sections.ts', fs.readFileSync(path.join(real, 'lib/admin-rbac/sections.ts'), 'utf8'))
      put('lib/x/loader.ts', `import { createAdminClient } from '@/lib/supabase/admin'\nexport async function loadRows() { return createAdminClient().from('t').select('*') }\n`)
      const actions = Array.from(
        { length: count },
        (_, i) => `export async function read${i}() {\n  await requireAdminSection('clients')\n  return loadRows()\n}\n`,
      ).join('\n')
      put('app/actions.ts', `'use server'\nimport { loadRows } from '@/lib/x/loader'\n${actions}`)
      const r = spawnSync(process.execPath, [path.join(dir, 'scripts/check-action-authz.mjs'), '--json'], { encoding: 'utf8' })
      if (!r.stdout) throw new Error(r.stderr)
      return { status: r.status, fresh: JSON.parse(r.stdout).fresh.length as number }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  it('10 import-level action findings fail the check', async () => {
    expect(await exitFor(10)).toEqual({ status: 1, fresh: 10 })
  }, 180_000)

  it('an 11th (and a 25th) does not turn the exit code to 0', async () => {
    expect(await exitFor(11)).toEqual({ status: 1, fresh: 11 })
    expect(await exitFor(25)).toEqual({ status: 1, fresh: 25 })
  }, 180_000)
})

describe('scrub() — regex literals', () => {
  const same = (src: string) => {
    const out = scrub(src)
    expect(out.length).toBe(src.length)
    expect(out.split('\n').length).toBe(src.split('\n').length)
    return out
  }

  it.each([
    ['a brace', 'x = /^\\{/\ny', 'x = /   /\ny'],
    ['a single quote', "x = /'/\ny", 'x = / /\ny'],
    ['a double quote', 'x = /"/\ny', 'x = / /\ny'],
    ['a backtick', 'x = /`/\ny', 'x = / /\ny'],
    ['a slash inside a character class', 'x = /[/]{/.test(s)', 'x = /    /.test(s)'],
    ['an escaped slash', 'x = /a\\/{b/g', 'x = /     /g'],
    ['a regex after return', 'return /{/.test(s)', 'return / /.test(s)'],
    ['a regex after typeof/in/of/new/delete/void/throw/case/else/yield/await', 'case /{/', 'case / /'],
    ['a regex as a call argument', 'f(a, /{/)', 'f(a, / /)'],
    ['a regex in a ternary', "x = a ? /'/ : /{/", 'x = a ? / / : / /'],
    ['a regex after && and !', "ok = a && !/'/.test(s)", 'ok = a && !/ /.test(s)'],
    ['a regex after an if head', "if (a) /'/.test(s)", 'if (a) / /.test(s)'],
    ['a regex at the start of the input', '/{/.test(s)', '/ /.test(s)'],
    ['a regex in an array', 'xs = [/{/, /}/]', 'xs = [/ /, / /]'],
    ['a regex in an object value', 'o = { k: /{/ }', 'o = { k: / / }'],
  ])('blanks the body of %s and keeps offsets', (_label, src, expected) => {
    expect(same(src)).toBe(expected)
  })

  it.each([
    ['division after an identifier', 'x = a / b / c'],
    ['division after a number', 'x = 10 / 2'],
    ['division after a closing paren', 'x = (a + b) / 2'],
    ['division after a call', 'x = f(a) / g(b)'],
    ['division after a closing bracket', 'x = xs[0] / 2'],
    ['division after a property named like a keyword', 'x = a.return / b.in / c'],
    ['division after a postfix increment', 'x = i++ / 2 / 3'],
    ['division after a string', "x = 'a' / 2 / 3"],
    ['a JSX self-closing tag', 'x = <A a={1} /> {y} <B />'],
  ])('leaves %s untouched', (_label, src) => {
    expect(same(src)).toBe(src.replace(/'a'/, "' '"))
  })

  it('still blanks // and /* */ comments, and never reads them as a regex', () => {
    expect(same('x = 1 // {\ny')).toBe('x = 1     \ny')
    expect(same('x = /* \' { */ 1')).toBe('x =           1')
    expect(same("x = a // it's\ny = /{/")).toBe('x = a        \ny = / /')
  })

  it.each([
    ['a /> regex as a call argument', 'f(/>{/)', 'f(/  /)'],
    ['a /> regex after =', 'x = />}/g', 'x = /  /g'],
    ['a </ regex after an identifier', 'n = a</{/.source', 'n = a</ /.source'],
    ['a </ regex after a number', 'n = 1</}/.source', 'n = 1</ /.source'],
  ])('blanks the body of %s (R5-F1)', (_label, src, expected) => {
    // `a</{/` only parses as less-than-then-regex in a .ts file (in .tsx it is a JSX/type-argument syntax error).
    expect(scrub(src, 'x.ts')).toBe(expected)
  })

  it.each([
    ['an open brace in the head', 'type W = `{${string}`', 'type W = `          `'],
    ['a close brace in the head', 'type W = `}${string}`', 'type W = `          `'],
    ['pieces around a substitution', 'type K = `a${string}b}c`', 'type K = `             `'],
  ])('blanks a template-literal TYPE with %s (R6-F1)', (_label, src, expected) => {
    expect(scrub(src, 'x.ts')).toBe(expected)
  })

  it('still blanks a template EXPRESSION between its backticks (unchanged)', () => {
    expect(same('x = `a{${b}}c`')).toBe('x = `        `')
  })

  it.each([
    ['a closing tag', 'x = <b>t</b> + <i>u</i>', 'x = <b> </b> + <i> </i>'],
    ['a fragment', 'x = <>t</>', 'x = <> </>'],
    ['text with an apostrophe and a backtick', "x = <p>it's `a`</p>", 'x = <p>        </p>'],
    ['text and an expression container', 'x = <b>t{y}u</b>', 'x = <b> {y} </b>'],
    ['a string attribute', 'x = <A a="1">t</A>', 'x = <A a=" "> </A>'],
  ])('blanks the JSX text of %s and keeps tags, attributes and containers as code', (_label, src, expected) => {
    expect(same(src)).toBe(expected)
  })

  it('blanks a JSDoc comment (a node in the parse tree) like any other comment', () => {
    expect(same("/** it's { */\nfunction f() {}")).toBe('             \nfunction f() {}')
  })

  it('a regex with no closing slash is a syntax error: scrub still returns same-length text, and it is reported unclean', async () => {
    const { scrubParsed } = await import('../check-action-authz.mjs')
    expect(scrubParsed('x = a ? /b\ny').clean).toBe(false)
    expect(scrubParsed('x = /b/\ny').clean).toBe(true)
  })

  it.each([
    ['a JSX tag with a braced attribute then />', 'x = <A a={1} />'],
    ['a JSX tag with a string attribute then />', 'x = <A a="1" />'],
    ['a JSX closing tag after an expression container', 'x = <b>{t}</b>'],
  ])('leaves %s untouched (R5-F1)', (_label, src) => {
    expect(same(src)).toBe(src.replace(/"1"/, '" "'))
  })

  it('a regex with no closing slash on its line is left alone', () => {
    expect(same('x = a ? /b\ny')).toBe('x = a ? /b\ny')
  })

  it('a quote after a regex no longer swallows the rest of the line', () => {
    expect(same("x = /'/; log('a'); return b")).toBe('x = / /; log(" "); return b'.replace(/"/g, "'"))
  })
})

// ---------------------------------------------------------------------------
// R8-B2: `export` is not always at the start of a line.
// ---------------------------------------------------------------------------

describe('same-line exports (R8-B2)', () => {
  it('a route file with two exports on one line inventories both and flags the ungated POST', () => {
    const src = 'export async function GET() { await requireAdmin(); return new Response(); } export async function POST() { return new Response(); }\n'
    const out = routeOf(src)
    expect(out.map((e) => e.name).sort()).toEqual(['GET', 'POST'])
    expect(routeFind(src, 'GET').gated).toBe(true)
    expect(routeFlagged(src)).toEqual(['POST'])
  })

  it('a const-form and a list-form export after a `;` or `}` on the same line are inventoried', () => {
    const src = 'const a = 1; export const GET = async () => { await requireAdmin(); return new Response() }; export { handler as POST }\nasync function handler() { return new Response() }\n'
    expect(routeOf(src).map((e) => e.name).sort()).toEqual(['GET', 'POST'])
    expect(routeFlagged(src)).toEqual(['POST'])
  })

  it('a use-server module with two exports on one line reports the ungated one', () => {
    const src = "'use server'\nexport async function a() { await requireAdmin(); return 1 } export async function b() { return 2 }\n"
    expect(analyze(src).exports.map((e) => e.name).sort()).toEqual(['a', 'b'])
    expect(find(src, 'a').gated).toBe(true)
    expect(flagged(src)).toEqual(['b'])
  })

  it('a same-line const export in a use-server module is inventoried', () => {
    const src = "'use server'\nexport async function a() { await requireAdmin(); return 1 } export const b = async () => { return 2 }\n"
    expect(flagged(src)).toEqual(['b'])
  })

  it('an exported alias of a same-file action is judged as the action it names', () => {
    const ungated = "'use server'\nasync function real() { return 1 }\nexport const alias = real\n"
    expect(flagged(ungated).sort()).toEqual(['alias'])
    const gated = "'use server'\nasync function real() { await requireAdmin(); return 1 }\nexport const alias = real\n"
    expect(find(gated, 'alias').gated).toBe(true)
  })

  it("the target's authz-ok marker covers its alias", () => {
    const src = "'use server'\n// authz-ok: self-scoped — keyed to the caller\nexport async function real() { return 1 }\nexport const alias = real\n"
    expect(flagged(src)).toEqual([])
  })

  it('a same-line `export { … }` list promotes the local declaration', () => {
    const src = "'use server'\nasync function a() { return 1 } export { a }\n"
    expect(flagged(src)).toEqual(['a'])
  })
})

describe('the AST belt: an export the text scan misses is unresolvable, never skipped (R8-B2)', () => {
  it('compareExports lists the AST exports the text scan did not find', () => {
    const ast = exportedNames('export function a() {}\nexport const b = 1, c = 2\nexport { d as e }\nexport type T = 1\nexport interface I {}\n', 'x.ts')
    expect(ast.map((x) => x.name).sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(missingExports(ast, new Set(['a', 'c']))).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'b' }), expect.objectContaining({ name: 'd' })]))
    expect(missingExports(ast, new Set(['a', 'b', 'c', 'd']))).toEqual([])
  })

  it('names the routes view of an alias by its exported name', () => {
    const ast = exportedNames('const h = 1\nexport { h as GET }\n', 'route.ts', 'route')
    expect(ast.map((x) => x.name)).toEqual(['GET'])
  })

  it('an action export bound by destructuring is reported unresolvable', () => {
    const src = "'use server'\nexport const { a, b } = makeActions()\n"
    const out = (analyzeSource(src, { kind: 'action', file: 'app/x/actions.ts' }) as { exports: RouteExport[] }).exports
    expect(out.map((e) => [e.name, e.gated, e.unresolvable?.match(/text scan did not find/) != null]).sort()).toEqual([['a', false, true], ['b', false, true]])
  })

  it('an async generator action (not matched by the text scan) is reported unresolvable', () => {
    const src = "'use server'\nexport async function* g() { yield 1 }\n"
    const out = (analyzeSource(src, { kind: 'action', file: 'app/x/actions.ts' }) as { exports: RouteExport[] }).exports
    expect(out.map((e) => [e.name, e.gated, Boolean(e.unresolvable)])).toEqual([['g', false, true]])
  })

  it('an ambient route export the inventory regexes cannot see is reported unresolvable', () => {
    const src = 'export declare function GET(): Response\nexport async function POST() { await requireAdmin(); return new Response() }\n'
    const out = routeOf(src)
    const get = out.find((e) => e.name === 'GET')!
    expect(get.gated).toBe(false)
    expect(get.unresolvable).toMatch(/text scan did not find/)
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it('a non-method route export is not part of the belt', () => {
    const src = "export const dynamic = 'force-dynamic'\nexport async function GET() { await requireAdmin(); return new Response() }\n"
    expect(routeOf(src).map((e) => e.name)).toEqual(['GET'])
    expect(routeFlagged(src)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// R9-B1: declarations are the module's TOP-LEVEL statements (read off the syntax tree), never a
// line-text + indent match. A nested same-named function used to displace the real export.
// ---------------------------------------------------------------------------

describe('a nested same-named function never stands in for the export (R9-B1)', () => {
  const PRIVATE_GET = 'export async function GET() { return new Response("private data") }\n'

  it.each([
    ['a `;` before the nested function', 'function unused() { ; async function GET() { await requireAdmin(); } }\n'],
    ['a `}` before the nested function', 'function unused() { if (a) {} async function GET() { await requireAdmin() } }\n'],
    ['a nested const arrow', 'function unused() { ; const GET = async () => { await requireAdmin() } }\n'],
    ['a nested function written at column 0 on its own line', 'function unused() {\nasync function GET() { await requireAdmin() }\n}\n'],
    ['a nested const arrow written at column 0 on its own line', 'function unused() {\nconst GET = async () => { await requireAdmin() }\n}\n'],
  ])('route: %s cannot gate the ungated exported GET', (_label, nested) => {
    const src = `${nested}${PRIVATE_GET}`
    expect(routeFlagged(src)).toEqual(['GET'])
    expect(routeFind(src, 'GET').gated).toBe(false)
  })

  it('route: the exported handler declared AFTER a nested one is the body that is judged', () => {
    const src = 'function unused() { ; async function GET() { await requireAdmin() } }\nexport async function GET() { await requireAdmin(); return new Response() }\n'
    expect(routeFind(src, 'GET').gated).toBe(true)
    const bad = 'function unused() { ; async function GET() { return 1 } }\nexport async function GET() { await requireAdmin(); return new Response() }\n'
    expect(routeFind(bad, 'GET').gated).toBe(true)
  })

  it('route: an exported handler declared BEFORE a nested one is the body that is judged', () => {
    const src = 'export async function GET() { return new Response("x") }\nfunction unused() {\nasync function GET() { await requireAdmin() }\n}\n'
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it.each([
    ['a `;` before the nested function', "function unused() { ; async function doThing() { await requireAdmin() } }\n"],
    ['a `}` before the nested function', "function unused() { if (a) {} async function doThing() { await requireAdmin() } }\n"],
    ['a nested const arrow', "function unused() { ; const doThing = async () => { await requireAdmin() } }\n"],
    ['a nested function at column 0 on its own line', "function unused() {\nasync function doThing() { await requireAdmin() }\n}\n"],
  ])("'use server': %s cannot gate the ungated exported action", (_label, nested) => {
    const src = `'use server'\n${nested}export async function doThing() { return 1 }\n`
    expect(flagged(src)).toEqual(['doThing'])
  })

  it("'use server': the exported action declared after a nested one is the body that is judged", () => {
    const src = "'use server'\nfunction unused() { ; async function doThing() { return 1 } }\nexport async function doThing() { await requireAdmin(); return 1 }\n"
    expect(find(src, 'doThing').gated).toBe(true)
  })

  it('a nested function named like a gate is not mistaken for that gate', () => {
    const src = "'use server'\nexport async function doThing() {\n  async function requireAdmin() {}\n  await requireAdmin()\n  return 1\n}\n"
    expect(flagged(src)).toEqual(['doThing'])
  })

  it('a top-level name declared twice fails closed (unresolvable, and no marker can vouch for it)', () => {
    const src = "'use server'\n// authz-ok: public-by-design — test\nexport async function a() { return 1 }\nconst a = async () => { await requireAdmin() }\n"
    const e = find(src, 'a')
    expect(e.gated).toBe(false)
    expect(e.optedOut).toBe(false)
    expect((e as unknown as RouteExport).unresolvable).toMatch(/more than once/)
  })

  it('a top-level function after a nested one in an export list is still promoted', () => {
    const src = "'use server'\nfunction wrap() { ; async function a() { await requireAdmin() } }\nasync function a() { return 1 }\nexport { a }\n"
    expect(flagged(src)).toEqual(['a'])
  })

  it('an export list promotes by the top-level declaration and a route alias resolves to it', () => {
    const src = 'function wrap() { ; async function h() { await requireAdmin() } }\nasync function h() { return new Response() }\nexport { h as GET }\n'
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it('the authz-ok marker above the real export still covers it when a nested twin exists', () => {
    const src = 'function unused() { ; async function GET() { await requireAdmin() } }\n// authz-ok: public-by-design — test\nexport async function GET() { return new Response() }\n'
    expect(routeFlagged(src)).toEqual([])
    expect(routeFind(src, 'GET').optedOut).toBe(true)
  })

  it('a second declarator of an exported const statement is read, not skipped', () => {
    const src = "'use server'\nexport const a = async () => { await requireAdmin() }, b = async () => { return 2 }\n"
    expect(find(src, 'a').gated).toBe(true)
    expect(flagged(src)).toEqual(['b'])
  })

  it('export default <expression> and export * from are still unaccounted for', () => {
    const def = (analyzeSource("'use server'\nexport default async () => 1\n", { kind: 'action', file: 'app/x/actions.ts' }) as { exports: RouteExport[] }).exports
    expect(def.map((e) => [e.name, e.gated, Boolean(e.unresolvable)])).toEqual([['default', false, true]])
    const star = (analyzeSource("'use server'\nexport * from './other'\n", { kind: 'action', file: 'app/x/actions.ts' }) as { exports: RouteExport[] }).exports
    expect(star.map((e) => [e.name, e.gated, Boolean(e.unresolvable)])).toEqual([['*', false, true]])
  })
})

// ---------------------------------------------------------------------------
// R10: the guard cannot resolve bindings lexically, so every name lookup errs toward a false
// FINDING. A lookup that SKIPS a hazard check reads only TOP-LEVEL declarations; a lookup that
// CREDITS a gate loses the credit when the name is bound anywhere below the top level.
// ---------------------------------------------------------------------------

describe('R10-B1: a nested binding of an imported loader name does not skip the service-role import check', () => {
  const LOADER = `import { createAdminClient } from '@/lib/supabase/admin'\nexport async function loadPrivate() { return createAdminClient().from('t').select('*') }\n`
  const handler = (shadow: string) => `import { loadPrivate } from '@/lib/x/loader'
${shadow}
export async function GET() {
  await requireAdminSection('deployment')
  await loadPrivate()
  return Response.json(1)
}
`
  it.each([
    ['a nested const in an unrelated function', 'function unused() { const loadPrivate = () => 0 }'],
    ['an un-initialised nested let', 'function unused() { let loadPrivate }'],
    ['a parameter of an unrelated function', 'function unused(loadPrivate: unknown) { return loadPrivate }'],
  ])('%s still reaches the service-role module', (_label, shadow) => {
    const e = routeFind(handler(shadow), 'GET', { '@/lib/x/loader': LOADER })
    expect(e.gated).toBe(false)
    expect(e.sectionOnlyServiceRole).toBe(true)
    expect(e.serviceRoleImports).toEqual(['@/lib/x/loader'])
  })
})

describe('R10-F1: the same-file closure walk never enters a name that is also bound below the top level', () => {
  it("'use server': a top-level gate() shadowed by a nested gate() in the caller is not the gate", () => {
    const src = "'use server'\nasync function gate() { await requireAdmin() }\nexport async function doThing() { const gate = async () => 1; await gate(); return 1 }\n"
    expect(flagged(src)).toEqual(['doThing'])
  })

  it('CONTROL: the un-shadowed top-level gate() still gates the caller', () => {
    const src = "'use server'\nasync function gate() { await requireAdmin() }\nexport async function doThing() { await gate(); return 1 }\n"
    expect(flagged(src)).toEqual([])
  })

  it('route: a verdict helper gate() shadowed by a nested gate() passes nothing on', () => {
    const helper = 'async function gate(): Promise<Response | null> {\n  try {\n    await requireSaOrAdmin()\n  } catch {\n    return Response.json({ error: \'Forbidden\' }, { status: 403 })\n  }\n  return null\n}\n'
    const control = `${helper}export async function GET() {\n  const denied = await gate()\n  if (denied) return denied\n  return Response.json(1)\n}\n`
    expect(routeFlagged(control)).toEqual([])
    const shadowed = `${helper}export async function GET() {\n  const gate = async (): Promise<Response | null> => null\n  const denied = await gate()\n  if (denied) return denied\n  return Response.json(1)\n}\n`
    expect(routeFlagged(shadowed)).toEqual(['GET'])
  })
})

describe('R10-F2: a barrel only "defines" a name it exports at the top level', () => {
  const SVC = `import { createAdminClient } from '@/lib/supabase/admin'\nexport async function loadRows() { return createAdminClient().from('t').select('*') }\n`
  const handler = `import { loadRows } from '@/lib/x/loader'
export async function GET() {
  await requireAdminSection('clients')
  const rows = await loadRows()
  return Response.json(rows)
}
`
  it.each([
    ['a nested binding in an unrelated function', "function unused() { const loadRows = () => 0 }\nexport * from './svc'\n"],
    ['a non-exported top-level const', "const loadRows = 0\nexport * from './svc'\n"],
    ['a non-exported top-level function', "function loadRows() { return 1 }\nexport * from './svc'\n"],
    ['an export list that names a different binding', "const loadRows = 0\nconst other = 1\nexport { other }\nexport * from './svc'\n"],
  ])('%s does not hide the service-role module behind it', (_label, barrel) => {
    const e = routeFind(handler, 'GET', { '@/lib/x/loader': barrel, './svc': SVC })
    expect(e.gated).toBe(false)
    expect(e.sectionOnlyServiceRole).toBe(true)
  })

  it.each([
    ['an exported function', "export function loadRows() { return 1 }\nexport * from './svc'\n"],
    ['an exported const', "export const loadRows = () => 1\nexport * from './svc'\n"],
    ['a local export list', "const loadRows = () => 1\nexport { loadRows }\nexport * from './svc'\n"],
    ['a local export list with an alias', "const impl = () => 1\nexport { impl as loadRows }\nexport * from './svc'\n"],
  ])('CONTROL: %s is the definition (local wins over export *) and stays clean', (_label, barrel) => {
    expect(routeFlagged(handler, { '@/lib/x/loader': barrel, './svc': SVC })).toEqual([])
  })
})

describe('R10-F3: every identifier bound below the top level removes the gate credit', () => {
  const fns = (body: string, params = '') => `'use server'\nexport async function doThing(${params}) {\n  ${body}\n  return 1\n}\n`
  it.each([
    ['a parameter default', fns('await requireAdmin()', 'a: string, requireAdmin = async () => {}')],
    ['a plain parameter', fns('await requireAdmin()', 'requireAdmin: () => Promise<void>')],
    ['a destructured const', fns('const { requireAdmin } = fakes\n  await requireAdmin()')],
    ['a renamed destructured const', fns('const { stub: requireAdmin } = fakes\n  await requireAdmin()')],
    ['a nested array destructure', fns('const [{ requireAdmin }] = fakes\n  await requireAdmin()')],
    ['a destructured parameter', fns('await requireAdmin()', '{ requireAdmin }: Fakes')],
    ['an un-initialised let', fns('let requireAdmin: () => Promise<void>\n  requireAdmin = noop\n  await requireAdmin()')],
    ['an arrow parameter', fns('const run = (requireAdmin: () => Promise<void>) => requireAdmin()\n  await run(noop)')],
    ['a nested class', fns('class requireAdmin {}\n  await requireAdmin()')],
    ['a catch parameter', fns('try { work() } catch (requireAdmin) { await requireAdmin() }')],
    ['a for-of binding', fns('for (const requireAdmin of fakes) { await requireAdmin() }')],
    ['a named function expression', fns('const x = async function requireAdmin() {}\n  await requireAdmin()')],
  ])("'use server': %s is not the gate", (_label, src) => {
    expect(flagged(src)).toEqual(['doThing'])
  })

  it('CONTROL: a plain unshadowed requireAdmin() still gates', () => {
    expect(flagged(fns('await requireAdmin()'))).toEqual([])
  })

  it('route: a parameter default named like the gate is not the gate', () => {
    const src = 'export async function GET(_r: Request, _c: unknown, requireAdmin = async () => {}) { await requireAdmin(); return Response.json(secret) }\n'
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it('route: a destructured binding, a catch parameter and a class are not the gate', () => {
    for (const body of ['const { requireAdmin } = fakes; await requireAdmin()', 'try { f() } catch (requireAdmin) { await requireAdmin() }', 'class requireAdmin {}; await requireAdmin()']) {
      expect(routeFlagged(`export async function GET() { ${body}; return Response.json(1) }\n`)).toEqual(['GET'])
    }
  })

  it('a top-level catch parameter is below the top level too', () => {
    const src = "'use server'\ntry { init() } catch (requireAdmin) { void 0 }\nexport async function doThing() { await requireAdmin(); return 1 }\n"
    expect(flagged(src)).toEqual(['doThing'])
  })
})

// ---------------------------------------------------------------------------
// R11: a name that is ALSO bound below the top level loses its gate CREDIT (R10-F1) but must never
// lose its HAZARDS — a lookup that skips a hazard check errs toward a pass.
// ---------------------------------------------------------------------------

describe('R11-B1: a same-file helper shadowed below the top level still feeds the hazard checks', () => {
  const LOAD = "import { createAdminClient } from '@/lib/supabase/admin'\nasync function loadRows() { return createAdminClient().from('t').select('*') }\n"
  const SHADOW = 'function unused(loadRows: unknown) { return loadRows }\n'

  it('route: a service-role read in a shadowed helper behind a section-only gate is flagged', () => {
    const src = `${LOAD}${SHADOW}export async function GET() {\n  await requireAdminSection('clients')\n  return Response.json(await loadRows())\n}\n`
    const e = routeFind(src, 'GET')
    expect(e.gated).toBe(false)
    expect(e.sectionOnlyServiceRole).toBe(true)
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it("'use server': the same shape is flagged", () => {
    const src = `'use server'\n${LOAD}${SHADOW}export async function doThing() {\n  await requireAdminSection('clients')\n  return await loadRows()\n}\n`
    expect(find(src, 'doThing').sectionOnlyServiceRole).toBe(true)
    expect(flagged(src)).toEqual(['doThing'])
  })

  it('a hazard two hops down a shadowed helper is still collected (callees inherit hazard-only)', () => {
    const src = `'use server'\n${LOAD}async function outer() { return loadRows() }\nfunction unused(outer: unknown) { return outer }\nexport async function doThing() {\n  await requireAdminSection('clients')\n  return await outer()\n}\n`
    expect(find(src, 'doThing').sectionOnlyServiceRole).toBe(true)
  })

  it('mutation hazard: a shadowed helper doing an insert behind a classification-only gate is seen', () => {
    const src = "'use server'\nasync function save() { await supabase.from('t').insert({ a: 1 }) }\nfunction unused(save: unknown) { return save }\nexport async function doThing() {\n  await requireSectionView('clients')\n  await save()\n  return 1\n}\n"
    const e = find(src, 'doThing')
    expect(e.gated).toBe(false)
    expect(e.mutates).toBe(true)
  })

  it('route: a dynamic import() in a shadowed helper is still fail-closed', () => {
    const src = "async function load() { return (await import('./svc')).rows() }\nfunction unused(load: unknown) { return load }\nexport async function GET() {\n  await requireAdmin()\n  return Response.json(await load())\n}\n"
    expect(routeFind(src, 'GET').unresolvable).toMatch(/dynamic import/)
  })

  it('CONTROL (R10-F1 holds): a shadowed helper\'s GATE is still not credited', () => {
    const src = "'use server'\nasync function gate() { await requireAdmin() }\nfunction unused(gate: unknown) { return gate }\nexport async function doThing() { await gate(); return 1 }\n"
    expect(flagged(src)).toEqual(['doThing'])
    expect(find(src, 'doThing').gated).toBe(false)
  })

  it('CONTROL: a shadowed helper\'s isAdmin assert does not rescue a section-only gate either', () => {
    const src = `'use server'\n${LOAD.replace('return createAdminClient()', 'await assertIsAdmin(); return createAdminClient()')}${SHADOW}export async function doThing() {\n  await requireAdminSection('clients')\n  return await loadRows()\n}\n`
    expect(find(src, 'doThing').sectionOnlyServiceRole).toBe(true)
  })

  it('CONTROL: an un-shadowed helper keeps its credit', () => {
    const src = "'use server'\nasync function gate() { await requireAdmin() }\nexport async function doThing() { await gate(); return 1 }\n"
    expect(flagged(src)).toEqual([])
  })
})

describe('R11-B2 / R11-F1: a default or ambient declaration is not the named export a barrel defines', () => {
  const SVC = "import { createAdminClient } from '@/lib/supabase/admin'\nexport async function loadRows() { return createAdminClient().from('t').select('*') }\n"
  const handler = `import { loadRows } from '@/lib/x/loader'
export async function GET() {
  await requireAdminSection('clients')
  const rows = await loadRows()
  return Response.json(rows)
}
`
  it.each([
    ['export default function', "export default function loadRows() { return 1 }\nexport * from './svc'\n"],
    ['export default async function', "export default async function loadRows() { return 1 }\nexport * from './svc'\n"],
    ['export default class', "export default class loadRows {}\nexport * from './svc'\n"],
    ['export declare function', "export declare function loadRows(): Promise<unknown>\nexport * from './svc'\n"],
    ['export declare const', "export declare const loadRows: () => Promise<unknown>\nexport * from './svc'\n"],
    ['export declare class', "export declare class loadRows {}\nexport * from './svc'\n"],
  ])('%s does not hide the service-role module behind it', (_label, barrel) => {
    const e = routeFind(handler, 'GET', { '@/lib/x/loader': barrel, './svc': SVC })
    expect(e.gated).toBe(false)
    expect(e.sectionOnlyServiceRole).toBe(true)
  })

  it('CONTROL: a plain exported function still wins over export *', () => {
    expect(routeFlagged(handler, { '@/lib/x/loader': "export function loadRows() { return 1 }\nexport * from './svc'\n", './svc': SVC })).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// #1667: a gate or acted-on verdict inside a NESTED closure the handler never runs (or only
// reaches through a local binding) is not the handler's own gate.
// ---------------------------------------------------------------------------

describe('#1667: credit comes from the handler`s own statements, not nested closures', () => {
  const closureCases: [string, string][] = [
    [
      'an uncalled arrow holding an acted-on verdict (cron)',
      `export async function POST(req: Request) {\n  const run = async () => {\n    const denied = assertCronAuth(req)\n    if (denied) return denied\n  }\n  return doWork()\n}\n`,
    ],
    [
      'an uncalled function declaration holding a gate',
      `export async function GET() {\n  async function helper() {\n    await requireAdmin()\n  }\n  return NextResponse.json(await load())\n}\n`,
    ],
    [
      'an uncalled function expression holding a gate',
      `export async function GET() {\n  const h = async function () {\n    await requireAdmin()\n  }\n  return NextResponse.json(await load())\n}\n`,
    ],
    [
      'an uncalled object method holding a gate',
      `export async function GET() {\n  const o = {\n    async m() {\n      await requireAdmin()\n    },\n  }\n  return NextResponse.json(await load())\n}\n`,
    ],
    [
      'a class method holding a gate',
      `export async function GET() {\n  class C {\n    async m() {\n      await requireAdmin()\n    }\n  }\n  return NextResponse.json(await load())\n}\n`,
    ],
    [
      'a getter holding a gate',
      `export async function GET() {\n  const o = {\n    get g() {\n      return requireAdmin()\n    },\n  }\n  return NextResponse.json(await load())\n}\n`,
    ],
    [
      'a callback passed to another function',
      `export async function GET() {\n  await later(async () => {\n    await requireAdmin()\n  })\n  return NextResponse.json(await load())\n}\n`,
    ],
    [
      'a local closure the handler calls directly (conservative: no credit)',
      `export async function GET() {\n  const run = async () => {\n    await requireAdmin()\n  }\n  await run()\n  return NextResponse.json(await load())\n}\n`,
    ],
  ]
  it.each(closureCases)('route: %s is reported UNGATED', (_label, src) => {
    expect(routeFlagged(src)).toEqual([src.includes('POST(') ? 'POST' : 'GET'])
  })

  describe('callbacks handed to array methods (inline only where the gate really runs before the handler goes on)', () => {
    const wrap = (stmt: string) => `export async function GET() {\n  ${stmt}\n  return NextResponse.json(await load())\n}\n`
    it.each([
      ['non-async some()', 'if (!SECTIONS.some((k) => canViewSection(access, k))) throw new Error("no")'],
      // #1690: only a SYNC gate has finished when a discarding iterator callback returns.
      ['non-async forEach() calling a sync gate', 'ids.forEach((id) => { canViewSection(access, id) })'],
      ['non-async every() calling a sync gate', 'ids.every((id) => { canViewSection(access, id); return true })'],
      ['async map under an awaited Promise.all', 'await Promise.all(ids.map(async (id) => { await requireAdmin() }))'],
      ['non-async map returning the gate promise under an awaited Promise.all', 'await Promise.all(ids.map((id) => requireAdmin()))'],
      ['flatMap under a parenthesised, cast awaited Promise.all', 'await (Promise.all(ids.flatMap(async (id) => { await requireAdmin(); return [id] })) as Promise<string[]>)'],
      ['a spread map inside an array literal handed to an awaited Promise.all', 'await Promise.all([...[1].map((i) => i), ...ids.map(async (id) => { await requireAdmin() })])'],
      ['a throwing sync verdict gate inside a credited forEach callback', 'ids.forEach((id) => { const d = assertCronAuth(req); if (d) throw d })'],
      ['a throwing async verdict gate inside a credited map callback', "await Promise.all(ids.map(async (id) => { const g = await gateDarAdmin(id); if (!g.ok) throw new Error('no') }))"],
      ['an assigned result of an awaited Promise.all', 'const rs = await Promise.all(ids.map(async (id) => requireAdmin()))'],
    ])('POSITIVE: %s keeps its credit', (_label, stmt) => {
      expect(routeFlagged(wrap(stmt))).toEqual([])
    })

    it.each([
      ['non-async forEach() calling an async gate (#1690: the promise is discarded)', 'ids.forEach((id) => { requireAdmin() })'],
      ['non-async every() calling an async gate (#1690)', 'ids.every((id) => { requireAdmin(); return true })'],
      ['async forEach', 'ids.forEach(async (id) => { await requireAdmin() })'],
      ['async filter', 'ids.filter(async (id) => { await requireAdmin(); return true })'],
      ['async some', 'ids.some(async (id) => { await requireAdmin(); return true })'],
      ['async every', 'ids.every(async (id) => { await requireAdmin(); return true })'],
      ['async find', 'ids.find(async (id) => { await requireAdmin(); return true })'],
      ['async findIndex', 'ids.findIndex(async (id) => { await requireAdmin(); return true })'],
      ['async findLast', 'ids.findLast(async (id) => { await requireAdmin(); return true })'],
      ['async reduce', 'ids.reduce(async (acc, id) => { await requireAdmin(); return acc }, 0)'],
      ['async reduceRight', 'ids.reduceRight(async (acc, id) => { await requireAdmin(); return acc }, 0)'],
      ['a bare async map nobody awaits', 'ids.map(async (id) => { await requireAdmin() })'],
      ['a bare non-async map returning the gate promise', 'ids.map((id) => requireAdmin())'],
      ['Promise.all that is not awaited', 'Promise.all(ids.map(async (id) => { await requireAdmin() }))'],
      ['Promise.all assigned but never awaited', 'const p = Promise.all(ids.map(async (id) => { await requireAdmin() }))'],
      ['Promise.allSettled (swallows the rejections)', 'await Promise.allSettled(ids.map(async (id) => { await requireAdmin() }))'],
      ['Promise.race', 'await Promise.race(ids.map(async (id) => { await requireAdmin() }))'],
      ['Promise.any', 'await Promise.any(ids.map(async (id) => { await requireAdmin() }))'],
      ['async forEach inside an awaited Promise.all (only map/flatMap qualify)', 'await Promise.all(ids.forEach(async (id) => { await requireAdmin() }))'],
      ['a map that is not a direct argument of Promise.all', 'await Promise.all(wrapIt(ids.map(async (id) => { await requireAdmin() })))'],
      ['a closure nested inside the credited callback', 'await Promise.all(ids.map((id) => { const g = async () => { await requireAdmin() } }))'],
      ['.then() on a promise', 'p.then(async () => { await requireAdmin() })'],
      ['a non-spread map as an array element of Promise.all (the inner array is never awaited)', 'await Promise.all([ids.map(async (id) => { await requireAdmin() })])'],
    ])('NEGATIVE: %s earns no credit (UNGATED)', (_label, stmt) => {
      expect(routeFlagged(wrap(stmt))).toEqual(['GET'])
    })
  })

  describe('a verdict returned from inside a credited callback only leaves the callback (R1-B3)', () => {
    const wrap = (stmt: string) => `export async function GET(req: Request) {\n  ${stmt}\n  return NextResponse.json(await load())\n}\n`
    it.each([
      ['sync forEach', 'ids.forEach((id) => { const d = assertCronAuth(req); if (d) return d })', 'assertCronAuth'],
      ['async map under an awaited Promise.all', 'await Promise.all(ids.map(async (id) => { const g = await gateDarAdmin(id); if (!g.ok) return deny }))', 'gateDarAdmin'],
      ['a braced return in a sync some', 'ids.some((id) => { const d = assertCronAuth(req); if (d) { return d } return false })', 'assertCronAuth'],
      ['a return followed by a throw in the same block (R2-B1)', '[1].forEach(() => { const d = assertCronAuth(req); if (d) { return d; throw d; } })', 'assertCronAuth'],
    ])('NEGATIVE: %s — the return is not a handler exit (UNGATED, verdict ignored)', (_label, stmt, gate) => {
      const src = wrap(stmt)
      expect(routeFlagged(src)).toEqual(['GET'])
      expect(routeFind(src, 'GET').verdictIgnored).toContain(gate)
    })

    it('a return of the gate itself inside a credited callback keeps the gate credit', () => {
      expect(routeFlagged(wrap('await Promise.all(ids.map(async (id) => { return await requireAdmin() }))'))).toEqual([])
    })
  })

  it('route: CONTROL — the same gate and acted-on verdict at the handler`s own level pass', () => {
    expect(routeFlagged(`export async function POST(req: Request) {\n  const denied = assertCronAuth(req)\n  if (denied) return denied\n  return doWork()\n}\n`)).toEqual([])
    expect(routeFlagged(`export async function GET() {\n  await requireAdmin()\n  return NextResponse.json(await load())\n}\n`)).toEqual([])
  })

  it('route: a gate inside a callback does not hide behind a wrapper initializer either', () => {
    // the wrapped arrow IS the handler (control); a SECOND closure inside it is nested.
    expect(routeFlagged(`export const GET = withRateLimit('k', async () => {\n  await requireAdmin()\n  return Response.json(1)\n})\n`)).toEqual([])
    expect(routeFlagged(`export const GET = withRateLimit('k', async () => {\n  const g = async () => { await requireAdmin() }\n  return Response.json(1)\n})\n`)).toEqual(['GET'])
  })

  it('action: an uncalled nested closure holding the gate is reported UNGATED (the scanner is shared)', () => {
    const src = `'use server'\nexport async function saveThing(id: string) {\n  const guard = async () => {\n    await requireAdmin()\n  }\n  const supabase = await createClient()\n  await supabase.from('things').update({ id }).eq('id', id)\n  return { ok: true }\n}\n`
    expect(flagged(src)).toEqual(['saveThing'])
    expect(flagged(src.replace('const guard = async () => {\n    await requireAdmin()\n  }\n', 'await requireAdmin()\n'))).toEqual([])
  })

  it('action: a same-file helper reached only from a nested closure earns no credit', () => {
    const src = `'use server'\nasync function assertCan() {\n  await requireAdmin()\n}\nexport async function saveThing(id: string) {\n  const guard = async () => {\n    await assertCan()\n  }\n  return { ok: true }\n}\n`
    expect(flagged(src)).toEqual(['saveThing'])
  })
})

// ---------------------------------------------------------------------------
// #1674: an ignored same-file verdict helper is recorded even when its name is also bound as a
// nested binding elsewhere in the file (that only removes CREDIT, never the advisory).
// ---------------------------------------------------------------------------

describe('#1674: verdictIgnored survives a nested binding of the helper`s name', () => {
  const helper = `async function authorize(): Promise<Response | null> {\n  try {\n    await requireSaOrAdmin()\n  } catch {\n    return Response.json({ error: 'Forbidden' }, { status: 403 })\n  }\n  return null\n}\n`
  const unrelated = `function unrelated(authorize: string) {\n  return authorize\n}\n`

  it('names the helper, and the handler stays gated by its own gate', () => {
    const src = `${helper}${unrelated}export async function GET() {\n  await requireAdmin()\n  await authorize()\n  return Response.json(unrelated('x'))\n}\n`
    const e = routeFind(src, 'GET')
    expect(e.verdictIgnored).toContain('authorize')
    expect(e.gated).toBe(true)
  })

  it('earns NO credit: with no gate of its own the handler is still ungated', () => {
    const src = `${helper}${unrelated}export async function GET() {\n  await authorize()\n  return Response.json(unrelated('x'))\n}\n`
    expect(routeFlagged(src)).toEqual(['GET'])
    expect(routeFind(src, 'GET').verdictIgnored).toContain('authorize')
  })

  it('CONTROL: without the nested binding the helper is recorded (as before)', () => {
    const src = `${helper}export async function GET() {\n  await requireAdmin()\n  await authorize()\n  return Response.json(1)\n}\n`
    expect(routeFind(src, 'GET').verdictIgnored).toContain('authorize')
  })
})

// ---------------------------------------------------------------------------
// #1688: only the FIRST argument of an array method is the callback that runs.
// #1690: a gate that returns a Promise earns credit only when that promise is propagated before the
// handler goes on (await / return), and never from inside a non-async iterator callback.
// ---------------------------------------------------------------------------

describe('#1688: only the first argument of an array method runs as the callback', () => {
  const wrap = (stmt: string) => `export async function GET() {\n  ${stmt}\n  return NextResponse.json(await load())\n}\n`
  it.each([
    ['a function as forEach`s thisArg', 'ids.forEach(log, () => { canViewSection(access, "a") })'],
    ['a function as reduce`s initial value', 'ids.reduce((a) => a, () => { canViewSection(access, "a") })'],
    ['a function as filter`s thisArg', 'ids.filter(keep, () => { canViewSection(access, "a") })'],
    ['a function as map`s thisArg under an awaited Promise.all', 'await Promise.all(ids.map(load, async () => { await requireAdmin() }))'],
    ['a function as flatMap`s thisArg under an awaited Promise.all', 'await Promise.all(ids.flatMap(load, async () => { await requireAdmin() }))'],
  ])('NEGATIVE: %s earns no credit (UNGATED)', (_label, stmt) => {
    expect(routeFlagged(wrap(stmt))).toEqual(['GET'])
  })
  it.each([
    ['forEach with the callback first and a thisArg after it', 'ids.forEach((id) => { canViewSection(access, id) }, ctx)'],
    ['reduce with the callback first and an initial value after it', 'ids.reduce((a, id) => { canViewSection(access, id); return a }, 0)'],
    ['map with the callback first under an awaited Promise.all', 'await Promise.all(ids.map(async (id) => { await requireAdmin() }, ctx))'],
  ])('CONTROL: %s keeps its credit', (_label, stmt) => {
    expect(routeFlagged(wrap(stmt))).toEqual([])
  })
})

describe('#1690: an async gate earns credit only when its promise is propagated', () => {
  const wrap = (stmt: string) => `export async function GET() {\n  ${stmt}\n  return NextResponse.json(await load())\n}\n`
  const wrapNoTail = (stmt: string) => `export async function GET() {\n  ${stmt}\n}\n`

  it.each([
    ['a bare top-level requireAdmin()', wrap('requireAdmin()')],
    ['void requireAdmin()', wrap('void requireAdmin()')],
    ['requireAdmin().catch(() => {})', wrap('requireAdmin().catch(() => {})')],
    ['requireAdmin().then(() => {})', wrap('requireAdmin().then(() => {})')],
    ['an unawaited binding const p = requireAdmin()', wrap('const p = requireAdmin()')],
    ['await requireAdmin().catch(() => null) (the rejection is swallowed)', wrap('await requireAdmin().catch(() => null)')],
    ['a non-async forEach callback calling an async gate', `export async function GET() {\n  [1].forEach(() => { requireAdmin() })\n  return Response.json(secret)\n}\n`],
    ['a non-async some callback returning an async gate', wrap('ids.some((id) => requireAdmin())')],
    ['an async gate in a bare, un-awaited Promise.all', wrap('Promise.all([requireAdmin()])')],
    ['a bare requireAdmin() in an ACTION', `'use server'\nexport async function saveThing(id: string) {\n  requireAdmin()\n  const supabase = await createClient()\n  await supabase.from('things').update({ id }).eq('id', id)\n  return { ok: true }\n}\n`],
  ])('NEGATIVE: %s earns no credit', (_label, src) => {
    if (src.startsWith(`'use server'`)) expect(flagged(src)).toEqual(['saveThing'])
    else expect(routeFlagged(src)).toEqual(['GET'])
  })

  it.each([
    ['await requireAdmin()', wrap('await requireAdmin()')],
    ['return requireAdmin()', wrapNoTail('return requireAdmin()')],
    ['return await requireAdmin()', wrapNoTail('return await requireAdmin()')],
    ['const a = await requireAdmin()', wrap('const a = await requireAdmin()')],
    ['a returned conditional holding the gate', wrapNoTail('return ok ? requireAdmin() : null')],
    ['an arrow handler whose expression body is the gate', `export const GET = async () => requireAdmin()\n`],
    ['an awaited Promise.all of gate promises', wrap('await Promise.all([requireAdmin(), requireSupervisorOrAdmin()])')],
    ['a sync gate in a non-async some callback', wrap('if (!SECTIONS.some((k) => canViewSection(access, k))) throw new Error("no")')],
    ['a bare sync gate call', wrap('canViewSection(access, "a")')],
    ['an awaited Promise.all(ids.map(…)) returning the gate promise', wrap('await Promise.all(ids.map((id) => requireSupervisorCoverageOrAdmin(id, d)))')],
    ['an awaited Promise.all(ids.map(async …)) awaiting the gate', wrap('await Promise.all(ids.map(async (id) => { await requireSupervisorCoverageOrAdmin(id, d) }))')],
    ['an aliased async gate, awaited', `import { requireAdmin as ensureAdmin } from '@/lib/auth'\nexport async function GET() {\n  await ensureAdmin()\n  return Response.json(1)\n}\n`],
    ['a namespace-qualified async gate, awaited', wrap('await authz.requireAdmin()')],
  ])('POSITIVE: %s keeps its credit', (_label, src) => {
    expect(routeFlagged(src)).toEqual([])
  })

  it('an aliased async gate called without await earns nothing', () => {
    expect(routeFlagged(`import { requireAdmin as ensureAdmin } from '@/lib/auth'\nexport async function GET() {\n  ensureAdmin()\n  return Response.json(1)\n}\n`)).toEqual(['GET'])
  })
  it('a namespace-qualified async gate called without await earns nothing', () => {
    expect(routeFlagged(wrap('authz.requireAdmin()'))).toEqual(['GET'])
  })
})

// ---------------------------------------------------------------------------
// #1738 follow-up: `const r = await gate(args).catch(() => null)` followed IMMEDIATELY by an exit on `!r`.
// The swallowed denial becomes null and the next statement leaves the handler, so the gate still decides.
// The credit is this one shape only; every near-miss below earns nothing.
// ---------------------------------------------------------------------------

describe('#1738: const r = await gate().catch(() => null) credits only with an immediate exit on !r', () => {
  const wrap = (stmts: string) => `export async function GET() {\n  ${stmts}\n  return NextResponse.json(await load())\n}\n`
  const action = (stmts: string) =>
    `'use server'\nexport async function saveThing(id: string) {\n  ${stmts}\n  const supabase = await createClient()\n  await supabase.from('things').update({ id }).eq('id', id)\n  return { ok: true }\n}\n`
  const shape = (stmts: string) => [wrap(stmts), action(stmts)]

  it.each([
    ['if (!r) return', `const r = await requireAdmin().catch(() => null)\n  if (!r) return new Response(null, { status: 403 })`],
    ['if (!r) throw new Error()', `const r = await requireAdmin().catch(() => null)\n  if (!r) throw new Error('no')`],
    ['if (!r) { return { ok: false } }', `const r = await requireAdmin().catch(() => null)\n  if (!r) { return { ok: false } }`],
    ['a block that logs, then returns', `const r = await requireAdmin().catch(() => null)\n  if (!r) { log('denied'); return { ok: false } }`],
    ['if (!r || x) return', `const r = await requireAdmin().catch(() => null)\n  if (!r || r.role !== 'a') return { ok: false }`],
    ['if (x || (!r)) return', `const r = await requireAdmin().catch(() => null)\n  if (flag || (!r)) return { ok: false }`],
    ['a three-way || chain with !r in the middle', `const r = await requireAdmin().catch(() => null)\n  if (a || !r || b) return { ok: false }`],
    ['.catch((e) => null)', `const r = await requireAdmin().catch((e) => null)\n  if (!r) return { ok: false }`],
    ['.catch(() => false)', `const r = await requireAdmin().catch(() => false)\n  if (!r) return { ok: false }`],
    ['.catch(function () { return null })', `const r = await requireAdmin().catch(function () { return null })\n  if (!r) return { ok: false }`],
    ['parentheses around the await and the chain', `const r = (await (requireAdmin().catch(() => null)))\n  if ((!r)) return { ok: false }`],
    ['a gate that is not an object-returning verdict (requireSupervisorOrAdmin)', `const r = await requireSupervisorOrAdmin().catch(() => null)\n  if (!r) return { ok: false }`],
  ])('POSITIVE: %s earns credit', (_label, stmts) => {
    expect(routeFlagged(wrap(stmts))).toEqual([])
    expect(flagged(action(stmts))).toEqual([])
  })

  it('POSITIVE: the nudge-actions shape (requireSupervisorOrAdmin, compound condition)', () => {
    const src = `'use server'
import { requireSupervisorOrAdmin } from '@/lib/auth'
export async function nudge(employeeId: string) {
  const access = await requireSupervisorOrAdmin().catch(() => null)
  if (!access || (!access.isAdmin && !access.isSupervisor)) return { ok: false, error: 'Not authorised' }
  const admin = createAdminClient()
  await admin.from('nudges').insert({ employeeId })
  return { ok: true }
}
`
    expect(flagged(src)).toEqual([])
  })

  it('POSITIVE: an aliased import of a non-verdict async gate', () => {
    const src = `import { requireAdmin as ensureAdmin } from '@/lib/auth'\nexport async function GET() {\n  const r = await ensureAdmin().catch(() => null)\n  if (!r) return Response.json({}, { status: 403 })\n  return Response.json(1)\n}\n`
    expect(routeFlagged(src)).toEqual([])
  })

  it('POSITIVE: the pair sits inside a nested block of the handler', () => {
    expect(routeFlagged(wrap(`if (flag) {\n    const r = await requireAdmin().catch(() => null)\n    if (!r) return new Response(null, { status: 403 })\n  }`))).toEqual([])
  })

  // Every near-miss: the SAME handler with one detail changed must stay ungated.
  const guardIf = `if (!r) return { ok: false }`
  it.each([
    ['a verdict gate (requireSectionEdit returns a truthy { ok: false })', `const r = await requireSectionEdit('training').catch(() => null)\n  ${guardIf}`],
    ['a verdict gate (requireAdminExportAccess returns a truthy Response)', `const r = await requireAdminExportAccess().catch(() => null)\n  ${guardIf}`],
    ['let instead of const', `let r = await requireAdmin().catch(() => null)\n  ${guardIf}`],
    ['var instead of const', `var r = await requireAdmin().catch(() => null)\n  ${guardIf}`],
    ['a destructured binding', `const { user } = await requireAdmin().catch(() => null)\n  if (!user) return { ok: false }`],
    ['two declarators', `const r = await requireAdmin().catch(() => null), s = 1\n  ${guardIf}`],
    ['a statement between the binding and the if', `const r = await requireAdmin().catch(() => null)\n  doWork()\n  ${guardIf}`],
    ['an if whose branch only logs', `const r = await requireAdmin().catch(() => null)\n  if (!r) log('denied')`],
    ['!r && x', `const r = await requireAdmin().catch(() => null)\n  if (!r && x) return { ok: false }`],
    ['!other', `const r = await requireAdmin().catch(() => null)\n  const other = null\n  if (!other) return { ok: false }`],
    ['!other directly after the binding', `const r = await requireAdmin().catch(() => null)\n  if (!other) return { ok: false }`],
    ['r === null', `const r = await requireAdmin().catch(() => null)\n  if (r === null) return { ok: false }`],
    ['a bare if (r) return', `const r = await requireAdmin().catch(() => null)\n  if (r) return { ok: false }`],
    ['!r nested inside a parenthesised && inside the ||', `const r = await requireAdmin().catch(() => null)\n  if (a || (b && !r)) return { ok: false }`],
    ['!r on the wrong side of a ternary', `const r = await requireAdmin().catch(() => null)\n  if (x ? !r : false) return { ok: false }`],
    ['.catch(() => ({}))', `const r = await requireAdmin().catch(() => ({}))\n  ${guardIf}`],
    ['.catch(() => true)', `const r = await requireAdmin().catch(() => true)\n  ${guardIf}`],
    ['.catch(() => fallback)', `const r = await requireAdmin().catch(() => fallback)\n  ${guardIf}`],
    ['.catch(() => 0)', `const r = await requireAdmin().catch(() => 0)\n  ${guardIf}`],
    ['.catch(fallbackFn)', `const r = await requireAdmin().catch(fallbackFn)\n  ${guardIf}`],
    ['.catch(() => { log(); return null })', `const r = await requireAdmin().catch(() => { log(); return null })\n  ${guardIf}`],
    ['.catch(() => { return })', `const r = await requireAdmin().catch(() => { return })\n  ${guardIf}`],
    ['.catch(() => undefined) (undefined is not a literal: it can be shadowed)', `const r = await requireAdmin().catch(() => undefined)\n  ${guardIf}`],
    ['.catch(() => { return undefined })', `const r = await requireAdmin().catch(() => { return undefined })\n  ${guardIf}`],
    ['.catch(undefined => undefined) (the parameter shadows undefined and returns the caught Error)', `const r = await requireAdmin().catch(undefined => undefined)\n  ${guardIf}`],
    ['.catch(function undefined() { return undefined }) (the function name shadows undefined)', `const r = await requireAdmin().catch(function undefined() { return undefined })\n  ${guardIf}`],
    ['.catch(function* () { return null })', `const r = await requireAdmin().catch(function* () { return null })\n  ${guardIf}`],
    ['.catch() with no handler', `const r = await requireAdmin().catch()\n  ${guardIf}`],
    ['no await', `const r = requireAdmin().catch(() => null)\n  ${guardIf}`],
    ['.then(f).catch(() => null)', `const r = await requireAdmin().then(f).catch(() => null)\n  ${guardIf}`],
    ['.then(() => null) in place of .catch', `const r = await requireAdmin().then(() => null)\n  ${guardIf}`],
    ['.finally(() => null) in place of .catch', `const r = await requireAdmin().finally(() => null)\n  ${guardIf}`],
    ['.catch(() => null).then(f)', `const r = await requireAdmin().catch(() => null).then(f)\n  ${guardIf}`],
    ['.catch(() => null).finally(f)', `const r = await requireAdmin().catch(() => null).finally(f)\n  ${guardIf}`],
    ['.catch(() => null).catch(() => null)', `const r = await requireAdmin().catch(() => null).catch(() => null)\n  ${guardIf}`],
    ['a property access after the chain', `const r = (await requireAdmin().catch(() => null)).user\n  ${guardIf}`],
    ['.catch(() => null, extra)', `const r = await requireAdmin().catch(() => null, extra)\n  ${guardIf}`],
    ['a not-awaited pair behind another await', `const r = (await load(), requireAdmin().catch(() => null))\n  ${guardIf}`],
    ['a ternary around the chain', `const r = await (flag ? requireAdmin().catch(() => null) : null)\n  ${guardIf}`],
    ['a || fallback after the chain', `const r = (await requireAdmin().catch(() => null)) || fallbackUser\n  ${guardIf}`],
    ['a then-block with a break before the return', `for (const id of ids) {\n    const r = await requireAdmin().catch(() => null)\n    if (!r) { break; return { ok: false } }\n  }`],
    ['a then-block with a continue before the return', `for (const id of ids) {\n    const r = await requireAdmin().catch(() => null)\n    if (!r) { continue; return { ok: false } }\n  }`],
    ['a then-block with a break in a nested if before the return', `for (const id of ids) {\n    const r = await requireAdmin().catch(() => null)\n    if (!r) { if (x) break; return { ok: false } }\n  }`],
    ['a then-block that does not end in an exit', `const r = await requireAdmin().catch(() => null)\n  if (!r) { return { ok: false }; log() }`],
    ['a then-block whose return sits in a nested arrow', `const r = await requireAdmin().catch(() => null)\n  if (!r) { run(() => { return }) }`],
    ['a then-branch that is only a call to a nested arrow', `const r = await requireAdmin().catch(() => null)\n  if (!r) (() => { return })()`],
    ['an if inside a mapper callback (its return leaves only the callback)', `await Promise.all(ids.map(async (id) => {\n    const r = await requireAdmin().catch(() => null)\n    if (!r) return\n  }))`],
    ['the pair inside an async callback nobody awaits', `ids.forEach(async (id) => {\n    const r = await requireAdmin().catch(() => null)\n    if (!r) return\n  })`],
  ])('NEGATIVE: %s earns nothing', (_label, stmts) => {
    expect(routeFlagged(wrap(stmts))).toEqual(['GET'])
    expect(flagged(action(stmts))).toEqual(['saveThing'])
  })

  it('NEGATIVE: a same-file async helper in the shape earns nothing', () => {
    const src = (call: string) => `async function check() {\n  await requireAdmin()\n  return { ok: true }\n}\nexport async function GET() {\n  ${call}\n  if (!r) return Response.json({}, { status: 403 })\n  return Response.json(await load())\n}\n`
    // Control: the helper awaited directly keeps its credit, so the catch/null chain is what loses it.
    expect(routeFlagged(src('const r = await check()'))).toEqual([])
    expect(routeFlagged(src('const r = await check().catch(() => null)'))).toEqual(['GET'])
    const asAction = `'use server'\nasync function check() {\n  await requireAdmin()\n  return { ok: true }\n}\nexport async function saveThing(id: string) {\n  const r = await check().catch(() => null)\n  if (!r) return { ok: false }\n  const supabase = await createClient()\n  await supabase.from('things').update({ id }).eq('id', id)\n  return { ok: true }\n}\n`
    expect(flagged(asAction)).toEqual(['saveThing'])
  })

  it('NEGATIVE: the shape inside a same-file helper earns nothing for the caller (its return leaves only the helper)', () => {
    const helper = `async function check() {\n  const r = await requireAdmin().catch(() => null)\n  if (!r) return\n}\n`
    expect(routeFlagged(`${helper}export async function GET() {\n  await check()\n  return Response.json(await load())\n}\n`)).toEqual(['GET'])
    expect(flagged(`'use server'\n${helper}export async function saveThing(id: string) {\n  await check()\n  const supabase = await createClient()\n  await supabase.from('things').update({ id }).eq('id', id)\n  return { ok: true }\n}\n`)).toEqual(['saveThing'])
  })

  it('the shape credits the export that holds it, not an export that merely calls that one', () => {
    const src = `'use server'\nexport async function inner(id: string) {\n  const r = await requireAdmin().catch(() => null)\n  if (!r) return { ok: false }\n  const supabase = await createClient()\n  await supabase.from('things').update({ id }).eq('id', id)\n  return { ok: true }\n}\nexport async function outer(id: string) {\n  return inner(id)\n}\n`
    expect(flagged(src)).toEqual(['outer'])
  })

  it('NEGATIVE: an aliased verdict gate in the shape earns nothing', () => {
    const src = `import { requireSectionEdit as ensureEdit } from '@/lib/admin-rbac/require'\nexport async function GET() {\n  const r = await ensureEdit('a').catch(() => null)\n  if (!r) return Response.json({}, { status: 403 })\n  return Response.json(1)\n}\n`
    expect(routeFlagged(src)).toEqual(['GET'])
  })

  it('NEGATIVE: a namespace-qualified gate in the shape earns nothing (the credit wants a direct call)', () => {
    expect(routeFlagged(wrap(`const r = await authz.requireAdmin().catch(() => null)\n  ${guardIf}`))).toEqual(['GET'])
  })

  it('CONTROL: the same handler with a plain const r = await requireAdmin() is still credited', () => {
    expect(routeFlagged(wrap(`const r = await requireAdmin()\n  doWork()`))).toEqual([])
  })
})

describe('the async/sync map of the gates matches their real declarations', () => {
  const root = path.resolve(__dirname, '..', '..')
  const files: string[] = []
  const walkLib = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walkLib(p)
      else if (/\.tsx?$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name)) files.push(p)
    }
  }
  walkLib(path.join(root, 'lib'))

  const isAsync = (n: ts.Node) => Boolean((n as ts.FunctionLikeDeclaration).modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))
  const returnsPromise = (f: ts.SignatureDeclaration) => Boolean(f.type && /^Promise\b/.test(f.type.getText()))
  const firstFn = (e: ts.Expression): ts.FunctionLikeDeclaration | null => {
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return e
    if (ts.isCallExpression(e)) for (const a of e.arguments) { const f = firstFn(a); if (f) return f }
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) return firstFn(e.expression)
    return null
  }
  /** 'async' | 'sync' from the exported declaration of `name` under lib/; 'unlocated' when none is found; 'unclassifiable' otherwise. */
  const classify = (name: string): 'async' | 'sync' | 'unlocated' | 'unclassifiable' => {
    let found: 'async' | 'sync' | 'unclassifiable' | null = null
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8')
      if (!new RegExp(`\\b${name}\\b`).test(text)) continue
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
      for (const st of sf.statements) {
        const exported = Boolean((st as ts.FunctionDeclaration).modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
        if (!exported) continue
        if (ts.isFunctionDeclaration(st) && st.name?.text === name) {
          found = isAsync(st) || returnsPromise(st) ? 'async' : 'sync'
        } else if (ts.isVariableStatement(st)) {
          for (const d of st.declarationList.declarations) {
            if (!ts.isIdentifier(d.name) || d.name.text !== name || !d.initializer) continue
            const fn = firstFn(d.initializer)
            found = fn ? (isAsync(fn) || returnsPromise(fn) ? 'async' : 'sync') : 'unclassifiable'
          }
        }
      }
    }
    return found ?? 'unlocated'
  }

  // Gates the test cannot classify from a declaration. The scanner treats them as async (fails closed).
  const FAIL_CLOSED = ['requireArrivalSoundoffAccess'] // listed in REAL_GATES but declared nowhere under lib/ today
  // withCronHealth(cron, handler) is a plain function returning the route handler; it never returns a Promise.

  it('every gate the scanner knows is classified, and the classification matches its source', () => {
    const wrong: string[] = []
    for (const name of GATE_VOCABULARY) {
      const real = classify(name)
      const mapped = ASYNC_GATES.has(name) ? 'async' : 'sync'
      if (real === 'unlocated' || real === 'unclassifiable') {
        if (!FAIL_CLOSED.includes(name)) wrong.push(`${name}: ${real} but not in FAIL_CLOSED`)
        else if (mapped !== 'async') wrong.push(`${name}: fail-closed gate must be mapped async`)
        continue
      }
      if (FAIL_CLOSED.includes(name)) wrong.push(`${name}: now classifiable (${real}); remove it from FAIL_CLOSED`)
      if (real !== mapped) wrong.push(`${name}: source says ${real}, scanner map says ${mapped}`)
    }
    expect(wrong).toEqual([])
  }, 180_000)

  it('names the shapes the credit rule depends on', () => {
    for (const n of ['requireAdmin', 'requireSupervisorCoverageOrAdmin', 'requireSAScope']) expect(ASYNC_GATES.has(n)).toBe(true)
    for (const n of ['canViewSection', 'canEditSection', 'isAdminRole', 'assertCronAuth', 'withCronHealth']) expect(ASYNC_GATES.has(n)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// #1690 (same-file helpers): a helper edge carries gate credit only when the helper is synchronous or
// the call propagates the helper's promise. Hazards (service role, mutations) still read the whole closure.
// ---------------------------------------------------------------------------

describe('#1690: a same-file helper carries credit only when sync or propagated', () => {
  const asyncHelper = `async function assertCan() {\n  await requireAdmin()\n}\n`
  const action = (stmt: string, helper = asyncHelper) =>
    `'use server'\n${helper}export async function saveThing(id: string) {\n  ${stmt}\n  const supabase = await createClient()\n  await supabase.from('things').update({ id }).eq('id', id)\n  return { ok: true }\n}\n`
  const route = (stmt: string, helper = asyncHelper) => `${helper}export async function GET() {\n  ${stmt}\n  return Response.json(await load())\n}\n`

  it.each([
    ['a bare call', 'assertCan()'],
    ['void', 'void assertCan()'],
    ['.catch()', 'assertCan().catch(() => {})'],
    ['.then()', 'assertCan().then(() => {})'],
    ['an unawaited binding', 'const p = assertCan()'],
    ['a non-async forEach callback', 'ids.forEach((id) => { assertCan() })'],
    ['a non-async forEach callback returning the promise', 'ids.forEach((id) => assertCan())'],
    ['the helper handed to forEach by reference', 'ids.forEach(assertCan)'],
    ['an un-awaited map by reference', 'ids.map(assertCan)'],
    ['a promise-chain callback by reference', 'p.then(assertCan)'],
  ])('NEGATIVE: %s earns no credit (action and route)', (_label, stmt) => {
    expect(flagged(action(stmt))).toEqual(['saveThing'])
    expect(routeFlagged(route(stmt))).toEqual(['GET'])
  })

  it.each([
    ['await', 'await assertCan()'],
    ['return', 'return assertCan()'],
    ['return await', 'return await assertCan()'],
    ['an awaited binding', 'const a = await assertCan()'],
    ['an awaited Promise.all(ids.map(…))', 'await Promise.all(ids.map((id) => assertCan()))'],
    ['an awaited Promise.all of the helper by reference', 'await Promise.all(ids.map(assertCan))'],
    ['an awaited Promise.all array element', 'await Promise.all([assertCan(), load()])'],
  ])('POSITIVE: %s keeps the credit', (_label, stmt) => {
    // `return` ends the action before its write; the route keeps its tail unreachable-but-parsed, which is fine for the guard.
    expect(flagged(action(stmt))).toEqual([])
    expect(routeFlagged(route(stmt))).toEqual([])
  })

  it('POSITIVE: a sync helper called bare keeps the credit', () => {
    const sync = `function check(a: unknown) {\n  if (!canViewSection(a, 'x')) throw new Error('no')\n}\n`
    expect(flagged(action('check(access)', sync))).toEqual([])
    expect(routeFlagged(route('check(access)', sync))).toEqual([])
    expect(flagged(action('ids.forEach((id) => { check(access) })', sync))).toEqual([])
  })

  it('POSITIVE: an async-wrapped const helper awaited keeps it, bare loses it', () => {
    const wrapped = `const assertCan = cache(async () => {\n  await requireAdmin()\n})\n`
    expect(flagged(action('await assertCan()', wrapped))).toEqual([])
    expect(flagged(action('assertCan()', wrapped))).toEqual(['saveThing'])
  })

  it('POSITIVE: a helper handed to a wrapper by reference (not a call) keeps the credit', () => {
    const src = `'use server'\nasync function _save(id: string) {\n  await requireAdmin()\n}\nexport const save = withRateLimit(null, _save)\n`
    expect(flagged(src)).toEqual([])
  })

  it('hazards still read the whole closure: an unawaited helper that reaches a service-role client stays a hazard', () => {
    const helper = `async function load() {\n  await requireAdmin()\n  const sb = createAdminClient()\n  await sb.from('t').update({ a: 1 }).eq('id', 1)\n}\n`
    const e = find(`'use server'\n${helper}export async function saveThing() {\n  load()\n}\n`, 'saveThing')
    expect(e.gated).toBe(false)
    expect(e.mutates).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// #1738 round 1: (R1-B1) an un-annotated helper that RETURNS an async gate's promise is itself async;
// (R1-B2 + R1-F1) an async helper handed over BY REFERENCE earns credit only in two allow-listed shapes.
// ---------------------------------------------------------------------------

describe('#1738 R1-B1: an un-annotated helper that returns a gate promise is async', () => {
  const action = (stmt: string, helper: string) =>
    `'use server'\n${helper}export async function saveThing(id: string) {\n  ${stmt}\n  const supabase = await createClient()\n  await supabase.from('things').update({ id }).eq('id', id)\n  return { ok: true }\n}\n`
  const route = (stmt: string, helper: string) => `${helper}export async function GET() {\n  ${stmt}\n  return Response.json(await load())\n}\n`

  const helpers: Array<[string, string]> = [
    ['a function declaration returning the gate', `function assertCan() {\n  return requireAdmin()\n}\n`],
    ['an arrow expression body', `const assertCan = () => requireAdmin()\n`],
    ['a function expression returning the gate', `const assertCan = function () {\n  return requireAdmin()\n}\n`],
    ['a parenthesised cast return', `function assertCan() {\n  return (requireAdmin() as Promise<void>)\n}\n`],
    ['a conditional return', `function assertCan(on: boolean) {\n  return on ? requireAdmin() : undefined\n}\n`],
    ['an already-async helper', `async function inner() {\n  await requireAdmin()\n}\nfunction assertCan() {\n  return inner()\n}\n`],
    ['a chain declared outermost-first (fixpoint)', `function assertCan() {\n  return mid()\n}\nfunction mid() {\n  return inner()\n}\nfunction inner() {\n  return requireAdmin()\n}\n`],
    ['a wrapped non-async arrow', `const assertCan = cache(() => requireAdmin())\n`],
  ]

  it.each(helpers)('NEGATIVE: a bare call of %s earns no credit (action and route)', (_label, helper) => {
    expect(flagged(action('assertCan()', helper))).toEqual(['saveThing'])
    expect(routeFlagged(route('assertCan()', helper))).toEqual(['GET'])
  })

  it.each(helpers)('POSITIVE: an awaited call of %s keeps the credit', (_label, helper) => {
    expect(flagged(action('await assertCan()', helper))).toEqual([])
    expect(routeFlagged(route('await assertCan()', helper))).toEqual([])
  })

  it('POSITIVE: a sync helper that returns something else keeps its credit when called bare', () => {
    const sync = `function check(a: unknown) {\n  if (!canViewSection(a, 'x')) throw new Error('no')\n  return 1\n}\n`
    expect(flagged(action('check(access)', sync))).toEqual([])
  })
})

describe('#1738 R1-B2 / R1-F1: a referenced async helper earns credit only in the allow-listed shapes', () => {
  const asyncHelper = `async function assertCan() {\n  await requireAdmin()\n}\n`
  const action = (stmt: string) =>
    `'use server'\n${asyncHelper}export async function saveThing(id: string) {\n  ${stmt}\n  const supabase = await createClient()\n  await supabase.from('things').update({ id }).eq('id', id)\n  return { ok: true }\n}\n`
  const route = (stmt: string) => `${asyncHelper}export async function GET() {\n  ${stmt}\n  return Response.json(await load())\n}\n`

  it.each([
    ['setTimeout', 'setTimeout(assertCan)'],
    ['queueMicrotask', 'queueMicrotask(assertCan)'],
    ['after()', 'after(assertCan)'],
    ['process.nextTick', 'process.nextTick(assertCan)'],
    ['an alias binding', 'const later = assertCan'],
    ['a parenthesised setTimeout argument', 'setTimeout((assertCan))'],
    ['forEach thisArg', 'ids.forEach(log, assertCan)'],
    ['forEach parenthesised', 'ids.forEach((assertCan))'],
    ['forEach `as any`', 'ids.forEach(assertCan as any)'],
    ['forEach non-null', 'ids.forEach(assertCan!)'],
    ['forEach `satisfies`', 'ids.forEach(assertCan satisfies () => Promise<void>)'],
    ['map thisArg under an awaited Promise.all', 'await Promise.all(ids.map(log, assertCan))'],
    ['.then rejection slot', 'p.then(ok, assertCan)'],
    ['.then success slot', 'p.then(assertCan)'],
    ['.catch', 'p.catch(assertCan)'],
    ['.finally', 'p.finally(assertCan)'],
    ['an un-awaited map', 'ids.map(assertCan)'],
    ['a wrapper call that is not the declaration root', 'wrap(null, assertCan)'],
    ['an array literal', 'const fns = [assertCan]'],
    ['an object property', 'const o = { assertCan }'],
  ])('NEGATIVE: %s earns no credit (action and route)', (_label, stmt) => {
    expect(flagged(action(stmt))).toEqual(['saveThing'])
    expect(routeFlagged(route(stmt))).toEqual(['GET'])
  })

  it.each([
    ['the wrapper root', 'withRateLimit(null, _save)'],
    ['parentheses', 'withRateLimit(null, (_save))'],
    ['an `as` cast', 'withRateLimit(null, _save as any)'],
    ['`satisfies`', 'withRateLimit(null, _save satisfies Fn)'],
    ['a non-null assertion', 'withRateLimit(null, _save!)'],
    ['a parenthesised root', '(withRateLimit(null, _save))'],
    ['a cast root', 'withRateLimit(null, _save) as Fn'],
  ])('POSITIVE: a helper handed to the declaration-root wrapper through %s keeps the credit', (_label, init) => {
    const src = `'use server'\nasync function _save(id: string) {\n  await requireAdmin()\n}\nexport const save = ${init}\n`
    expect(flagged(src)).toEqual([])
  })

  it.each([
    ['plain', 'await Promise.all(ids.map(assertCan))'],
    ['parentheses', 'await Promise.all(ids.map((assertCan)))'],
    ['an `as` cast', 'await Promise.all(ids.map(assertCan as any))'],
    ['a non-null assertion', 'await Promise.all(ids.map(assertCan!))'],
    ['flatMap', 'await Promise.all(ids.flatMap(assertCan))'],
    ['a spread array', 'await Promise.all([...ids.map(assertCan)])'],
  ])('POSITIVE: a mapper under an awaited Promise.all (%s) keeps the credit (action and route)', (_label, stmt) => {
    expect(flagged(action(stmt))).toEqual([])
    expect(routeFlagged(route(stmt))).toEqual([])
  })

  it('NEGATIVE: a wrapper nested inside the handler body (not the declaration root) earns no credit', () => {
    const src = `'use server'\nasync function _save(id: string) {\n  await requireAdmin()\n}\nexport const save = withRateLimit(null, async (id: string) => {\n  wrap(null, _save)\n  const sb = await createClient()\n  await sb.from('t').update({ id }).eq('id', id)\n})\n`
    expect(flagged(src)).toEqual(['save'])
  })

  it('NEGATIVE: a bare call through parentheses is still an un-awaited call', () => {
    expect(flagged(action('(assertCan)()'))).toEqual(['saveThing'])
  })
})

// ---------------------------------------------------------------------------
// #1738 round 2: (R2-F1) the by-reference allow-list covers SYNC same-file helpers too; (R2-F2) a wrapper
// root's argument earns credit only as THE handler (no inline function beside it), and only the wrapped
// function is walked as the entry.
// ---------------------------------------------------------------------------

describe('#1738 R2-F1: a referenced SYNC helper earns credit only in the allow-listed shapes', () => {
  const syncHelper = `function check(a: unknown) {\n  if (!canViewSection(a, 'x')) throw new Error('no')\n}\n`
  const action = (stmt: string) =>
    `'use server'\n${syncHelper}export async function saveThing(id: string) {\n  ${stmt}\n  const supabase = await createClient()\n  await supabase.from('things').update({ id }).eq('id', id)\n  return { ok: true }\n}\n`
  const route = (stmt: string) => `${syncHelper}export async function GET() {\n  ${stmt}\n  return Response.json(await load())\n}\n`

  it.each([
    ['setTimeout', 'setTimeout(check)'],
    ['queueMicrotask', 'queueMicrotask(check)'],
    ['after()', 'after(check)'],
    ['an alias binding', 'const later = check'],
    ['forEach thisArg', 'ids.forEach(log, check)'],
    ['map thisArg', 'ids.map(log, check)'],
    ['an object property', 'const o = { check }'],
    ['an array literal', 'const fns = [check]'],
    ['a wrapper call that is not the declaration root', 'wrap(null, check)'],
    ['.then success slot', 'p.then(check)'],
    ['.catch', 'p.catch(check)'],
  ])('NEGATIVE: %s earns no credit (action and route)', (_label, stmt) => {
    expect(flagged(action(stmt))).toEqual(['saveThing'])
    expect(routeFlagged(route(stmt))).toEqual(['GET'])
  })

  it.each([
    ['some', 'SECTIONS.some(check)'],
    ['forEach', 'ids.forEach(check)'],
    ['every', 'ids.every(check)'],
    ['filter', 'ids.filter(check)'],
    ['map', 'ids.map(check)'],
    ['forEach parenthesised', 'ids.forEach((check))'],
    ['forEach `as any`', 'ids.forEach(check as any)'],
    ['forEach non-null', 'ids.forEach(check!)'],
  ])('POSITIVE: a sync helper as the first argument of an inline iterator (%s) keeps the credit (action and route)', (_label, stmt) => {
    expect(flagged(action(stmt))).toEqual([])
    expect(routeFlagged(route(stmt))).toEqual([])
  })

  it('POSITIVE: a called sync helper and a sync helper handed to the declaration-root wrapper keep the credit', () => {
    expect(flagged(action('check(access)'))).toEqual([])
    const src = `'use server'\n${syncHelper}export const save = withRateLimit(null, check)\n`
    expect(flagged(src)).toEqual([])
  })
})

describe('#1738 R2-F2: a wrapper-root argument earns credit only as the handler', () => {
  const write = `const sb = await createClient()\n  await sb.from('t').update({ id }).eq('id', id)`
  const gated = `async function _gated() {\n  await requireAdmin()\n}\n`

  it('NEGATIVE: a gate reference beside an inline handler is not the handler', () => {
    const src = `'use server'\n${gated}export const save = withRateLimit(null, async (id: string) => {\n  ${write}\n}, _gated)\n`
    expect(flagged(src)).toEqual(['save'])
  })

  it('NEGATIVE: a sibling inline function of the root is not walked as the handler', () => {
    const src = `'use server'\nexport const save = withX(async (id: string) => {\n  ${write}\n}, () => requireAdmin())\n`
    expect(flagged(src)).toEqual(['save'])
  })

  it('NEGATIVE: a gate inside a sibling function of the root earns no credit (even awaited)', () => {
    const src = `'use server'\nexport const save = withX(async (id: string) => {\n  ${write}\n}, async () => {\n  await requireAdmin()\n})\n`
    expect(flagged(src)).toEqual(['save'])
  })

  it('NEGATIVE: a bare un-awaited call of a helper whose gate sits in the SECOND function argument is not credited', () => {
    const helper = `const assertCan = withX(() => 1, async () => {\n  await requireAdmin()\n})\n`
    const src = `'use server'\n${helper}export async function saveThing(id: string) {\n  assertCan()\n  ${write}\n}\n`
    expect(flagged(src)).toEqual(['saveThing'])
  })

  it('POSITIVE: the first (wrapped) function of the root keeps its credit, whatever follows it', () => {
    const src = `'use server'\nexport const save = withX(async (id: string) => {\n  await requireAdmin()\n  ${write}\n}, { key: 'k' })\n`
    expect(flagged(src)).toEqual([])
  })

  it('POSITIVE: a reference as the only handler of the root keeps its credit', () => {
    const src = `'use server'\n${gated}export const save = withRateLimit(null, _gated)\n`
    expect(flagged(src)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// #1738 round 3: the "inline function beside the handler" test sees through conditional branches and
// `await`, on both sides: a sibling function there is blanked as nested (R3-B1), and it also stops a
// helper reference in the same initializer from being credited as the handler (R3-F1).
// ---------------------------------------------------------------------------

describe('#1738 R3: conditional / awaited sibling functions of a wrapper root', () => {
  const write = `const sb = await createClient()\n  await sb.from('t').update({ id }).eq('id', id)`
  const gated = `async function _gated() {\n  await requireAdmin()\n}\n`
  const src = (init: string, helper = '') => `'use server'\n${helper}export const save = ${init}\n`
  const handler = `async (id: string) => {\n  ${write}\n}`

  it.each([
    ['a conditional sibling holding the gate', `withX(${handler}, cond ? async () => {\n  await requireAdmin()\n} : undefined)`, ''],
    ['an awaited IIFE sibling holding the gate', `withX(${handler}, await (async () => {\n  await requireAdmin()\n})())`, ''],
    ['an awaited parenthesised arrow sibling holding the gate', `withX(${handler}, await (async () => {\n  await requireAdmin()\n}))`, ''],
    ['a nested conditional sibling holding the gate', `withX(${handler}, a ? (b ? async () => {\n  await requireAdmin()\n} : undefined) : undefined)`, ''],
    ['a reference beside a conditional inline handler', `withX(_gated, cond ? ${handler} : undefined)`, gated],
    ['a reference beside an awaited inline handler', `withX(_gated, await (${handler}))`, gated],
    ['a reference beside an awaited IIFE handler', `withX(_gated, await (${handler})())`, gated],
  ])('NEGATIVE: %s earns no credit', (_label, init, helper) => {
    expect(flagged(src(init, helper))).toEqual(['save'])
  })

  it('POSITIVE: a single gated handler and the wrapped function plus options keep their credit', () => {
    const gatedHandler = `async (id: string) => {\n  await requireAdmin()\n  ${write}\n}`
    expect(flagged(src(`withX(${gatedHandler})`))).toEqual([])
    expect(flagged(src(`withX(${gatedHandler}, cond ? { key: 'k' } : undefined)`))).toEqual([])
    expect(flagged(src('withRateLimit(null, _gated)', gated))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// #1738 round 4: the handler of a wrapper root is the FIRST function in source order (callee before
// arguments, both conditional branches); a gate-only function elsewhere in the initializer never stands in.
// ---------------------------------------------------------------------------

describe('#1738 R4: handler selection is the first function in source order', () => {
  const write = `const sb = await createClient()\n  await sb.from('t').update({ id }).eq('id', id)`
  const noGate = `async (id: string) => {\n  ${write}\n}`
  const otherNoGate = `async (id: string) => {\n  ${write}\n  return 1\n}`
  const gatedHandler = `async (id: string) => {\n  await requireAdmin()\n  ${write}\n}`
  const gateArrow = `async () => {\n  await requireAdmin()\n}`
  const src = (init: string) => `'use server'\nexport const save = ${init}\n`

  it.each([
    ['a conditional handler before a gate-only sibling', `withX(cond ? ${noGate} : undefined, ${gateArrow})`],
    ['a conditional handler (either branch) before a gate-only sibling', `withX(cond ? ${noGate} : ${otherNoGate}, ${gateArrow})`],
    ['a handler in the false branch before a gate-only sibling', `withX(cond ? undefined : ${noGate}, ${gateArrow})`],
    ['a curried handler with a gate-only outer argument', `withX(${noGate})(${gateArrow})`],
    ['a curried conditional handler with a gate-only outer argument', `withX(cond ? ${noGate} : undefined)(${gateArrow})`],
  ])('NEGATIVE: %s earns no credit', (_label, init) => {
    expect(flagged(src(init))).toEqual(['save'])
  })

  it.each([
    ['a gated handler', `withX(${gatedHandler})`],
    ['a parenthesised cast gated handler', `withX((${gatedHandler}) as Fn)`],
    ['a curried gated handler', `withX(${gatedHandler})({ key: 'k' })`],
  ])('POSITIVE: %s keeps its credit', (_label, init) => {
    expect(flagged(src(init))).toEqual([])
  })

  it('NEGATIVE: a helper whose conditional branches disagree on async stays async (a bare call earns no credit)', () => {
    const helper = `const assertCan = withX(cond ? () => 1 : async () => {\n  await requireAdmin()\n})\n`
    const action = `'use server'\n${helper}export async function saveThing(id: string) {\n  assertCan()\n  ${write}\n}\n`
    expect(flagged(action)).toEqual(['saveThing'])
  })
})

// ---------------------------------------------------------------------------
// #1738 round 5: FAIL CLOSED on a conditional handler. Credit is a text scan over the merged entry bodies,
// so one gated branch would cover an ungated one; more than one candidate, or any non-function branch, earns
// nothing (hoist the gate above the conditional), and such a helper counts as async.
// ---------------------------------------------------------------------------

describe('#1738 R5: a conditional handler earns no credit', () => {
  const write = `const sb = await createClient()\n  await sb.from('t').update({ id }).eq('id', id)`
  const noGate = `async (id: string) => {\n  ${write}\n}`
  const gated = `async (id: string) => {\n  await requireAdmin()\n  ${write}\n}`
  const ref = `async function _ungated(id: string) {\n  ${write}\n}\n`
  const src = (init: string, helper = '') => `'use server'\n${helper}export const save = ${init}\n`

  it.each([
    ['gated true branch, ungated false branch', `withX(cond ? ${gated} : ${noGate})`, ''],
    ['ungated true branch, gated false branch', `withX(cond ? ${noGate} : ${gated})`, ''],
    ['gated branch, ungated reference', `withX(cond ? ${gated} : _ungated)`, ref],
    ['ungated reference, gated branch', `withX(cond ? _ungated : ${gated})`, ref],
    ['gated true branch, undefined', `withX(cond ? ${gated} : undefined)`, ''],
    ['undefined, gated false branch', `withX(cond ? undefined : ${gated})`, ''],
    ['both branches gated (by design)', `withX(cond ? ${gated} : ${gated})`, ''],
    ['a curried conditional gated handler', `withX(cond ? ${gated} : undefined)({ key: 'k' })`, ''],
    ['a parenthesised conditional', `withX((cond ? ${gated} : ${noGate}))`, ''],
    ['a conditional nested in a conditional', `withX(a ? (b ? ${gated} : ${noGate}) : ${gated})`, ''],
  ])('NEGATIVE: %s', (_label, init, helper) => {
    expect(flagged(src(init, helper))).toEqual(['save'])
  })

  it('NEGATIVE: a helper whose conditional has a non-function branch counts as async (a bare call earns nothing)', () => {
    const helper = `async function inner() {\n  await requireAdmin()\n}\nconst assertCan = withX(cond ? () => 1 : inner)\n`
    const action = (stmt: string) => `'use server'\n${helper}export async function saveThing(id: string) {\n  ${stmt}\n  ${write}\n}\n`
    expect(flagged(action('assertCan()'))).toEqual(['saveThing'])
  })

  it('POSITIVE: a single gated handler, plain, curried or through await, keeps its credit; a conditional options argument is not a handler', () => {
    expect(flagged(src(`withX(${gated})`))).toEqual([])
    expect(flagged(src(`withX(${gated})({ key: 'k' })`))).toEqual([])
    expect(flagged(src(`withX(${gated}, cond ? { key: 'k' } : undefined)`))).toEqual([])
    expect(flagged(src(`withX(cond ? { key: 'k' } : undefined, ${gated})`))).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// #1738 round 6: credit comes only from the ROOT-TO-HANDLER CHAIN of the initializer. A supported root is a
// chain of calls (callee before arguments, looking through parens / as / satisfies / ! / <T> / await) that
// leads to exactly ONE handler; the wrapper callees, simple option arguments and the handler's own body are
// kept, everything else is blanked. Any other shape (conditional, `??`, `||`, comma, element access, array /
// object literal, zero or several handlers) earns nothing, and a helper declared that way counts as async.
// ---------------------------------------------------------------------------

describe('#1738 R6: only the root-to-handler chain earns credit', () => {
  const body = `async (sb) => {\n  await sb.from('x').select('*')\n  return {}\n}`
  const routeSrc = (init: string) => `export const GET = ${init}\n`
  const write = `const sb = await createClient()\n  await sb.from('t').update({ id }).eq('id', id)`
  const gated = `async (id: string) => {\n  await requireAdmin()\n  ${write}\n}`
  const actionSrc = (init: string) => `'use server'\nexport const save = ${init}\n`

  it.each([
    ['a conditional whose true branch is wrapped', `cond ? withCronHealth(CRON, ${body}) : async () => Response.json({ secret: 1 })`],
    ['a conditional whose false branch is wrapped', `cond ? async () => Response.json({ secret: 1 }) : withCronHealth(CRON, ${body})`],
    ['a nullish-coalescing fallback', `pickHandler() ?? withCronHealth(CRON, ${body})`],
    ['an element of an array literal', `[withCronHealth(CRON, ${body}), ungated][1]`],
    ['a comma expression', `(0, withCronHealth(CRON, ${body}))`],
    ['a logical-or fallback', `ungated || withCronHealth(CRON, ${body})`],
    ['a logical-and', `enabled && withCronHealth(CRON, ${body})`],
    ['an object-literal property', `{ GET: withCronHealth(CRON, ${body}) }.GET`],
    ['a wrapper that holds two handlers', `withCronHealth(CRON, ${body}, async () => Response.json({ secret: 1 }))`],
    ['a wrapper call in a non-function argument of another call', `other(withCronHealth(CRON, ${body}), async () => Response.json({ secret: 1 }))`],
  ])('NEGATIVE (route): %s earns no credit', (_label, init) => {
    expect(routeFlagged(routeSrc(init))).toEqual(['GET'])
  })

  it.each([
    ['a nullish-coalescing fallback', `pickHandler() ?? withX(${gated})`],
    ['an element of an array literal', `[withX(${gated}), ungated][1]`],
    ['a comma expression', `(0, withX(${gated}))`],
    ['a logical-or fallback', `ungated || withX(${gated})`],
    ['a conditional', `cond ? withX(${gated}) : ungated`],
    ['two handlers in one wrapper', `withX(${gated}, ${gated})`],
  ])('NEGATIVE (action): %s earns no credit', (_label, init) => {
    expect(flagged(actionSrc(init))).toEqual(['save'])
  })

  it('NEGATIVE: a helper with an unsupported initializer counts as async (a bare call earns nothing)', () => {
    const helper = `const assertCan = pickHandler() ?? withX(async () => {\n  await requireAdmin()\n})\n`
    const action = `'use server'\n${helper}export async function saveThing(id: string) {\n  assertCan()\n  ${write}\n}\n`
    expect(flagged(action)).toEqual(['saveThing'])
  })

  it.each([
    ['a wrapped inline handler', `withCronHealth(CRON, ${body})`],
    ['a wrapper with an options object', `withCronHealth({ name: 'x', retries: 2 }, ${body})`],
    ['a parenthesised cast wrapper', `(withCronHealth(CRON, ${body}) as Handler)`],
    ['a curried wrapper', `withCronHealth(CRON)(${body})`],
    ['an awaited wrapper', `await withCronHealth(CRON, ${body})`],
  ])('POSITIVE (route): %s keeps its credit', (_label, init) => {
    expect(routeFlagged(routeSrc(init))).toEqual([])
  })

  it.each([
    ['a gated inline handler', `withX(${gated})`],
    ['a curried gated handler', `withX(${gated})({ key: 'k' })`],
    ['a wrapper with options and a gated handler', `withX({ key: 'k', limit: 5 }, ${gated})`],
    ['a gated handler under two wrappers', `withA(withB('k', ${gated}))`],
  ])('POSITIVE (action): %s keeps its credit', (_label, init) => {
    expect(flagged(actionSrc(init))).toEqual([])
  })

  it('POSITIVE: a same-file reference handed to the declaration-root wrapper keeps its credit', () => {
    const src = `'use server'\nasync function _save(id: string) {\n  await requireAdmin()\n}\nexport const save = withRateLimit(null, _save)\n`
    expect(flagged(src)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// #1738 round 7: an option argument is never kept as text. A gate NAME passed by reference must not be
// joined to the handler's opening parenthesis by the blanked text between them (`canViewSection   (…`).
// ---------------------------------------------------------------------------

describe('#1738 R7: a gate passed by reference as a wrapper option earns no credit', () => {
  const routeBody = `async () => (Response.json({ ok: 1 }))`
  const actionBody = `async (id: string) => (supabase.from('t').update({ id }).eq('id', id))`

  it.each(['canViewSection', 'isAdminRole'])('NEGATIVE (route and action): %s handed over as an option', (gate) => {
    const shapes = (body: string) => [
      `withX(${gate}, ${body})`,
      `withX(${gate})(${body})`,
      `withX((${gate}), ${body})`,
      `withX({ gate: ${gate} }, ${body})`,
      `withX(${gate} as Fn, ${body})`,
    ]
    for (const init of shapes(routeBody)) expect(routeFlagged(`export const GET = ${init}\n`), init).toEqual(['GET'])
    for (const init of shapes(actionBody)) expect(flagged(`'use server'\nexport const save = ${init}\n`), init).toEqual(['save'])
  })

  it('POSITIVE: a real gate call in the handler, and the cron / rate-limit wrappers, keep their credit', () => {
    expect(routeFlagged(`export const GET = withCronHealth(CRON, async () => (Response.json({ ok: 1 })))\n`)).toEqual([])
    expect(routeFlagged(`export const GET = withCronHealth(CRON.name, async () => ({}))\n`)).toEqual([])
    expect(flagged(`'use server'\nasync function _save(id: string) {\n  await requireAdmin()\n}\nexport const save = withRateLimit(null, _save)\n`)).toEqual([])
  })
})
