// In-memory stand-in for the doc201_digest_claim_* RPCs (migration 20261120100000), mirroring their semantics so the digests' retry-after-
// recovery behaviour can be exercised without a database (the real SQL is proved by supabase/tests/doc201_digest_claims_delivered.test.sql).
// The clock is manual: advance() moves "now" so a claim can go stale.
export type FakeClaimRow = { token: string; claimedAt: number; delivered: boolean }

export function fakeClaimsDb() {
  const rows = new Map<string, FakeClaimRow>()
  let now = 1_000_000
  let n = 0
  /** Make a named RPC answer with an error (the database is down for it). */
  const down = { take: false, delivered: false, release: false }
  const calls: { fn: string; args: Record<string, unknown> }[] = []
  const key = (a: Record<string, unknown>) => `${a.p_kind}|${a.p_window_key}`

  const rpc = async (fn: string, a: Record<string, unknown>): Promise<{ data: unknown; error: unknown }> => {
    calls.push({ fn, args: a })
    const err = { data: null, error: { code: 'XX000' } }
    if (fn === 'doc201_digest_claim_take') {
      if (down.take) return err
      const k = key(a)
      const row = rows.get(k)
      const token = `tok-${++n}`
      if (!row) {
        rows.set(k, { token, claimedAt: now, delivered: false })
        return { data: { status: 'claimed', claim_token: token }, error: null }
      }
      if (row.delivered) return { data: { status: 'already_sent' }, error: null }
      if (row.claimedAt < now - Number(a.p_stale_after_seconds) * 1000) {
        rows.set(k, { token, claimedAt: now, delivered: false })
        return { data: { status: 'claimed', claim_token: token }, error: null }
      }
      return { data: { status: 'in_progress' }, error: null }
    }
    if (fn === 'doc201_digest_claim_delivered') {
      if (down.delivered) return err
      const row = rows.get(key(a))
      if (!row || row.delivered || row.token !== a.p_token) return { data: false, error: null }
      row.delivered = true
      return { data: true, error: null }
    }
    if (fn === 'doc201_digest_claim_release') {
      if (down.release) return err
      const row = rows.get(key(a))
      if (!row || row.delivered || row.token !== a.p_token) return { data: false, error: null }
      rows.delete(key(a))
      return { data: true, error: null }
    }
    return { data: null, error: { code: 'unknown rpc' } }
  }
  return { rows, rpc, down, calls, advance: (seconds: number) => { now += seconds * 1000 } }
}
