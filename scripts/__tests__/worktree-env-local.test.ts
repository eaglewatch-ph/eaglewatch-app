// Unit tests for scripts/worktree-env-local.mjs — `npm run env:local`, which gives a worktree a LOCAL-ONLY .env.local so
// agents never copy foundation's live-key file (and `verify --quick` is not refused for a non-local database URL).

import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MARKER,
  ENV_VARS,
  parseTestEnv,
  buildContent,
  decide,
  runEnvLocal,
  TestEnvError,
} from '../worktree-env-local.mjs'

const TEST_ENV = `# comment
export NEXT_PUBLIC_SUPABASE_URL="http://127.0.0.1:55321"
export NEXT_PUBLIC_SUPABASE_ANON_KEY="anon-demo"
export SUPABASE_SERVICE_ROLE_KEY="service-demo"
export SUPABASE_JWT_SECRET="jwt-demo-secret"
export CRON_SECRET="cron-demo"
export E2E_TEST_PASSWORD="not-copied"
`
const LIVE_SECRET = 'live-service-role-key-DO-NOT-ECHO'
const LIVE_URL = `https://postgres:live-db-password@db.example-live.supabase.co:5432/postgres`

const dirs: string[] = []
function makeRoot(testEnv: string | null = TEST_ENV, envLocal: string | null = null) {
  const root = mkdtempSync(join(tmpdir(), 'env-local-'))
  dirs.push(root)
  if (testEnv !== null) {
    mkdirSync(join(root, 'e2e', 'fixtures'), { recursive: true })
    writeFileSync(join(root, 'e2e', 'fixtures', 'test-env.sh'), testEnv)
  }
  if (envLocal !== null) writeFileSync(join(root, '.env.local'), envLocal)
  return root
}
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

function run(root: string, argv: string[] = []) {
  let out = ''
  let err = ''
  const code = runEnvLocal({ argv, root, out: { write: (s: string) => (out += s) }, err: { write: (s: string) => (err += s) } } as never)
  return { code, out, err, text: out + err }
}
const envLocal = (root: string) => readFileSync(join(root, '.env.local'), 'utf8')

describe('parseTestEnv', () => {
  it('takes exactly the five variables and ignores the rest', () => {
    expect(parseTestEnv(TEST_ENV)).toEqual({
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:55321',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-demo',
      SUPABASE_SERVICE_ROLE_KEY: 'service-demo',
      SUPABASE_JWT_SECRET: 'jwt-demo-secret',
      CRON_SECRET: 'cron-demo',
    })
  })
  it('fails naming the missing variable', () => {
    expect(() => parseTestEnv(TEST_ENV.replace(/^export CRON_SECRET.*$/m, ''))).toThrow(/missing CRON_SECRET/)
  })
  it('fails when the URL is not local', () => {
    const remote = TEST_ENV.replace('http://127.0.0.1:55321', 'https://abc.supabase.co')
    expect(() => parseTestEnv(remote)).toThrow(TestEnvError)
    expect(() => parseTestEnv(remote)).toThrow(/abc\.supabase\.co/)
  })
})

describe('buildContent', () => {
  const content = buildContent(parseTestEnv(TEST_ENV))
  const lines = content.trimEnd().split('\n')
  it('starts with the fixed marker', () => {
    expect(lines[0]).toBe(MARKER)
    expect(MARKER).toBe('# Written by npm run env:local — LOCAL Supabase only (e2e/fixtures/test-env.sh). Never put live keys here.')
  })
  it('holds exactly the five variables, with a local URL', () => {
    expect(lines.slice(1).map((l) => l.split('=')[0])).toEqual(ENV_VARS)
    expect(lines).toContain('NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:55321')
    expect(content.endsWith('\n')).toBe(true)
  })
})

describe('decide', () => {
  it('writes when there is no file or only local values', () => {
    expect(decide({ defs: [] }).action).toBe('write')
    expect(decide({ defs: [{ file: '.env.local', name: 'NEXT_PUBLIC_SUPABASE_URL', value: 'http://localhost:55321' }] }).action).toBe('write')
  })
  it('refuses a non-local .env.local, but --replace writes', () => {
    const defs = [{ file: '.env.local', name: 'NEXT_PUBLIC_SUPABASE_URL', value: 'https://abc.supabase.co' }]
    expect(decide({ defs })).toEqual({ action: 'refuse', bad: [{ name: 'NEXT_PUBLIC_SUPABASE_URL', host: 'abc.supabase.co' }] })
    expect(decide({ defs, replace: true }).action).toBe('write')
  })
  it('ignores other env files', () => {
    expect(decide({ defs: [{ file: '.env', name: 'DATABASE_URL', value: LIVE_URL }] }).action).toBe('write')
  })
})

describe('runEnvLocal', () => {
  it('creates .env.local and says which URL it wrote', () => {
    const root = makeRoot()
    const r = run(root)
    expect(r.code).toBe(0)
    expect(r.out).toContain('http://127.0.0.1:55321')
    expect(envLocal(root)).toBe(buildContent(parseTestEnv(TEST_ENV)))
  })
  it('rewrites a local .env.local idempotently, dropping everything else in it (and says so)', () => {
    const root = makeRoot(TEST_ENV, 'NEXT_PUBLIC_SUPABASE_URL=http://localhost:55321\nSOME_OTHER=1\n')
    const r1 = run(root)
    expect(r1.code).toBe(0)
    expect(r1.err).toContain('replaced a hand-written .env.local')
    const first = envLocal(root)
    expect(first).not.toContain('SOME_OTHER')
    const r2 = run(root)
    expect(r2.code).toBe(0)
    expect(r2.err).toBe('')
    expect(envLocal(root)).toBe(first)
  })
  it('notices a hand-written local file: names the previous host:port and the dropped variables, never a value', () => {
    const root = makeRoot(TEST_ENV, `NEXT_PUBLIC_SUPABASE_URL=http://user:url-password@127.0.0.1:54321/rest\nSUPABASE_SERVICE_ROLE_KEY=${LIVE_SECRET}\nSOME_OTHER=secret-other-value\nexport  EXTRA_TWO = secret-two\nSOME_OTHER=again\n`)
    const r = run(root)
    expect(r.code).toBe(0)
    expect(r.err).toContain('127.0.0.1:54321')
    expect(r.err).toContain('127.0.0.1:55321')
    expect(r.err).toContain('dropped variables: SOME_OTHER, EXTRA_TWO')
    expect(r.text).not.toContain('secret-other-value')
    expect(r.text).not.toContain('secret-two')
    expect(r.text).not.toContain(LIVE_SECRET)
    expect(r.text).not.toContain('url-password')
    expect(envLocal(root)).toBe(buildContent(parseTestEnv(TEST_ENV)))
  })
  it('omits the previous host when it is the same as the new one', () => {
    const r = run(makeRoot(TEST_ENV, 'NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:55321\nSOME_OTHER=1\n'))
    expect(r.err).toContain('replaced a hand-written .env.local')
    expect(r.err).not.toContain('pointed')
  })
  it('names variables appended under the generated header before dropping them, never a value', () => {
    const root = makeRoot(TEST_ENV, buildContent(parseTestEnv(TEST_ENV)) + 'SENTRY_DSN=https://key-secret@o1.ingest.example/1\n')
    const r = run(root)
    expect(r.code).toBe(0)
    expect(r.err).toContain('dropped variables: SENTRY_DSN')
    expect(r.text).not.toContain('key-secret')
    expect(envLocal(root)).toBe(buildContent(parseTestEnv(TEST_ENV)))
    expect(run(root).err).toBe('')
  })
  it('does not mistake a line inside a quoted multiline value for a variable name (double quotes)', () => {
    const pem = 'PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC=\nPADFRAGMENT_xyz=\nabc==\n-----END PRIVATE KEY-----"\nAFTER_KEY=1\n'
    const root = makeRoot(TEST_ENV, buildContent(parseTestEnv(TEST_ENV)) + pem)
    const r = run(root)
    expect(r.code).toBe(0)
    expect(r.err).toContain('dropped variables: PRIVATE_KEY, AFTER_KEY\n')
    for (const frag of ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC', 'PADFRAGMENT_xyz', 'abc']) expect(r.text).not.toContain(frag)
  })
  it('does not mistake a line inside a single-quoted or backtick multiline value for a variable name', () => {
    for (const q of ["'", '`']) {
      const root = makeRoot(TEST_ENV, `export SECRET_BLOB = ${q}line one\nINNER_FRAGMENT=\nline three${q} # trailing\nAFTER_KEY=1\n`)
      const r = run(root)
      expect(r.err, q).toContain('dropped variables: SECRET_BLOB, AFTER_KEY\n')
      expect(r.text, q).not.toContain('INNER_FRAGMENT')
    }
  })
  it('skips an escaped quote inside a quoted value', () => {
    const r = run(makeRoot(TEST_ENV, 'A_KEY="say \\"hi\\"\nINNER_FRAGMENT=\nend"\nB_KEY=2\n'))
    expect(r.err).toContain('dropped variables: A_KEY, B_KEY\n')
    expect(r.text).not.toContain('INNER_FRAGMENT')
  })
  it('follows dotenv names: hyphens and dots in a name, and the "KEY: value" form, with multiline quoted values hidden', () => {
    const body = 'PRIVATE-KEY="-----BEGIN-----\nabc123=\n-----END-----"\nKEY: "line one\nfrag=\nline three"\nmy.key=\'x\nfrag2=\ny\'\nplain-name=1\n'
    const root = makeRoot(TEST_ENV, buildContent(parseTestEnv(TEST_ENV)) + body)
    const r = run(root)
    expect(r.code).toBe(0)
    expect(r.err).toContain('dropped variables: PRIVATE-KEY, KEY, my.key, plain-name\n')
    for (const frag of ['abc123', 'frag=', 'frag2', 'frag']) expect(r.text).not.toContain(frag)
    expect(envLocal(root)).toBe(buildContent(parseTestEnv(TEST_ENV)))
  })
  it('does not end a double-quoted multiline value at an escaped quote', () => {
    const r = run(makeRoot(TEST_ENV, 'KEY: "he said \\"\nfrag=\n\\" and left"\nNEXT_KEY=1\n'))
    expect(r.err).toContain('dropped variables: KEY, NEXT_KEY\n')
    expect(r.text).not.toContain('frag')
  })
  it('reads CRLF files the way dotenv does', () => {
    const r = run(makeRoot(TEST_ENV, 'A-KEY="one\r\nfrag=\r\ntwo"\r\nB.KEY=2\r\n'))
    expect(r.err).toContain('dropped variables: A-KEY, B.KEY\n')
    expect(r.text).not.toContain('frag')
  })
  it('treats the rest of the file as the value of an unterminated quote, without crashing', () => {
    const root = makeRoot(TEST_ENV, 'BROKEN_KEY="never closed\nINNER_FRAGMENT=1\nMORE_FRAGMENT=2\\')
    const r = run(root)
    expect(r.code).toBe(0)
    expect(r.err).toContain('dropped variables: BROKEN_KEY\n')
    expect(r.text).not.toContain('FRAGMENT')
    expect(envLocal(root)).toBe(buildContent(parseTestEnv(TEST_ENV)))
  })
  it('does not count an escaped quote as the closing partner of an unterminated quote', () => {
    const cases: [string, string][] = [
      ['KEY="escaped \\" but never closed\nSECRET_FRAGMENT=\n', 'SECRET_FRAGMENT'],
      ["KEY='it\\'s open\nFRAG2=\n", 'FRAG2'],
    ]
    for (const [body, frag] of cases) {
      const root = makeRoot(TEST_ENV, body)
      const r = run(root)
      expect(r.code, body).toBe(0)
      expect(r.err, body).toContain('dropped variables: KEY\n')
      expect(r.text, body).not.toContain(frag)
    }
  })
  it('keeps reading after a value that ends in a backslash right before its closing quote, as dotenv does', () => {
    const r = run(makeRoot(TEST_ENV, 'KEY="C:\\path\\"\nOTHER=1\n'))
    expect(r.code).toBe(0)
    expect(r.err).toContain('dropped variables: KEY, OTHER\n')
  })
  it('keeps reading after a value whose quote closes on the same line but is followed by text', () => {
    const r = run(makeRoot(TEST_ENV, 'KEY="abc" extra\nNEXT_KEY=1\n'))
    expect(r.code).toBe(0)
    expect(r.err).toContain('dropped variables: KEY, NEXT_KEY\n')
  })
  it('notices a generated file re-pointed at another local stack, naming the old host:port', () => {
    const repointed = buildContent(parseTestEnv(TEST_ENV)).replace('127.0.0.1:55321', '127.0.0.1:64321')
    const root = makeRoot(TEST_ENV, repointed)
    const r = run(root)
    expect(r.code).toBe(0)
    expect(r.err).toContain('replaced the generated .env.local')
    expect(r.err).toContain('127.0.0.1:64321')
    expect(r.err).toContain('now 127.0.0.1:55321')
    expect(r.err).not.toContain('dropped variables')
    expect(envLocal(root)).toBe(buildContent(parseTestEnv(TEST_ENV)))
  })
  it('--replace over a marker file with extra variables also names them', () => {
    const root = makeRoot(TEST_ENV, buildContent(parseTestEnv(TEST_ENV)) + 'SENTRY_DSN=key-secret\n')
    const r = run(root, ['--replace'])
    expect(r.err).toContain('dropped variables: SENTRY_DSN')
    expect(r.text).not.toContain('key-secret')
  })
  it('rewrites a file that starts with the marker quietly', () => {
    const root = makeRoot(TEST_ENV, buildContent(parseTestEnv(TEST_ENV)))
    const r = run(root)
    expect(r.code).toBe(0)
    expect(r.err).toBe('')
    expect(r.out).toContain('wrote .env.local')
    expect(run(makeRoot()).err).toBe('')
  })
  it('--replace over a live file also notices, naming the host only', () => {
    const root = makeRoot(TEST_ENV, `NEXT_PUBLIC_SUPABASE_URL=${LIVE_URL}\nSUPABASE_SERVICE_ROLE_KEY=${LIVE_SECRET}\n`)
    const r = run(root, ['--replace'])
    expect(r.err).toContain('db.example-live.supabase.co:5432')
    expect(r.text).not.toContain(LIVE_SECRET)
    expect(r.text).not.toContain('live-db-password')
  })
  it('refuses a non-local .env.local, leaves it untouched, and never echoes a secret value', () => {
    const original = `NEXT_PUBLIC_SUPABASE_URL=${LIVE_URL}\nSUPABASE_SERVICE_ROLE_KEY=${LIVE_SECRET}\nDATABASE_URL=${LIVE_URL}\n`
    const root = makeRoot(TEST_ENV, original)
    const r = run(root)
    expect(r.code).toBe(1)
    expect(r.text).toContain('NEXT_PUBLIC_SUPABASE_URL')
    expect(r.text).toContain('db.example-live.supabase.co')
    expect(r.text).toContain('--replace')
    expect(r.text).not.toContain(LIVE_SECRET)
    expect(r.text).not.toContain('live-db-password')
    expect(envLocal(root)).toBe(original)
  })
  it('--replace swaps a non-local file for the local one and leaves no backup', () => {
    const root = makeRoot(TEST_ENV, `NEXT_PUBLIC_SUPABASE_URL=${LIVE_URL}\nSUPABASE_SERVICE_ROLE_KEY=${LIVE_SECRET}\n`)
    const r = run(root, ['--replace'])
    expect(r.code).toBe(0)
    expect(envLocal(root)).not.toContain(LIVE_SECRET)
    expect(envLocal(root)).toBe(buildContent(parseTestEnv(TEST_ENV)))
    expect(existsSync(join(root, '.env.local.bak'))).toBe(false)
  })
  it('exits 2 and writes nothing when test-env.sh is unusable', () => {
    const missing = makeRoot(TEST_ENV.replace(/^export SUPABASE_JWT_SECRET.*$/m, ''))
    expect(run(missing).code).toBe(2)
    expect(existsSync(join(missing, '.env.local'))).toBe(false)
    const remote = makeRoot(TEST_ENV.replace('http://127.0.0.1:55321', 'https://abc.supabase.co'))
    expect(run(remote).code).toBe(2)
    expect(run(makeRoot(null)).code).toBe(2)
  })
  it('exits 2 on unknown or conflicting flags', () => {
    const root = makeRoot()
    expect(run(root, ['--nope']).code).toBe(2)
    expect(run(root, ['--check', '--replace']).code).toBe(2)
  })
})

describe('NAME: value form', () => {
  it('the default run refuses a non-local URL written as `NAME: value`, without echoing a secret, and leaves the file alone', () => {
    const body = `NEXT_PUBLIC_SUPABASE_URL: ${LIVE_URL}\nSUPABASE_SERVICE_ROLE_KEY: ${LIVE_SECRET}\n`
    const root = makeRoot(TEST_ENV, body)
    const r = run(root)
    expect(r.code).toBe(1)
    expect(r.text).not.toContain(LIVE_SECRET)
    expect(r.text).not.toContain('live-db-password')
    expect(envLocal(root)).toBe(body)
  })
  it('the default run rewrites a local `NAME: value` file', () => {
    const root = makeRoot(TEST_ENV, 'NEXT_PUBLIC_SUPABASE_URL: http://127.0.0.1:55321\n')
    expect(run(root).code).toBe(0)
  })
})
describe('--check', () => {
  it('is 1 when .env.local is missing, and writes nothing', () => {
    const root = makeRoot()
    expect(run(root, ['--check']).code).toBe(1)
    expect(existsSync(join(root, '.env.local'))).toBe(false)
  })
  it('is 0 for a generated file and for a hand-written local one', () => {
    const root = makeRoot()
    run(root)
    expect(run(root, ['--check']).code).toBe(0)
    const other = makeRoot(TEST_ENV, 'NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:55321\n')
    expect(run(other, ['--check']).code).toBe(0)
  })
  it('is 1 for a non-local file (no secrets in the message) and for one without a URL', () => {
    const live = makeRoot(TEST_ENV, `NEXT_PUBLIC_SUPABASE_URL=${LIVE_URL}\nSUPABASE_SERVICE_ROLE_KEY=${LIVE_SECRET}\n`)
    const r = run(live, ['--check'])
    expect(r.code).toBe(1)
    expect(r.text).not.toContain(LIVE_SECRET)
    expect(r.text).not.toContain('live-db-password')
    expect(run(makeRoot(TEST_ENV, 'FOO=1\n'), ['--check']).code).toBe(1)
  })
  it('is 1 when NEXT_PUBLIC_SUPABASE_URL is empty, bare or quoted', () => {
    for (const line of ['NEXT_PUBLIC_SUPABASE_URL=', 'NEXT_PUBLIC_SUPABASE_URL=""', "NEXT_PUBLIC_SUPABASE_URL='  '"]) {
      const r = run(makeRoot(TEST_ENV, line + '\n'), ['--check'])
      expect(r.code, line).toBe(1)
      expect(r.err).toContain('NEXT_PUBLIC_SUPABASE_URL')
    }
  })
  it('uses the last definition when the URL is set twice', () => {
    expect(run(makeRoot(TEST_ENV, 'NEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:55321\nNEXT_PUBLIC_SUPABASE_URL=\n'), ['--check']).code).toBe(1)
    expect(run(makeRoot(TEST_ENV, 'NEXT_PUBLIC_SUPABASE_URL=\nNEXT_PUBLIC_SUPABASE_URL=http://127.0.0.1:55321\n'), ['--check']).code).toBe(0)
  })
  // Next.js (dotenv 16.x) also loads `NAME: value`; the guard has to see what Next loads.
  it('is 1 for a non-local URL written as `NAME: value` (no secrets in the message), 0 for a local one', () => {
    const live = makeRoot(TEST_ENV, `NEXT_PUBLIC_SUPABASE_URL: ${LIVE_URL}\nSUPABASE_SERVICE_ROLE_KEY: ${LIVE_SECRET}\n`)
    const r = run(live, ['--check'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('not local-only')
    expect(r.text).not.toContain(LIVE_SECRET)
    expect(r.text).not.toContain('live-db-password')
    expect(run(makeRoot(TEST_ENV, 'NEXT_PUBLIC_SUPABASE_URL: http://127.0.0.1:55321\n'), ['--check']).code).toBe(0)
  })
})
