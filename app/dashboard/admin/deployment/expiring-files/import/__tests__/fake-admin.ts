// Shared scaffolding for the commit/discard action tests: a chainable query
// builder that records every call and resolves to whatever `handler` returns
// for the (table, calls-so-far) at the moment the chain is awaited.
export type Call = [string, unknown[]]
export type Handler = (table: string, calls: Call[]) => { data?: unknown; error?: unknown; count?: number } | undefined

export const methods = (calls: Call[]) => calls.map(([m]) => m)
export const hasCall = (calls: Call[], m: string) => calls.some(([name]) => name === m)
export const callArgs = (calls: Call[], m: string) => calls.find(([name]) => name === m)?.[1]

/** One `admin.rpc(fn, args)` call, in order. */
export interface RpcCall { fn: string; args: any }
/** Answers an rpc call; a throw rejects the call (a dropped connection). */
export type RpcHandler = (fn: string, args: any, index: number) => { data?: unknown; error?: unknown } | undefined | Promise<{ data?: unknown; error?: unknown } | undefined>

export function makeFakeAdmin(handler: Handler, rpcHandler?: RpcHandler) {
  const chains: Array<{ table: string; calls: Call[] }> = []
  const rpcCalls: RpcCall[] = []
  const rpc = async (fn: string, args: any) => {
    rpcCalls.push({ fn, args })
    return { data: null, error: null, ...((await rpcHandler?.(fn, args, rpcCalls.length - 1)) ?? {}) }
  }
  const settle = (table: string, calls: Call[]) => ({ data: null, error: null, ...(handler(table, calls) ?? {}) })
  const from = (table: string) => {
    const calls: Call[] = []
    chains.push({ table, calls })
    const q: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') return (res: (v: unknown) => void, rej?: (e: unknown) => void) => Promise.resolve(settle(table, calls)).then(res, rej)
        if (prop === 'maybeSingle' || prop === 'single') return async () => settle(table, calls)
        return (...args: unknown[]) => { calls.push([prop, args]); return q }
      },
    })
    return q
  }
  return { admin: { from, rpc } as any, chains, rpcCalls }
}
