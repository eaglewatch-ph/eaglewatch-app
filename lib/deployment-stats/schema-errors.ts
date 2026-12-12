// lib/deployment-stats/schema-errors.ts
//
// D10 (design 2026-10-30): the statistics code deploys BEFORE the import-spread migration is applied, so every
// reader of a new column / table / function must also work on the OLD schema. This is the one place that says which
// error codes mean "that object does not exist (yet)". PostgREST and Postgres spell each case differently, so both
// are listed. Pure and client-safe: no supabase import, so the lib readers and the anomaly rule share it.

/** A column that does not exist (yet): PostgREST schema-cache miss / Postgres undefined_column. */
export const MISSING_COLUMN_CODES: ReadonlySet<string> = new Set(['PGRST204', '42703'])

/** A table or view that does not exist (yet): PostgREST schema-cache miss / Postgres undefined_table. */
export const MISSING_TABLE_CODES: ReadonlySet<string> = new Set(['PGRST205', '42P01'])

/** An RPC function that does not exist (yet): PostgREST schema-cache miss / Postgres undefined_function. */
export const MISSING_FUNCTION_CODES: ReadonlySet<string> = new Set(['PGRST202', '42883'])

/** The `code` of a PostgREST error object or a thrown FetchAllRowsError; undefined for anything else. */
export function errorCode(e: unknown): string | undefined {
  if (typeof e !== 'object' || e === null) return undefined
  const code = (e as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** True when the error's code is one of `codes`. */
export function hasCode(e: unknown, codes: ReadonlySet<string>): boolean {
  const code = errorCode(e)
  return code !== undefined && codes.has(code)
}
