import { afterEach, describe, expect, it, vi } from 'vitest'
import { combineChunks, createChunks, createServerClient, stringToBase64URL } from '@supabase/ssr'
import { decodeSessionId } from '../session-cookie'
import {
  authStorageKey,
  combineChunksSync,
  decodeSessionUser,
  localSessionUser,
  type LocalSession,
} from '../local-session'

// Synthetic fixtures only: ids `u-a`, `u-b`, emails `*@example.test`.
const KEY = 'sb-fixture-auth-token'
const PAST = 1_000_000_000 // 2001: an expired session must still count as the user

function jwt(sub: string): string {
  const header = stringToBase64URL(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const payload = stringToBase64URL(JSON.stringify({ sub, exp: PAST }))
  return `${header}.${payload}.sig-not-checked`
}

// `user` first, `access_token` after: the splice tests rely on this order.
function sessionJson(id: string, opts: { sub?: string; pad?: number } = {}): string {
  return JSON.stringify({
    user: { id, email: `${id}@example.test`, user_metadata: { pad: 'x'.repeat(opts.pad ?? 0) } },
    access_token: jwt(opts.sub ?? id),
    refresh_token: `refresh-${id}`,
    expires_at: PAST,
    token_type: 'bearer',
  })
}

const encode = (json: string) => `base64-${stringToBase64URL(json)}`
const cookieString = (cs: { name: string; value: string }[]) =>
  cs.map((c) => `${c.name}=${c.value}`).join('; ')
const single = (id: string) => cookieString([{ name: KEY, value: encode(sessionJson(id)) }])
const decode = (s: string) => decodeSessionUser(s, KEY)

// Chunk size that puts the whole `user` object in chunk 0 and the access token after it,
// aligned to base64 groups so two equal-length sessions splice into valid JSON.
function spliceChunkSize(json: string): number {
  const bytes = json.indexOf('"access_token"')
  return 7 + 4 * Math.ceil(bytes / 3)
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// A session whose access token carries (or lacks) the `session_id` claim.
function sessionWithSid(id: string, sessionId: string | null, opts: { sub?: string } = {}): string {
  const h = stringToBase64URL(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const claims: Record<string, unknown> = { sub: opts.sub ?? id, exp: PAST }
  if (sessionId !== null) claims.session_id = sessionId
  const p = stringToBase64URL(JSON.stringify(claims))
  return JSON.stringify({ user: { id }, access_token: `${h}.${p}.sig`, refresh_token: 'r', expires_at: PAST })
}
const withSid = (id: string, sessionId: string | null, opts: { sub?: string } = {}) =>
  cookieString([{ name: KEY, value: encode(sessionWithSid(id, sessionId, opts)) }])

describe('decodeSessionId (which session of the user the cookie carries)', () => {
  it('reads the access token\'s session_id claim', () => {
    expect(decodeSessionId(withSid('u-a', 'sess-1'), KEY)).toBe('sess-1')
  })

  it('is the same for the same session and different for a new sign-in of the same user', () => {
    expect(decodeSessionId(withSid('u-a', 'sess-1'), KEY)).toBe(decodeSessionId(withSid('u-a', 'sess-1'), KEY))
    expect(decodeSessionId(withSid('u-a', 'sess-2'), KEY)).not.toBe(decodeSessionId(withSid('u-a', 'sess-1'), KEY))
  })

  it('works across chunked cookies', () => {
    const full = encode(sessionWithSid('u-a', 'sess-1'))
    const chunks = createChunks(KEY, full, Math.ceil(full.length / 3) + 1)
    expect(chunks.length).toBeGreaterThan(1)
    expect(decodeSessionId(cookieString(chunks), KEY)).toBe('sess-1')
  })

  it.each([
    ['no session_id claim', withSid('u-a', null)],
    ['no cookie', ''],
    ['corrupt cookie', `${KEY}=base64-!!!!not*base64!!!!`],
    ['torn write (token names another user)', withSid('u-a', 'sess-1', { sub: 'u-b' })],
    ['a session without a token', cookieString([{ name: KEY, value: encode(JSON.stringify({ user: { id: 'u-a' } })) }])],
  ])('null (callers fail closed) for %s', (_label, cookies) => {
    expect(decodeSessionId(cookies, KEY)).toBeNull()
  })
})

describe('decodeSessionUser', () => {
  it('expired single cookie -> user', () => {
    expect(decode(single('u-a'))).toEqual({ kind: 'user', id: 'u-a' })
  })

  it('expired 3-chunk cookie -> user', () => {
    const full = encode(sessionJson('u-a', { pad: 300 }))
    const chunks = createChunks(KEY, full, Math.ceil(full.length / 3) + 1)
    expect(chunks.map((c) => c.name)).toEqual([`${KEY}.0`, `${KEY}.1`, `${KEY}.2`])
    expect(decode(cookieString(chunks))).toEqual({ kind: 'user', id: 'u-a' })
  })

  it('no cookie -> signed-out', () => {
    expect(decode('')).toEqual({ kind: 'signed-out' })
  })

  it('only unrelated cookies -> signed-out', () => {
    expect(decode('theme=dark; sb-other-auth-token=zzz; ew-flag=1')).toEqual({ kind: 'signed-out' })
  })

  it('corrupt base64 -> unknown', () => {
    expect(decode(`${KEY}=base64-!!!!not*base64!!!!`)).toEqual({ kind: 'unknown' })
  })

  it('valid base64, invalid JSON -> unknown', () => {
    expect(decode(`${KEY}=${encode('{"user":')}`)).toEqual({ kind: 'unknown' })
  })

  it('JSON without user.id string -> unknown', () => {
    for (const body of [
      { user: {} },
      { user: { id: 7 } },
      { user: { id: '' } },
      { user: null },
      { access_token: jwt('u-a') },
      [],
      'text',
    ]) {
      expect(decode(`${KEY}=${encode(JSON.stringify(body))}`)).toEqual({ kind: 'unknown' })
    }
  })

  it('torn chunk mix of two sessions -> unknown, never the other user id', () => {
    const a = createChunks(KEY, encode(sessionJson('u-a', { pad: 400 })), 200)
    const b = createChunks(KEY, encode(sessionJson('u-b', { pad: 100 })), 200)
    expect(a.length).not.toBe(b.length)
    const torn = [b[0], b[1], a[2], ...a.slice(3)]
    const out = decode(cookieString(torn))
    expect(out).toEqual({ kind: 'unknown' })
    // and the other direction
    expect(decode(cookieString([a[0], a[1], b[2] ?? a[2]]))).toEqual({ kind: 'unknown' })
  })

  it('equal-length two-session splice -> unknown (Fable F9)', () => {
    const jsonA = sessionJson('u-a', { pad: 200 })
    const jsonB = sessionJson('u-b', { pad: 200 })
    expect(jsonA.length).toBe(jsonB.length)
    const size = spliceChunkSize(jsonA)
    const a = createChunks(KEY, encode(jsonA), size)
    const b = createChunks(KEY, encode(jsonB), size)
    expect(a.length).toBeGreaterThanOrEqual(2)
    expect(a.length).toBe(b.length)
    // sanity: each set alone decodes to its own user
    expect(decode(cookieString(a))).toEqual({ kind: 'user', id: 'u-a' })
    expect(decode(cookieString(b))).toEqual({ kind: 'user', id: 'u-b' })
    // mid-write: new.0 + old.1.. (the library writes in index order)
    expect(decode(cookieString([b[0], ...a.slice(1)]))).toEqual({ kind: 'unknown' })
    expect(decode(cookieString([a[0], ...b.slice(1)]))).toEqual({ kind: 'unknown' })
  })

  it('user.id that disagrees with the access token sub -> unknown, never the token sub', () => {
    const json = sessionJson('u-a', { sub: 'u-b' })
    expect(decode(cookieString([{ name: KEY, value: encode(json) }]))).toEqual({ kind: 'unknown' })
  })

  it('session without a readable access token -> unknown', () => {
    for (const token of [undefined, 'not-a-jwt', 'a.!!!.c']) {
      const body = JSON.parse(sessionJson('u-a'))
      if (token === undefined) delete body.access_token
      else body.access_token = token
      expect(decode(`${KEY}=${encode(JSON.stringify(body))}`)).toEqual({ kind: 'unknown' })
    }
  })

  it('only the code-verifier cookie present -> signed-out (Fable F17)', () => {
    expect(decode(`${KEY}-code-verifier=abc123`)).toEqual({ kind: 'signed-out' })
    expect(decode(`${KEY}-code-verifier=abc123; theme=dark`)).toEqual({ kind: 'signed-out' })
  })

  it('code-verifier cookie next to a session never replaces it', () => {
    expect(decode(`${single('u-a')}; ${KEY}-code-verifier=abc123`)).toEqual({ kind: 'user', id: 'u-a' })
  })

  it('duplicate cookie names in the string -> unknown (Fable F17)', () => {
    expect(decode(`${single('u-a')}; ${single('u-b')}`)).toEqual({ kind: 'unknown' })
    const chunks = createChunks(KEY, encode(sessionJson('u-a', { pad: 300 })), 200)
    expect(decode(`${cookieString(chunks)}; ${chunks[1].name}=${chunks[1].value}`)).toEqual({ kind: 'unknown' })
  })

  it('duplicate unrelated cookie names are ignored', () => {
    expect(decode(`dup=1; dup=2; ${single('u-a')}`)).toEqual({ kind: 'user', id: 'u-a' })
  })

  it('single cookie plus stale chunks -> single wins (Fable F17)', () => {
    const stale = createChunks(KEY, encode(sessionJson('u-b', { pad: 300 })), 200)
    expect(decode(`${single('u-a')}; ${cookieString(stale)}`)).toEqual({ kind: 'user', id: 'u-a' })
  })

  it('stale chunks past a gap are ignored', () => {
    const chunks = createChunks(KEY, encode(sessionJson('u-a', { pad: 300 })), 200)
    const extra = { name: `${KEY}.7`, value: 'junk' }
    expect(decode(cookieString([...chunks, extra]))).toEqual({ kind: 'user', id: 'u-a' })
  })

  it('chunks that do not start at .0 -> unknown, not signed-out', () => {
    const chunks = createChunks(KEY, encode(sessionJson('u-a', { pad: 300 })), 200)
    expect(decode(cookieString(chunks.slice(1)))).toEqual({ kind: 'unknown' })
  })

  it('impersonation: cookie names impersonated user B -> user B, never the admin', () => {
    const imp = `eaglewatch_imp_backup=${encode(sessionJson('u-admin'))}`
    expect(decode(`${imp}; ${single('u-b')}`)).toEqual({ kind: 'user', id: 'u-b' })
  })

  it('impersonation: backup httpOnly cookie names in the string are ignored', () => {
    const backup = createChunks('eaglewatch_imp_backup', encode(sessionJson('u-admin', { pad: 300 })), 200)
    expect(backup.length).toBeGreaterThan(1)
    // backup alone is not a session
    expect(decode(cookieString(backup))).toEqual({ kind: 'signed-out' })
    expect(decode(`eaglewatch_imp_backup=${encode(sessionJson('u-admin'))}`)).toEqual({ kind: 'signed-out' })
    // and next to a real session it is not parsed as one
    expect(decode(`${cookieString(backup)}; ${single('u-b')}`)).toEqual({ kind: 'user', id: 'u-b' })
  })

  it('console spies never receive an argument containing any fixture cookie substring (Fable F16)', () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    )
    const corrupt = `${KEY}=base64-!!!!not*base64!!!!`
    const badJson = `${KEY}=${encode('{"user":')}`
    const torn = createChunks(KEY, encode(sessionJson('u-a', { pad: 300 })), 200).slice(1)
    const cases = [corrupt, badJson, cookieString(torn)]
    vi.stubGlobal('document', { get cookie() { return corrupt } })
    for (const c of cases) decode(c)
    localSessionUser()
    const logged = spies.flatMap((s) => s.mock.calls.flat()).map((a) => String(a))
    for (const needle of ['!!!!not*base64', '{"user":', 'base64-', torn[0].value.slice(8, 40), 'example.test']) {
      expect(logged.some((l) => l.includes(needle))).toBe(false)
    }
  })
})

describe('combineChunksSync', () => {
  const get = (cs: { name: string; value: string }[]) => (name: string) =>
    cs.find((c) => c.name === name)?.value ?? null

  it('sync join equals await combineChunks(...) for single, 2- and 3-chunk fixtures (Fable F4)', async () => {
    const full = encode(sessionJson('u-a', { pad: 300 }))
    const fixtures = [
      createChunks(KEY, encode(sessionJson('u-a'))), // single
      createChunks(KEY, full, Math.ceil(full.length / 2) + 1), // 2 chunks
      createChunks(KEY, full, Math.ceil(full.length / 3) + 1), // 3 chunks
      [], // nothing
      [{ name: `${KEY}.1`, value: 'x' }], // starts at .1
      [{ name: KEY, value: 'single' }, { name: `${KEY}.0`, value: 'stale' }], // single wins
      [{ name: `${KEY}.0`, value: 'a' }, { name: `${KEY}.2`, value: 'c' }], // gap
      [{ name: KEY, value: '' }, { name: `${KEY}.0`, value: 'a' }], // empty single falls through
    ]
    expect(fixtures.map((f) => f.length).slice(0, 3)).toEqual([1, 2, 3])
    for (const f of fixtures) {
      expect(combineChunksSync(KEY, get(f))).toEqual(await combineChunks(KEY, async (n) => get(f)(n)))
    }
  })

  it('returns a string or null, not a Promise', () => {
    const out = combineChunksSync(KEY, () => null)
    expect(out).toBeNull()
    expect(typeof (combineChunksSync(KEY, () => 'x') as unknown as { then?: unknown }).then).toBe('undefined')
  })
})

describe('localSessionUser', () => {
  it('reads document.cookie and returns the user synchronously, never a Promise', () => {
    vi.stubGlobal('document', { cookie: `${KEY}=${encode(sessionJson('u-a'))}` })
    // NEXT_PUBLIC_SUPABASE_URL decides the key; pin it for the test.
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.supabase.co')
    const out = localSessionUser()
    expect(typeof (out as unknown as { then?: unknown }).then).toBe('undefined')
    expect(out).toEqual({ kind: 'user', id: 'u-a' })
    // type-level: the return type is LocalSession, not a Promise (checked by `npm run typecheck`)
    const typed: LocalSession = localSessionUser()
    expect(typed.kind).toBe('user')
    vi.unstubAllEnvs()
  })

  it('document.cookie access throws -> unknown', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.supabase.co')
    vi.stubGlobal('document', {
      get cookie(): string {
        throw new Error('SecurityError')
      },
    })
    expect(localSessionUser()).toEqual({ kind: 'unknown' })
    vi.unstubAllEnvs()
  })

  it('no document (node) -> unknown', () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.supabase.co')
    expect(typeof document).toBe('undefined')
    expect(localSessionUser()).toEqual({ kind: 'unknown' })
    vi.unstubAllEnvs()
  })

  it('no document cookie at all -> signed-out; missing env URL -> unknown', () => {
    vi.stubGlobal('document', { cookie: '' })
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://fixture.supabase.co')
    expect(localSessionUser()).toEqual({ kind: 'signed-out' })
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '')
    expect(localSessionUser()).toEqual({ kind: 'unknown' })
    vi.unstubAllEnvs()
  })
})

describe('authStorageKey', () => {
  async function writtenCookieNames(url: string): Promise<string[]> {
    const collected: { name: string; value: string }[] = []
    const userJson = { id: 'u-a', aud: 'authenticated', email: 'u-a@example.test' }
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify(userJson), { status: 200, headers: { 'content-type': 'application/json' } })
    const ssr = createServerClient(url, 'anon-key-fixture', {
      global: { fetch: fakeFetch },
      cookies: {
        getAll: () => collected.map(({ name, value }) => ({ name, value })),
        setAll: (toSet) => {
          for (const { name, value } of toSet) {
            const existing = collected.find((c) => c.name === name)
            if (existing) existing.value = value
            else collected.push({ name, value })
          }
        },
      },
    })
    await ssr.auth.setSession({
      access_token: jwtWithExp('u-a', Math.floor(Date.now() / 1000) + 3600),
      refresh_token: 'refresh-fixture',
    })
    await new Promise((r) => setTimeout(r, 20))
    return collected.map((c) => c.name)
  }

  function jwtWithExp(sub: string, exp: number): string {
    const h = stringToBase64URL(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
    const p = stringToBase64URL(JSON.stringify({ sub, exp, aud: 'authenticated', role: 'authenticated' }))
    return `${h}.${p}.sig`
  }

  it.each([
    ['http://127.0.0.1:54321', 'sb-127-auth-token'],
    ['https://fixture.supabase.co', 'sb-fixture-auth-token'],
  ])('equals the cookie name createServerClient writes for %s', async (url, expected) => {
    expect(authStorageKey(url)).toBe(expected)
    const names = await writtenCookieNames(url)
    expect(names.length).toBeGreaterThan(0)
    expect(names.every((n) => n === expected || n.startsWith(`${expected}.`))).toBe(true)
  })

  it('a malformed URL throws (callers catch -> unknown)', () => {
    expect(() => authStorageKey('not a url')).toThrow()
  })
})
