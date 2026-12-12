import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { FROZEN_PROOFS, FROZEN_SHARED_INPUTS, registryProblems } from '../lib/sql-arms-frozen.mjs'

// Is each FROZEN_PROOFS entry's `inputs` list COMPLETE? A forgotten input is a wrong skip: the job goes green without
// re-proving a thing that moved. So, per entry, a FRESH child process imports ONLY that spec with the fs readers recorded
// (scripts/lib/sql-arms-completeness.mjs, the test infrastructure behind sql-arms-deps-completeness.test.ts) and walks its
// static import graph; everything it read or imported must be in `inputs` or FROZEN_SHARED_INPUTS.
//
// Why one process per spec: Node caches modules per process, so a helper imported by two specs reads its files at module
// init ONCE. In one shared process that read would be blamed on whichever spec imported the helper first, and the second
// spec would look clean while depending on it. A fresh process per spec attributes it to every importer.

type Proof = { spec: string; inputs: readonly string[]; frozen: string; pr: string }
type Result = { problems: string[]; observed: string[]; reads: { path: string; by: string; how: string }[] }
const PROOFS = FROZEN_PROOFS as readonly Proof[]
const SHARED = FROZEN_SHARED_INPUTS as readonly string[]
const problemsOf = registryProblems as (o: { frozen: unknown; shared: unknown; root?: string }) => string[]

const REPO_ROOT = resolve(__dirname, '..', '..')
const LIB_URL = pathToFileURL(join(REPO_ROOT, 'scripts/lib/sql-arms-completeness.mjs')).href
const run = promisify(execFile)

// The child: argv = [root, specFileName, allowedJson, libUrl]. Prints one JSON line. Any crash -> non-zero exit, which the
// parent turns into a failure (never a pass).
const CHILD = `
const [root, name, allowedJson, libUrl] = process.argv.slice(1)
const { checkSqlArmsDeps } = await import(libUrl)
const allowed = new Set(JSON.parse(allowedJson))
const r = await checkSqlArmsDeps({
  root, runnerEntry: null, only: [name], knownRunnerFs: [],
  isCovered: (p) => allowed.has(p),
  notCovered: (p, why) => p + ': ' + why + ' but is not in the entry inputs or FROZEN_SHARED_INPUTS, so a change to it would not re-run the frozen proof. Add it to inputs in scripts/lib/sql-arms-frozen.mjs',
})
process.stdout.write(JSON.stringify({ problems: r.problems, observed: r.observed, reads: r.reads }))
`

/** All problems with one registry entry: the registry's own rules (exists, no glob, ...) plus the fresh-process discovery. */
async function completenessOf(root: string, entry: Proof, shared: readonly string[] = SHARED): Promise<{ problems: string[]; result: Result | null }> {
  const problems = problemsOf({ frozen: [entry], shared, root })
  const specName = entry.spec.slice(entry.spec.lastIndexOf('/') + 1)
  const allowed = [...entry.inputs, ...shared]
  try {
    const { stdout } = await run(process.execPath, ['--input-type=module', '-e', CHILD, root, specName, JSON.stringify(allowed), LIB_URL], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 150_000 })
    const result = JSON.parse(stdout) as Result
    problems.push(...result.problems)
    return { problems, result }
  } catch (e) {
    // Fail closed: a crashed or unparsable discovery is a failure, not a pass.
    problems.push(`${entry.spec}: discovery process failed: ${(e as Error).message.split('\n')[0]}`)
    return { problems, result: null }
  }
}

describe('every FROZEN_PROOFS entry lists all of its inputs', () => {
  it('has at least one entry', () => {
    expect(PROOFS.length).toBeGreaterThan(0)
  })

  for (const entry of PROOFS) {
    it(`${entry.spec}: nothing it reads or imports is missing from inputs + FROZEN_SHARED_INPUTS`, async () => {
      const { problems, result } = await completenessOf(REPO_ROOT, entry)
      expect(problems).toEqual([])
      // Not blind: it saw the spec itself and at least one file read at import (a recorder that went quiet would pass vacuously).
      expect(result?.observed).toContain(entry.spec)
      expect(result?.reads.length ?? 0).toBeGreaterThan(0)
    }, 180_000)
  }
})

// ---------------------------------------------------------------------------------------------------------------------
// Negative controls on a throwaway fake repo root: each defect must come back as a failure naming the file.

describe('negative controls: the completeness check bites', () => {
  const roots: string[] = []
  afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }) })

  /** A fake repo root holding `files`; realpath'd so the module URLs Node resolves match the root. */
  function makeRoot(files: Record<string, string>): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sql-arms-frozen-completeness-')))
    roots.push(dir)
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, rel)), { recursive: true })
      writeFileSync(join(dir, rel), text)
    }
    return dir
  }
  const entry = (spec: string, inputs: string[]): Proof => ({ spec, inputs, frozen: '2026-10-14', pr: '#1' })
  // A fixture has no shared inputs unless a case names some (the real ones do not exist in a fake root).
  const fixtureCheck = (root: string, e: Proof, shared: readonly string[] = []) => completenessOf(root, e, shared)
  const S = (name: string) => `scripts/sql-arms/${name}`
  const SPEC = 'export default { name: "x", arms: [] }\n'

  const readsAtImport = (rel: string) =>
    `import { readFileSync } from 'node:fs'\nreadFileSync(${JSON.stringify(rel)}, 'utf8')\nexport default { name: 'x', arms: [] }\n`

  it('is GREEN when every read and import is declared (so red below is the defect, not the fixture)', async () => {
    const root = makeRoot({
      [S('a.mjs')]: `import { h } from '../lib/h.mjs'\nimport { readFileSync } from 'node:fs'\nreadFileSync('data/a.json', 'utf8')\nexport default { name: h, arms: [], payloadFrom: { file: 'data/p.sql' } }\n`,
      'scripts/lib/h.mjs': `export const h = 'h'\n`,
      'data/a.json': '{}', 'data/p.sql': 'select 1',
    })
    const { problems, result } = await fixtureCheck(root, entry(S('a.mjs'), [S('a.mjs'), 'scripts/lib/h.mjs', 'data/a.json', 'data/p.sql']))
    expect(problems).toEqual([])
    expect(result?.observed).toEqual(expect.arrayContaining(['data/a.json', 'data/p.sql', 'scripts/lib/h.mjs']))
  })

  it('RED: a file the spec reads at import that inputs does not list, named in the failure', async () => {
    const root = makeRoot({ [S('a.mjs')]: readsAtImport('data/secret.json'), 'data/secret.json': '{}' })
    const { problems } = await fixtureCheck(root, entry(S('a.mjs'), [S('a.mjs')]))
    expect(problems.join('\n')).toMatch(/data\/secret\.json: read by scripts\/sql-arms\/a\.mjs .* not in the entry inputs/)
  })

  it('RED: a read of a COMPUTED path is still discovered (fs reads are recorded, not grepped)', async () => {
    const root = makeRoot({
      [S('a.mjs')]: `import { readFileSync } from 'node:fs'\nimport path from 'node:path'\nimport { fileURLToPath } from 'node:url'\n` +
        `const here = path.dirname(fileURLToPath(import.meta.url))\nreadFileSync(path.join(here, '..', '..', 'data', ['sec', 'ret.json'].join('')), 'utf8')\n` +
        `export default { name: 'x', arms: [] }\n`,
      'data/secret.json': '{}',
    })
    const { problems } = await fixtureCheck(root, entry(S('a.mjs'), [S('a.mjs')]))
    expect(problems.join('\n')).toMatch(/data\/secret\.json: read by/)
  })

  it('RED: an undeclared payloadFrom.file (the runner reads it, not the spec)', async () => {
    const root = makeRoot({ [S('a.mjs')]: `export default { name: 'x', arms: [], payloadFrom: { file: 'data/payload.sql' } }\n`, 'data/payload.sql': 'select 1' })
    const { problems } = await fixtureCheck(root, entry(S('a.mjs'), [S('a.mjs')]))
    expect(problems.join('\n')).toMatch(/data\/payload\.sql: payloadFrom of scripts\/sql-arms\/a\.mjs/)
  })

  it('RED: an undeclared transitive static import, named', async () => {
    const root = makeRoot({
      [S('a.mjs')]: `import { a } from '../lib/one.mjs'\nexport default { name: a, arms: [] }\n`,
      'scripts/lib/one.mjs': `export { b as a } from './two.mjs'\n`,
      'scripts/lib/two.mjs': `export const b = 'b'\n`,
    })
    const { problems } = await fixtureCheck(root, entry(S('a.mjs'), [S('a.mjs'), 'scripts/lib/one.mjs']))
    expect(problems.join('\n')).toMatch(/scripts\/lib\/two\.mjs: imported by scripts\/lib\/one\.mjs .* not in the entry inputs/)
  })

  describe('a shared helper that reads a fixture at module init is attributed to EVERY importing spec', () => {
    const files = {
      [S('a.mjs')]: `import '../lib/h.mjs'\nexport default { name: 'a', arms: [] }\n`,
      [S('b.mjs')]: `import '../lib/h.mjs'\nexport default { name: 'b', arms: [] }\n`,
      'scripts/lib/h.mjs': `import { readFileSync } from 'node:fs'\nexport const text = readFileSync('data/shared.json', 'utf8')\n`,
      'data/shared.json': '{}',
    }
    const bare = (spec: string) => entry(spec, [spec, 'scripts/lib/h.mjs'])

    it('RED for both specs when neither declares the helper\'s read', async () => {
      const root = makeRoot(files)
      const [a, b] = await Promise.all([fixtureCheck(root, bare(S('a.mjs'))), fixtureCheck(root, bare(S('b.mjs')))])
      expect(a.problems.join('\n')).toMatch(/data\/shared\.json: read by scripts\/lib\/h\.mjs/)
      expect(b.problems.join('\n')).toMatch(/data\/shared\.json: read by scripts\/lib\/h\.mjs/)
    })

    it('RED for the spec that forgot it even though the OTHER (first-importing) spec declared it', async () => {
      const root = makeRoot(files)
      const a = await fixtureCheck(root, entry(S('a.mjs'), [S('a.mjs'), 'scripts/lib/h.mjs', 'data/shared.json']))
      const b = await fixtureCheck(root, bare(S('b.mjs')))
      expect(a.problems).toEqual([])
      expect(b.problems.join('\n')).toMatch(/data\/shared\.json: read by scripts\/lib\/h\.mjs/)
    })
  })

  it('RED: a declared input that does not exist, named', async () => {
    const root = makeRoot({ [S('a.mjs')]: SPEC })
    const { problems } = await fixtureCheck(root, entry(S('a.mjs'), [S('a.mjs'), 'data/renamed-away.sql']))
    expect(problems.join('\n')).toMatch(/input does not exist: data\/renamed-away\.sql/)
  })

  it('RED: a shared input that does not exist, named', async () => {
    const root = makeRoot({ [S('a.mjs')]: SPEC })
    const { problems } = await fixtureCheck(root, entry(S('a.mjs'), [S('a.mjs')]), ['scripts/verify-sql-arms.mjs'])
    expect(problems.join('\n')).toMatch(/shared input does not exist: scripts\/verify-sql-arms\.mjs/)
  })

  it('RED: a glob or a directory in inputs', async () => {
    const root = makeRoot({ [S('a.mjs')]: SPEC, 'data/x.sql': '' })
    const glob = await fixtureCheck(root, entry(S('a.mjs'), [S('a.mjs'), 'data/**']))
    expect(glob.problems.join('\n')).toMatch(/glob or a directory/)
    const dir = await fixtureCheck(root, entry(S('a.mjs'), [S('a.mjs'), 'data/']))
    expect(dir.problems.join('\n')).toMatch(/glob or a directory/)
  })

  it('RED: a spec whose export is not plain data (a getter could read a file after the recorder is gone)', async () => {
    const root = makeRoot({ [S('a.mjs')]: `export default { name: 'x', arms: [], get fixture() { return 'x' } }\n` })
    const { problems } = await fixtureCheck(root, entry(S('a.mjs'), [S('a.mjs')]))
    expect(problems.join('\n')).toMatch(/accessor/)
  })

  it('RED: a spec that reads something this check cannot account for (readdirSync, an npm import)', async () => {
    const dirRead = makeRoot({ [S('a.mjs')]: `import { readdirSync } from 'node:fs'\nreaddirSync('data')\nexport default { name: 'x', arms: [] }\n`, 'data/x.sql': '' })
    expect((await fixtureCheck(dirRead, entry(S('a.mjs'), [S('a.mjs')]))).problems.join('\n')).toMatch(/unsupported fs use `readdirSync/)
    const npm = makeRoot({ [S('a.mjs')]: `import x from 'left-pad'\nexport default { name: x, arms: [] }\n` })
    expect((await fixtureCheck(npm, entry(S('a.mjs'), [S('a.mjs')]))).problems.join('\n')).toMatch(/external import 'left-pad'/)
  })

  it('RED, fail closed: a spec that throws on import, and a spec file that is not there', async () => {
    const boom = makeRoot({ [S('a.mjs')]: `throw new Error('boom')\n` })
    expect((await fixtureCheck(boom, entry(S('a.mjs'), [S('a.mjs')]))).problems.join('\n')).toMatch(/failed to import: boom/)
    const none = makeRoot({ [S('other.mjs')]: SPEC })
    const missing = await fixtureCheck(none, entry(S('a.mjs'), [S('a.mjs')]))
    expect(missing.problems.join('\n')).toMatch(/does not exist|no such spec/)
  })
})
