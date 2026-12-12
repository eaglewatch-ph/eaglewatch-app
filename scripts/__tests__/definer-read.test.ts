// The weekly production reader used to report a clean production whenever the
// RPC came back empty — supabase-js sets `error` only when the REQUEST failed,
// so a call that succeeds and returns nothing looked exactly like a database
// with nothing to report. `failed` stayed false, the job exited 0, and the
// "Clear the drift issue" step closed any open finding on its way out.
//
// Both halves are pinned here: the classifier, and the audit script actually
// exiting non-zero on a blind read instead of printing "DRIFT: none".
import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { classifyDefinerRead, AUDIT_FUNCTION_NAME } from '../lib/definer-read.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** A row as the RPC returns it. `bare_name` is the field the floor keys on. */
const row = (bare_name: string, over: Record<string, unknown> = {}) => ({
  function_signature: `public.${bare_name}()`,
  bare_name,
  returns_trigger: false,
  anon_execute: false,
  authenticated_execute: false,
  service_role_execute: true,
  ...over,
})

/** A healthy read always contains the audit function itself. */
const healthy = [row(AUDIT_FUNCTION_NAME), row('some_other_definer_fn')]

describe('classifyDefinerRead', () => {
  it('reads a result that contains the audit function itself', () => {
    const read = classifyDefinerRead({ error: null, data: healthy })
    expect(read.verdict).toBe('read')
    expect(read.rows).toHaveLength(2)
  })

  it('reports a transport/RPC error as unreadable, carrying the message', () => {
    const read = classifyDefinerRead({ error: { message: 'FetchError: network' }, data: null })
    expect(read.verdict).toBe('unreadable')
    expect(read.detail).toContain('network')
  })

  // The bug, in one test: a successful call returning nothing is NOT a clean
  // production. The RPC selects every prosecdef function in public and is itself
  // one, so it can never legitimately omit itself.
  it('reports an EMPTY result as unreadable, not as a clean production', () => {
    const read = classifyDefinerRead({ error: null, data: [] })
    expect(read.verdict).toBe('unreadable')
    expect(read.rows).toEqual([])
  })

  it('reports a non-empty result that omits the audit function as unreadable', () => {
    const read = classifyDefinerRead({ error: null, data: [row('some_other_definer_fn')] })
    expect(read.verdict).toBe('unreadable')
    expect(read.detail).toContain(AUDIT_FUNCTION_NAME)
  })

  it.each([
    [null, 'null'],
    [undefined, 'undefined'],
    [{ message: 'Not Found' }, 'an object'],
    ['[]', 'a string'],
  ])('reports a non-list payload as unreadable (%s — %s)', (data, _label) => {
    expect(classifyDefinerRead({ error: null, data }).verdict).toBe('unreadable')
  })

  it('does not mistake a row whose bare_name is missing for the audit function', () => {
    // Guards the `row?.bare_name` read: a malformed row must not throw, and must
    // not satisfy the floor either.
    const read = classifyDefinerRead({ error: null, data: [{}, null] })
    expect(read.verdict).toBe('unreadable')
  })
})

/**
 * Run the real audit script with `@supabase/supabase-js` swapped for a stub.
 *
 * ⚠️ NOT via NODE_PATH. That was the first attempt and it silently did nothing:
 * NODE_PATH is a CommonJS mechanism, and the repo's own node_modules wins for a
 * bare ESM specifier regardless. The script loaded the REAL client, pointed it
 * at an unreachable host, and failed with a network error — which lands in the
 * same `unreadable` branch this test is about, so the empty-read case passed
 * while proving nothing. A module resolve hook is the thing that actually
 * intercepts, and the healthy-read case below is what exposed the difference.
 */
function runAudit(rpcResult: string) {
  const dir = mkdtempSync(join(tmpdir(), 'definer-'))
  const stub = join(dir, 'stub-client.mjs')
  const hooks = join(dir, 'hooks.mjs')
  const setup = join(dir, 'setup.mjs')

  writeFileSync(stub, `export const createClient = () => ({ rpc: async () => (${rpcResult}) })\n`)
  writeFileSync(
    hooks,
    `export async function resolve(specifier, context, next) {\n` +
      `  if (specifier === '@supabase/supabase-js') {\n` +
      `    return { url: ${JSON.stringify(pathToFileURL(stub).href)}, shortCircuit: true }\n` +
      `  }\n` +
      `  return next(specifier, context)\n` +
      `}\n`,
  )
  writeFileSync(
    setup,
    `import { register } from 'node:module'\n` +
      `register(${JSON.stringify(pathToFileURL(hooks).href)})\n`,
  )

  return spawnSync(process.execPath, ['--import', setup, 'scripts/audit-definer-drift.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      NEXT_PUBLIC_SUPABASE_URL: 'https://stub.invalid',
      SUPABASE_SERVICE_ROLE_KEY: 'stub-key',
    },
  })
}

describe('audit-definer-drift.mjs, end to end against a stub client', () => {
  it('FAILS on an empty read instead of reporting production clean', () => {
    const res = runAudit('{ data: [], error: null }')

    expect(res.status).toBe(1)
    expect(res.stderr).toContain('FAILED to read production')
    // The exact regression: it must not claim anything about drift.
    expect(res.stdout).not.toContain('DRIFT: none')
  })

  it('FAILS when the result omits the audit function itself', () => {
    const rows = JSON.stringify([
      {
        function_signature: 'public.other()',
        bare_name: 'other',
        returns_trigger: false,
        anon_execute: false,
        authenticated_execute: false,
        service_role_execute: true,
      },
    ])
    const res = runAudit(`{ data: ${rows}, error: null }`)

    expect(res.status).toBe(1)
    expect(res.stderr).toContain(AUDIT_FUNCTION_NAME)
    expect(res.stdout).not.toContain('DRIFT: none')
  })

  it('still completes the comparison on a healthy read', () => {
    // A read containing the audit function, with nothing exposed to anon or
    // authenticated — the shape of a genuinely clean production.
    const res = runAudit(`{ data: ${JSON.stringify(healthy)}, error: null }`)

    expect(res.status).toBe(0)
    expect(res.stdout).toContain('read 2 SECURITY DEFINER function(s) from production')
    expect(res.stdout).toContain('DRIFT: none')
  })
})
