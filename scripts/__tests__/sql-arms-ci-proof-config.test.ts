// Pins the `.claude/pipeline.yml` CI-proof settings for the sql-arms step (plan 2026-10-20-sql-arms-ci-proof.md, T3).
//
// 1. The wiring: sql-arms is deferrable (and still skippable/expected), its ci_proof entry names a workflow file and an aggregator
//    job that really exist and really fail when a shard fails.
// 2. The inputs list: a PR that touches any runner-side module must lose the deferral, because then GitHub's run and the Mac's run
//    differ in code. The pipeline's fixed list (.github/**, .claude/pipeline.yml, scripts/verify*) covers part of the runner; every
//    other repo-local module the runner statically imports must be matched by `verify.ci_proof_inputs`. A new runner lib that nobody
//    adds there turns this test red. Specs (scripts/sql-arms/**) are deliberately NOT inputs: both sides run the PR's own copy
//    (host-parity is enforced separately by sql-arms-deps-completeness.test.ts, which must stay unconditional).
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { matchGlob } from '../pipeline/lib/glob.mjs'
import { parseYaml } from '../pipeline/lib/yaml.mjs'

const ROOT = path.resolve(__dirname, '..', '..')
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

type Verify = {
  deferrable_steps?: string[]
  skippable_steps?: string[]
  expected_steps?: string[]
  ci_proof?: Record<string, { workflow: string; job: string; event: string }>
  ci_proof_inputs?: string[]
  ci_proof_wait_minutes?: number
}
const verify = (parseYaml(read('.claude/pipeline.yml')) as { verify: Verify }).verify

// The pipeline's own fixed list (finalgate.mjs CI_PROOF_PROTECTED, read from the BASE branch's gate; this repo cannot change it).
const PIPELINE_FIXED = ['.github/**', '.claude/pipeline.yml', 'scripts/verify*', 'scripts/verify*/**']
// Same matcher and options the gate uses (`matchGlob(path, glob, { nocase: true })`); scripts/pipeline/lib/glob.mjs is the vendored
// copy of ~/.claude/pipeline/lib/glob.mjs: `*` and `?` never cross `/`, `**` matches whole segments.
const protectedBy = (rel: string, globs: string[]) => globs.find((g) => matchGlob(rel, g, { nocase: true }))

// Runner entry points whose static import closure the inputs list must cover (dynamic spec loading excluded on purpose).
const RUNNER_ROOTS = [
  'scripts/verify-sql-arms.mjs',
  'scripts/verify-sql-arms-cached.mjs',
  'scripts/sql-arms-ci-pass-key.mjs',
  'scripts/lib/sql-arms-shard.mjs',
  'scripts/lib/sql-arms-frozen.mjs',
  'scripts/lib/sql-arms-step.mjs',
]

/** Repo-relative paths statically imported (`import … from`, `import '…'`, `export … from`) by a source file; relative specifiers only. */
function staticImports(rel: string): string[] {
  const sf = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true)
  const out: string[] = []
  for (const st of sf.statements) {
    if ((ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
      const spec = st.moduleSpecifier.text
      if (!spec.startsWith('.')) continue // node builtins; npm imports are forbidden by the completeness checker
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
      if (!fs.existsSync(path.join(ROOT, resolved))) throw new Error(`${rel} imports ${spec}, which does not resolve to a file`)
      out.push(resolved)
    }
  }
  return out
}

function closure(roots: string[]): string[] {
  const seen = new Set<string>()
  const queue = [...roots]
  while (queue.length) {
    const f = queue.shift() as string
    if (seen.has(f)) continue
    seen.add(f)
    queue.push(...staticImports(f))
  }
  return [...seen].sort()
}

describe('sql-arms CI proof: pipeline.yml wiring', () => {
  it('sql-arms is deferrable, and still skippable and expected', () => {
    expect(verify.deferrable_steps).toContain('sql-arms')
    expect(verify.skippable_steps).toContain('sql-arms')
    expect(verify.expected_steps).toContain('sql-arms')
  })

  it('ci_proof names a pull_request run of the SQL arms aggregator job that fails when a shard fails', () => {
    const proof = verify.ci_proof?.['sql-arms']
    expect(proof).toBeDefined()
    expect(proof?.event).toBe('pull_request')
    const wf = proof?.workflow as string
    expect(fs.existsSync(path.join(ROOT, wf))).toBe(true)
    const jobs = (parseYaml(read(wf)) as { jobs: Record<string, { name?: string; needs?: string | string[]; steps?: { run?: string }[] }> }).jobs
    const job = jobs['sql-arms']
    expect(job).toBeDefined()
    expect(job.name).toBe(proof?.job)
    expect([job.needs].flat()).toEqual(['sql-arms-shard'])
    expect(job.steps?.some((s) => /test "\$SHARDS" = success/.test(s.run ?? ''))).toBe(true)
  })

  it('the gate wait is sensible (above 0, at most 30 minutes)', () => {
    const wait = verify.ci_proof_wait_minutes as number
    expect(wait).toBeGreaterThan(0)
    expect(wait).toBeLessThanOrEqual(30)
  })
})

describe('sql-arms CI proof: ci_proof_inputs covers the runner closure', () => {
  const files = closure(RUNNER_ROOTS)

  it('the closure is non-trivial (the check below is not vacuous)', () => {
    expect(files.length).toBeGreaterThan(10)
    expect(files).toContain('scripts/lib/sql-arms-slots.mjs')
    expect(files).toContain('scripts/pipeline/lib/locks.mjs')
  })

  it('every runner module is protected by the pipeline fixed list or a ci_proof_inputs glob', () => {
    const inputs = verify.ci_proof_inputs ?? []
    const unprotected = files.filter((f) => !protectedBy(f, [...PIPELINE_FIXED, ...inputs]))
    expect(unprotected, `add these to verify.ci_proof_inputs in .claude/pipeline.yml: ${unprotected.join(', ')}`).toEqual([])
  })
})
