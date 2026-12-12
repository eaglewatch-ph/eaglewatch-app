#!/usr/bin/env node
// npm run env:local — give a worktree a LOCAL-ONLY .env.local.
//
// Agents used to copy .worktrees/foundation/.env.local into every new worktree. That file holds the LIVE Supabase URL and
// service-role key, so the copy spread live keys into every agent worktree (agents never hold production keys) and made
// `node scripts/verify.mjs --quick` refuse to run (verify rejects a non-local database URL in any repo-root .env file).
//
//   npm run env:local              write <repo root>/.env.local from e2e/fixtures/test-env.sh (the public local demo keys of the
//                                  shared local stack on 127.0.0.1:55321). An existing .env.local is rewritten only when every
//                                  guarded database URL in it is local; otherwise it is refused (exit 1).
//   npm run env:local -- --replace overwrite a non-local .env.local with the local one. No backup is kept: a backup would leave a
//                                  copy of the live keys behind.
//   npm run env:local -- --check   exit 0 when .env.local exists and is local-only, 1 otherwise. Writes nothing.
//
// A hand-written .env.local (no marker first line) is still rewritten, with a notice naming the previous URL host:port
// and the variables it drops. A generated file someone appended to, or re-pointed at another host:port, gets the same notice; one holding only the five at the same host:port is quiet.
// The generated file is exactly the marker line plus the five variables below. Exit 0 ok, 1 refused / check failed, 2 usage
// error or an unusable test-env.sh. Messages name a variable and a host, never a value (a DATABASE_URL carries a password).
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DOTENV_LINE, nonLocalDb, readEnvFiles } from './verify.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const MARKER = '# Written by npm run env:local — LOCAL Supabase only (e2e/fixtures/test-env.sh). Never put live keys here.'
export const ENV_VARS = ['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_JWT_SECRET', 'CRON_SECRET']
const TEST_ENV_PATH = join('e2e', 'fixtures', 'test-env.sh')
const TARGET = '.env.local'

/** Thrown for a problem the caller can only fix by editing test-env.sh (exit 2). */
export class TestEnvError extends Error {}

/** The five variables out of test-env.sh text. Throws TestEnvError when one is missing/empty or the URL is not local. */
export function parseTestEnv(text) {
  const found = {}
  for (const m of text.matchAll(/^export\s+([A-Z][A-Z0-9_]*)="([^"]*)"/gm)) found[m[1]] = m[2]
  const missing = ENV_VARS.filter((n) => !found[n])
  if (missing.length > 0) throw new TestEnvError(`${TEST_ENV_PATH}: missing ${missing.join(', ')}`)
  const vars = Object.fromEntries(ENV_VARS.map((n) => [n, found[n]]))
  const bad = nonLocalDb({ NEXT_PUBLIC_SUPABASE_URL: vars.NEXT_PUBLIC_SUPABASE_URL })
  if (bad.length > 0) throw new TestEnvError(`${TEST_ENV_PATH}: NEXT_PUBLIC_SUPABASE_URL points at non-local host "${bad[0].host}"`)
  return vars
}

/** The whole .env.local: the marker, then the five variables, in a fixed order. */
export function buildContent(vars) {
  return [MARKER, ...ENV_VARS.map((n) => `${n}=${vars[n]}`)].join('\n') + '\n'
}

/**
 * Whether to write over what is on disk. `defs` is what readEnvFiles reads (the guarded variables of each .env file); only
 * .env.local entries count. Returns { action: 'write' | 'refuse', bad } where bad lists { name, host } of non-local variables.
 */
export function decide({ defs, replace = false }) {
  const bad = []
  for (const d of defs) {
    if (d.file !== TARGET) continue
    bad.push(...nonLocalDb({ [d.name]: d.value }))
  }
  if (bad.length > 0 && !replace) return { action: 'refuse', bad }
  return { action: 'write', bad }
}

const describeBad = (bad) => bad.map((b) => `${b.name} -> ${b.host}`).join('; ')

/** host:port of a URL value, or null when it is not a parseable URL. Never returns credentials or a path. */
function hostPort(value) {
  try { return new URL(value).host || null } catch { return null }
}

/**
 * Names (never values) of the variables in an env file that the generated file does not carry; de-duplicated, in file order.
 * Matched with dotenv's own LINE regex, which consumes a whole quoted value (possibly over several lines, e.g. a PEM key), so a
 * line inside it that looks like `NAME=` (base64 padding) is never read as a name. If a value opens a quote that never closes
 * (dotenv would then read the following lines as variables), the rest of the file is treated as that value and skipped.
 */
function extraVarNames(text) {
  const names = new Set()
  for (const m of text.replace(/\r\n?/g, '\n').matchAll(DOTENV_LINE)) {
    if (!ENV_VARS.includes(m[1])) names.add(m[1])
    const value = (m[2] ?? '').trim()
    // Unterminated only when the opening quote has no UNESCAPED partner in the captured value (a `\"` does not close it, as in
    // dotenv's own `\\"` alternative); `"abc" extra` closed on its own line. A value that ENDS in its quote is closed too: dotenv's
    // regex re-reads a trailing `\"` as a literal backslash plus the closer (`"C:\path\"`).
    const q = value[0] ?? 'x'
    if ('"\'`'.includes(q) && value.length > 1 && value.endsWith(q)) continue
    if ('"\'`'.includes(q) && !value.slice(1).replace(/\\./g, '').includes(q)) break
  }
  return [...names]
}

/**
 * A visible notice when the existing .env.local is about to be replaced and something in it is lost: it was not written by this
 * script (no MARKER first line), or it carries variables beyond the five (also under the marker: someone appended to the
 * generated file). Names the dropped variables and the previous URL host:port, never a value.
 * Also notices when the URL host:port changes (a generated file re-pointed at another local stack).
 * Returns '' for no file, or a MARKER file holding nothing but the five variables at the same host:port (rewritten quietly).
 */
function replacedNotice(target, defs, vars) {
  if (!existsSync(target)) return ''
  const text = readFileSync(target, 'utf8')
  const handWritten = !text.startsWith(MARKER)
  const extras = extraVarNames(text)
  const prev = defs.filter((d) => d.name === 'NEXT_PUBLIC_SUPABASE_URL').at(-1)
  const prevHost = prev ? hostPort(prev.value) : null
  const next = hostPort(vars.NEXT_PUBLIC_SUPABASE_URL)
  const hostMoved = Boolean(prevHost) && prevHost !== next
  if (!handWritten && extras.length === 0 && !hostMoved) return ''
  const moved = hostMoved ? ` (it pointed NEXT_PUBLIC_SUPABASE_URL at ${prevHost}; now ${next})` : ''
  const dropped = extras.length > 0 ? `; dropped variables: ${extras.join(', ')}` : ''
  return `env:local: replaced ${handWritten ? 'a hand-written' : 'the generated'} ${TARGET}${moved}${dropped}\n`
}

/** The program, with its I/O injected. Returns the exit code. */
export function runEnvLocal({ argv = [], root = ROOT, out = process.stdout, err = process.stderr } = {}) {
  const flags = new Set(argv)
  const unknown = argv.filter((a) => a !== '--replace' && a !== '--check')
  if (unknown.length > 0 || (flags.has('--replace') && flags.has('--check'))) {
    err.write('usage: npm run env:local [-- --replace | --check]\n')
    return 2
  }
  const target = join(root, TARGET)
  const defs = readEnvFiles(root).filter((d) => d.file === TARGET)
  const { action, bad } = decide({ defs, replace: flags.has('--replace') })

  if (flags.has('--check')) {
    if (!existsSync(target)) { err.write(`env:local: ${TARGET} does not exist; run npm run env:local\n`); return 1 }
    // The last definition wins (dotenv); an empty value (`=` or `=""`) is no URL at all and nonLocalDb skips it.
    const urlDef = defs.filter((d) => d.name === 'NEXT_PUBLIC_SUPABASE_URL').at(-1)
    if (!urlDef || urlDef.value.trim() === '') { err.write(`env:local: ${TARGET} does not set NEXT_PUBLIC_SUPABASE_URL to a value; run npm run env:local\n`); return 1 }
    if (action === 'refuse') { err.write(`env:local: ${TARGET} is not local-only (${describeBad(bad)}); run npm run env:local -- --replace\n`); return 1 }
    out.write(`env:local: ${TARGET} is local-only\n`)
    return 0
  }

  let vars
  try {
    vars = parseTestEnv(readFileSync(join(root, TEST_ENV_PATH), 'utf8'))
  } catch (e) {
    if (e instanceof TestEnvError) { err.write(`env:local: ${e.message}\n`); return 2 }
    if (e?.code === 'ENOENT') { err.write(`env:local: ${TEST_ENV_PATH} not found\n`); return 2 }
    throw e
  }
  if (action === 'refuse') {
    err.write(`env:local: refusing to overwrite ${TARGET}: ${describeBad(bad)} points at a non-local host. ` +
      `The generated file is local-only; --replace swaps this one for it (no backup is kept, so no live keys are left behind).\n`)
    return 1
  }
  const notice = replacedNotice(target, defs, vars)
  writeFileSync(target, buildContent(vars))
  if (notice) err.write(notice)
  out.write(`env:local: wrote ${TARGET} for ${vars.NEXT_PUBLIC_SUPABASE_URL}\n`)
  return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runEnvLocal({ argv: process.argv.slice(2) })
}
