// lib/sa-payroll/read-failed.ts
//
// supabase-js RESOLVES failures instead of throwing: a rejected query is `{ error }`, and a network failure that never
// reached the server is `{ error: null, status: 0 }` on some paths. One test for "this read did not produce rows", so
// the three callers that used to carry their own copy cannot drift. A failed read is unknown, never "nothing there".
// Client-safe (no imports).

export function readFailed(r: { error: unknown; status?: number }): boolean {
  return Boolean(r.error) || r.status === 0
}
