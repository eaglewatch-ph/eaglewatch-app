// lib/storage/path-scope.ts
// Pure: "does this storage key belong to this owner?" — the read-side twin of
// the ownership checks the write side already performs.
//
// Every private bucket in this app encodes ownership in the object path
// (`employee-documents` → `<employeeId>/…` and `renewals/<employeeId>/…`,
// `hr-documents` → `<area>/<employeeId>/<recordId>/…`) and every upload path
// validates that prefix before storing. The signed-URL minters did not, so a
// caller could hand one employee's id and another employee's path to the same
// action. These helpers give that check a single definition, used on both
// sides of the door.
//
// No Supabase, no `next/headers` — safe to import anywhere and unit-tested.

/**
 * True when `path` names an object strictly INSIDE `prefix`.
 *
 * Three rules, each of which is a real bug if dropped:
 *
 * 1. The separator is always part of the compared prefix. `"abc/".startsWith("ab")`
 *    is `true`, so a bare `startsWith` lets `<employeeId>abc/scan.pdf` pass an
 *    `<employeeId>` check. This is the trap the tests exist to pin down.
 * 2. Something must follow the prefix. The folder itself is not an object, and
 *    an empty remainder usually means a caller stopped building the path early.
 * 3. Every segment is a real name. `..`, `.`, an empty segment (`//`), a leading
 *    slash or a backslash are rejected outright rather than normalised, because
 *    a storage key never legitimately contains them and "normalise, then
 *    compare" is how traversal checks are defeated.
 *
 * An empty `prefix` is rejected too — otherwise a caller who forgot to pass the
 * owner id would silently put every object in scope, which is the failure this
 * module exists to prevent.
 */
export function isPathUnderScope(path: string, prefix: string): boolean {
  if (typeof path !== 'string' || typeof prefix !== 'string') return false

  const key = path.trim()
  if (!key) return false
  if (key.includes('\\')) return false
  if (key.startsWith('/')) return false
  if (key.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) return false

  // Accept a prefix given with or without its trailing separator, then always
  // compare WITH it (rule 1).
  const scope = prefix.trim().replace(/\/+$/, '')
  if (!scope) return false

  return key.startsWith(`${scope}/`) && key.length > scope.length + 1
}

/**
 * True when `path` is an `employee-documents` object owned by `employeeId`.
 *
 * The bucket has two conventions and both are legitimate: records uploaded from
 * the profile Documents tab land at `<employeeId>/…` (`lib/employees/documents.ts`),
 * while 201 renewal submissions land at `renewals/<employeeId>/…`
 * (`lib/doc201/renewal-submit.ts`). A read-side check has to accept either.
 */
export function isEmployeeDocumentPath(path: string, employeeId: string): boolean {
  const id = typeof employeeId === 'string' ? employeeId.trim() : ''
  if (!id) return false
  // `renewals` is a reserved top-level folder, never an employee id — without
  // this, an id of "renewals" would scope to every guard's renewal submissions.
  if (id === 'renewals') return false
  return isPathUnderScope(path, id) || isPathUnderScope(path, `renewals/${id}`)
}
