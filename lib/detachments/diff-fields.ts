/**
 * Pure helper for building per-field before/after change arrays.
 * Used by the three detachment write paths that record audit history:
 *  - patchDetachmentFields   (remediation inline edit)
 *  - bulkPatchDetachmentFields (remediation bulk fill)
 *  - updateDetachment         (profile edit form)
 *
 * No I/O; safe to unit-test without any mocking.
 */

/** A single field change recorded in the audit history. */
export type FieldChange = { field: string; before: unknown; after: unknown }

/**
 * Two values are considered equal when:
 * - Strict equality (covers null / string / number / boolean primitives)
 * - Both are arrays of the same length with identical elements at each index
 *   (used for string[] fields like `client_email_recipients`, `supervisor_day_off`)
 *
 * null vs empty-array is NOT equal — "not set" differs from "set to empty".
 * null vs undefined — both normalised to null by the caller, so treated equal.
 */
function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    return a.every((v, i) => v === b[i])
  }
  return false
}

/**
 * Diff two snapshots over the provided keys; return only the changed entries.
 *
 * A key absent from either snapshot is treated as `null`, so a newly-set
 * field (missing before, present after) correctly reports `null → value`.
 *
 * @param before  Pre-update DB row snapshot (or any Record)
 * @param after   Values being written (the validated update / patch payload)
 * @param keys    Fields to check; only these keys are diffed
 */
export function diffFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: readonly string[],
): FieldChange[] {
  const changes: FieldChange[] = []
  for (const key of keys) {
    const b = key in before ? (before[key] ?? null) : null
    const a = key in after  ? (after[key]  ?? null) : null
    if (!valuesEqual(b, a)) {
      changes.push({ field: key, before: b, after: a })
    }
  }
  return changes
}
