// Which Anthropic API key (and so which Anthropic account) a grammar call
// bills. UIRs may use a separate key; every other kind uses the main key.
// Server-only: reads process.env and builds SDK clients. Only env var NAMES
// ever leave this module toward the UI, never a key value.
import 'server-only'
import Anthropic from '@anthropic-ai/sdk'
import type { GrammarKind } from './kinds'

export type ApiKeyEnv = 'ANTHROPIC_API_KEY' | 'ANTHROPIC_API_KEY_UIR' | 'ANTHROPIC_API_KEY_2'

/** Key-pool mode (plan Task 17, spec D18): ANTHROPIC_API_KEY_2 is set to a key different from ANTHROPIC_API_KEY. Then the
 *  two keys are slots 1 and 2 of one pool (lib/ai-grammar/key-pool.ts) and the per-kind UIR key is not used. With no second
 *  key every function below behaves exactly as it did before the pool existed. */
export function poolEnabled(): boolean {
  const first = process.env.ANTHROPIC_API_KEY?.trim()
  const second = process.env.ANTHROPIC_API_KEY_2?.trim()
  return !!first && !!second && first !== second
}

/** The env var that holds the SECOND account's key: the pool's slot 2, else the legacy per-kind UIR key. */
function secondEnv(): ApiKeyEnv {
  return poolEnabled() ? 'ANTHROPIC_API_KEY_2' : 'ANTHROPIC_API_KEY_UIR'
}

/** The env var NAME actually in effect for a kind, after the fallback: `uir`
 *  uses ANTHROPIC_API_KEY_UIR only when it is set and non-blank; otherwise
 *  (and for every other kind) ANTHROPIC_API_KEY. */
export function apiKeyEnvFor(kind: GrammarKind): Exclude<ApiKeyEnv, 'ANTHROPIC_API_KEY_2'> {
  if (poolEnabled()) return 'ANTHROPIC_API_KEY' // the pool picks the key per call; kind-based routing is off
  if (kind === 'uir' && process.env.ANTHROPIC_API_KEY_UIR?.trim()) return 'ANTHROPIC_API_KEY_UIR'
  return 'ANTHROPIC_API_KEY'
}

/** Short key id stored on ai_grammar_runs.api_key: 'main' (ANTHROPIC_API_KEY)
 *  or 'uir' (ANTHROPIC_API_KEY_UIR). */
export type ApiKeyId = 'main' | 'uir'

export function apiKeyIdOf(env: ApiKeyEnv): ApiKeyId {
  return env === 'ANTHROPIC_API_KEY_UIR' || env === 'ANTHROPIC_API_KEY_2' ? 'uir' : 'main'
}

/** The key id a live call for `kind` is made with RIGHT NOW (same fallback as
 *  `clientFor`: a UIR with no UIR key bills 'main'). Recorded on the run. */
export function apiKeyIdFor(kind: GrammarKind): ApiKeyId {
  return apiKeyIdOf(apiKeyEnvFor(kind))
}

/** The key id of the client `otherClientFor(kind)` returns (the opposite of `apiKeyIdFor`). */
export function otherApiKeyIdFor(kind: GrammarKind): ApiKeyId {
  return apiKeyIdFor(kind) === 'main' ? 'uir' : 'main'
}

/** Plain-text label for each key's Anthropic account, for the Settings UI.
 *  The account emails are NOT in the repo: they come from the non-secret env
 *  vars ANTHROPIC_API_KEY_ACCOUNT / ANTHROPIC_API_KEY_UIR_ACCOUNT, falling
 *  back to "main key" / "UIR key" when unset or blank. */
export function apiKeyAccountLabels(): Record<ApiKeyId, string> {
  if (poolEnabled()) return { main: 'Account 1', uir: 'Account 2' }
  return {
    main: process.env.ANTHROPIC_API_KEY_ACCOUNT?.trim() || 'main key',
    uir: process.env.ANTHROPIC_API_KEY_UIR_ACCOUNT?.trim() || 'UIR key',
  }
}

const cache = new Map<string, Anthropic>()
function clientForEnv(env: ApiKeyEnv): Anthropic {
  // Trimmed once so the client, its cache key and the routing predicates above
  // (which all compare trimmed values) agree on what "the same key" means.
  const apiKey = process.env[env]?.trim() || undefined
  // One client per distinct key VALUE: UIR falling back to the main key shares its client.
  const cacheKey = apiKey ?? ''
  let c = cache.get(cacheKey)
  if (!c) {
    // The SDK binds fetch at construction; resolving globalThis.fetch per call keeps this client behind the staging
    // outbound guard (lib/staging/fetch-guard.ts), which wraps the global at startup.
    c = new Anthropic({ apiKey, fetch: (...a: Parameters<typeof fetch>) => globalThis.fetch(...a) })
    cache.set(cacheKey, c)
  }
  return c
}

/** The SDK client for a kind (cached per distinct key value). */
export function clientFor(kind: GrammarKind): Anthropic {
  return clientForEnv(apiKeyEnvFor(kind))
}

/** The client for the OTHER account than `kind` currently uses, or null when
 *  there is no distinct second key (UIR key unset/blank, or equal to the main
 *  key). Used by the batch collector to find a batch created before a key
 *  change, which lives in the other account. */
export function otherClientFor(kind: GrammarKind): Anthropic | null {
  const inUse = apiKeyEnvFor(kind)
  const other: ApiKeyEnv = inUse === 'ANTHROPIC_API_KEY' ? secondEnv() : 'ANTHROPIC_API_KEY'
  const otherKey = process.env[other]?.trim()
  if (!otherKey || otherKey === process.env[inUse]?.trim()) return null
  return clientForEnv(other)
}

/** Every distinct client currently configured (main first). */
export function allClients(): Anthropic[] {
  const out: Anthropic[] = [clientForEnv('ANTHROPIC_API_KEY')]
  const second = secondEnv()
  const uir = process.env[second]?.trim()
  if (uir && uir !== process.env.ANTHROPIC_API_KEY?.trim()) out.push(clientForEnv(second))
  return out
}

/** Pool slot -> the short key id stored on ai_grammar_runs.api_key (slot 1 = 'main', slot 2 = 'uir', so the per-key spend
 *  report keeps working). */
export function apiKeyIdForSlot(slot: 1 | 2): ApiKeyId {
  return slot === 1 ? 'main' : 'uir'
}

/** The SDK client for a pool slot (cached per key value). Only meaningful in pool mode; slot 2 without a key is an Anthropic
 *  client with no key, which fails on its first call. */
export function clientForSlot(slot: 1 | 2): Anthropic {
  return clientForEnv(slot === 1 ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_API_KEY_2')
}

/** Test seam: drop cached clients so a test can change env between cases. */
export function resetClientCache(): void {
  cache.clear()
}
