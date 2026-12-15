import { describe, expect, it } from 'vitest'
import { isLocalOrPreviewSupabaseUrl, isLocalSupabaseUrl } from '../../e2e/fixtures/local-url.mjs'
import { dbContainerForApiUrl, ensureMcdoUirsRequired, SKIP_HOSTED_MESSAGE, switchOnSql } from '../../e2e/fixtures/mcdo-uirs-required.mjs'

describe('isLocalSupabaseUrl', () => {
  it.each(['http://127.0.0.1:54321', 'http://localhost:54321', 'https://localhost', 'http://127.0.0.1'])(
    'accepts %s',
    (url) => expect(isLocalSupabaseUrl(url)).toBe(true),
  )

  it.each([
    'http://localhost.evil.com',
    'http://localhost.evil.com:54321',
    'http://127.0.0.1.evil.com',
    'http://evil.com/localhost',
    'http://user@evil.com#@localhost',
    'http://abcdefgh-preview.supabase.co',
    'ftp://localhost',
    'localhost:54321',
    'not a url',
    '',
    undefined,
  ])('rejects %s', (url) => expect(isLocalSupabaseUrl(url)).toBe(false))
})

describe('isLocalOrPreviewSupabaseUrl', () => {
  it.each(['http://127.0.0.1:55321', 'http://localhost:54321', 'https://abcdefgh-preview.supabase.co'])(
    'accepts %s',
    (url) => expect(isLocalOrPreviewSupabaseUrl(url)).toBe(true),
  )

  it.each([
    'http://localhost.evil.com',
    'http://127.0.0.1.evil.com',
    'https://abcdefgh.supabase.co',
    'https://evil.com/x-preview.supabase.co',
    'https://x-preview.supabase.co.evil.com',
    undefined,
  ])('rejects %s', (url) => expect(isLocalOrPreviewSupabaseUrl(url)).toBe(false))
})

// #202. Catches: the trigger-bypassing McDonalds write landing in ANOTHER stack's database (a machine runs many), or being attempted
// against a hosted preview project, or flipping EVERY same-named client (clients.name is not unique) and wiping another one's start date.
const CLIENT_ID = 'e2e0c11e-0000-4000-8000-0000000000c1'
describe('ensureMcdoUirsRequired', () => {
  const PS = [
    'supabase_db_eaglewatch-pipeline\t0.0.0.0:57302->5432/tcp',
    'supabase_kong_eaglewatch-pipeline\t8001/tcp, 0.0.0.0:57301->8000/tcp, [::]:57301->8000/tcp',
    'supabase_kong_e2e-ci\t8001/tcp, 0.0.0.0:55321->8000/tcp, [::]:55321->8000/tcp',
    'supabase_db_e2e-ci\t0.0.0.0:55322->5432/tcp',
    'supabase_kong_lonely\t0.0.0.0:60001->8000/tcp',
  ].join('\n')

  it('finds the db container of the stack whose API port the URL names, and no other', () => {
    expect(dbContainerForApiUrl('http://127.0.0.1:55321', PS)).toBe('supabase_db_e2e-ci')
    expect(dbContainerForApiUrl('http://localhost:57301', PS)).toBe('supabase_db_eaglewatch-pipeline')
  })

  it.each([
    ['a port nothing publishes, or one that only prefixes a published port', 'http://127.0.0.1:5532'],
    ['a stack with no db container listed', 'http://127.0.0.1:60001'],
    ['no port', 'http://127.0.0.1'],
  ])('is null for %s', (_label, url) => expect(dbContainerForApiUrl(url, PS)).toBeNull())

  it('a hosted preview target is skipped with the constant line and never reaches docker', () => {
    const logs: string[] = []
    const spawn = () => { throw new Error('docker must not be called') }
    expect(ensureMcdoUirsRequired('https://abcdefgh-preview.supabase.co', CLIENT_ID, { log: (m: string) => logs.push(m), spawn: spawn as never })).toBe('skipped-hosted')
    expect(logs).toEqual([SKIP_HOSTED_MESSAGE])
  })

  it('a local target runs ONE psql session in the matched container, with replica role and a row-scoped, idempotent update', () => {
    const calls: { args: string[]; input?: string }[] = []
    const spawn = (_cmd: string, args: string[], o: { input?: string }) => {
      calls.push({ args, input: o.input })
      return args[0] === 'ps' ? { status: 0, stdout: PS } : { status: 0, stdout: '1\n' }
    }
    const logs: string[] = []
    expect(ensureMcdoUirsRequired('http://127.0.0.1:55321', CLIENT_ID, { log: (m: string) => logs.push(m), spawn: spawn as never })).toBe('done')
    expect(calls).toHaveLength(2)
    expect(calls[1].args.slice(0, 3)).toEqual(['exec', '-i', 'supabase_db_e2e-ci'])
    expect(calls[1].input).toMatch(/set session_replication_role = replica;/)
    expect(calls[1].input).toMatch(new RegExp(`where id = '${CLIENT_ID}' and \\(uirs_required is distinct from true or uirs_required_since is not null\\)`))
    expect(calls[1].input).not.toMatch(/name\s*=/)
    expect(calls[1].input).not.toMatch(/alter table|disable trigger/i)
  })

  it('missing docker is logged and never fatal', () => {
    const spawn = () => ({ error: new Error('ENOENT'), status: null })
    expect(ensureMcdoUirsRequired('http://127.0.0.1:55321', CLIENT_ID, { log: () => {}, spawn: spawn as never })).toBe('skipped-no-docker')
  })

  it.each([null, undefined, '', "x' or true --", "e2e0c11e-0000-4000-8000-0000000000c1'; drop table clients; --"])('never reaches docker without a UUID client id (%s)', (id) => {
    const spawn = () => { throw new Error('docker must not be called') }
    expect(ensureMcdoUirsRequired('http://127.0.0.1:55321', id as never, { log: () => {}, spawn: spawn as never })).toBe('skipped-no-client')
    expect(() => switchOnSql(id as never)).toThrow(/not a UUID/)
  })
})
