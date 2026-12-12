// The same guard in the jsdom project (every *.test.tsx): proves vitest.setup.ts wires it, so component tests cannot
// reach the network either. The full matrix lives in no-network-guard.test.ts; this is the smoke subset. Like that file
// it never imports vitest.no-network.ts, so removing the setup import makes it fail.
import dns, { resolveMx } from 'node:dns'
import https from 'node:https'
import { afterEach, describe, expect, it } from 'vitest'

type Attempt = { kind: string; target: string }
const drain = (): Attempt[] =>
  (globalThis as unknown as Record<symbol, { attempts: Attempt[] } | undefined>)[Symbol.for('eaglewatch.vitest.noNetworkGuard')]?.attempts.splice(0) ?? []

afterEach(() => {
  drain()
})

describe('no-network guard under jsdom', () => {
  it('is running in jsdom', () => {
    expect(typeof document).toBe('object')
  })

  it('rejects a live fetch, even when the caller swallows the error', async () => {
    await expect(fetch('https://example.com/')).rejects.toThrow('[no-network] unit test tried a live network call: fetch GET https://example.com/')
    await fetch('https://example.org/').catch(() => {})
    expect(drain().map((a) => a.target)).toEqual(['GET https://example.com/', 'GET https://example.org/'])
  })

  it('blocks a raw https request and a dns lookup', async () => {
    const error = await new Promise<Error>((resolve) => {
      try {
        https.get('https://example.com/').on('error', resolve)
      } catch (thrown) {
        resolve(thrown as Error)
      }
    })
    expect(error.message).toMatch(/\[no-network\]/)
    await expect(dns.promises.resolveMx('example.com')).rejects.toThrow(/\[no-network\]/)
    expect(drain().map((a) => a.kind)).toEqual(['socket', 'dns'])
  })

  // Catches: a Vitest version (or a change to the guard's imports) that snapshots the builtin's named exports before the guard patches
  // them, so a named `import { resolveMx } from 'node:dns'` in the first dom file of a vmForks worker escapes the guard. Passes today
  // with or without the guard's getBuiltinModule change; it guards the next regression. Most meaningful when this file runs alone.
  it('a named dns import is the patched function, not the original', async () => {
    expect(resolveMx).toBe(dns.resolveMx)
    const error = await new Promise<Error | null>((resolve) => resolveMx('example.com', (err) => resolve(err)))
    expect(error?.message).toMatch(/\[no-network\]/)
    expect(drain().map((a) => a.kind)).toEqual(['dns'])
  })
})
