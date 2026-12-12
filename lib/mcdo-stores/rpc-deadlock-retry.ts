// Postgres picks one side of a lock-order deadlock and aborts it with 40P01 (deadlock_detected). One RPC is one transaction, so the aborted call
// was rolled back whole (nothing written, GUCs transaction-local) and may be sent once more. The caller decides WHETHER a call is safe to rerun
// (a link is not: a fresh scan could move a store a concurrent save just put on the post); only this one code is ever retried (never 55P03, 23505
// or any other error).
export const DEADLOCK = '40P01'

type RpcResult = { data: unknown; error: { code?: unknown } | null }

export async function rpcRetryOnDeadlock<T extends RpcResult>(call: () => PromiseLike<T>): Promise<T> {
  const first = await call()
  if (first.error?.code !== DEADLOCK) return first
  return await call()
}
