// Pins the `.claude/pipeline.yml` CI-proof settings for the typecheck and unit steps to the real checks.yml.
//
// The merge gate accepts GitHub's run instead of the Mac's only when the named job exists at the run's CURRENT attempt, ran, and
// the named steps ran and succeeded exactly once. checks.yml is split into matrix legs (`Typecheck + lints`, Vitest shards) behind
// the `Typecheck + Vitest` aggregator, and after a partial "Re-run failed jobs" (#1621) a leg that was not re-run keeps its old
// attempt and can never carry a proof — so BOTH proofs name an anchor step of the aggregator (which always re-runs):
// `Typecheck ran tsc --noEmit` and `Every shard ran its unit tests`, each gated on the probe's output. A rename on either side
// (the job's name, a step's name, the probe's flags) would silently turn the proof into "no such job" — the Mac would run the
// step again and nobody would notice the saving was gone — or, worse, point the proof at a step that does not mean what it says.
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseYaml } from '../pipeline/lib/yaml.mjs'
import { TYPECHECK_JOB_NAME, TYPECHECK_STEP_NAME, UNIT_STEP_NAME } from '../lib/ci-unit-shards.mjs'

const ROOT = path.resolve(__dirname, '..', '..')
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

type Proof = { workflow: string; job: string; event: string; steps?: string[] }
const verify = (parseYaml(read('.claude/pipeline.yml')) as { verify: { ci_proof: Record<string, Proof> } }).verify
type Job = {
  name?: string
  strategy?: { matrix?: { shard?: number[]; include?: Array<Record<string, unknown>> } }
  steps?: Array<{ name?: string; if?: string }>
}

/** The job names a workflow reports for one job: a matrix job is rendered once per matrix `include` entry (or `shard` value). */
function reportedNames(key: string, job: Job): string[] {
  const name = job.name ?? key
  const include = job.strategy?.matrix?.include
  if (include) {
    return include.map((entry) => name.replace(/\$\{\{ matrix\.(\w+) \}\}/g, (_m, k: string) => String(entry[k])))
  }
  const shards = job.strategy?.matrix?.shard
  return shards ? shards.map((n) => name.split('${{ matrix.shard }}').join(String(n))) : [name]
}

describe('verify.ci_proof for typecheck and unit names things checks.yml really has', () => {
  for (const proofName of ['typecheck', 'unit']) {
    it(`${proofName}: the job exists in its workflow and each named step exists in THAT job`, () => {
      const proof = verify.ci_proof[proofName]
      expect(proof, proofName).toBeDefined()
      expect(proof.workflow).toBe('.github/workflows/checks.yml')
      expect(proof.event).toBe('pull_request')
      expect(proof.steps?.length ?? 0).toBeGreaterThan(0)
      const jobs = (parseYaml(read(proof.workflow)) as { jobs: Record<string, Job> }).jobs
      const owners = Object.entries(jobs).filter(([key, job]) => reportedNames(key, job).includes(proof.job))
      expect(owners.map(([key]) => key), `jobs reporting "${proof.job}"`).toHaveLength(1)
      const stepNames = (owners[0][1].steps ?? []).map((s) => s.name)
      for (const s of proof.steps ?? []) {
        // exactly once: the gate refuses a step name that appears twice in the job
        expect(stepNames.filter((n) => n === s), `step "${s}" in job "${proof.job}"`).toHaveLength(1)
      }
    })
  }

  it('both proofs read the aggregator (the required check, which re-runs on every attempt) through its anchor steps', () => {
    expect(verify.ci_proof.typecheck.job).toBe('Typecheck + Vitest')
    expect(verify.ci_proof.typecheck.steps).toEqual(['Typecheck ran tsc --noEmit'])
    expect(verify.ci_proof.unit.job).toBe('Typecheck + Vitest')
    expect(verify.ci_proof.unit.steps).toEqual(['Every shard ran its unit tests'])
  })

  it('the matrix legs report exactly the three names the probe and the registry know, none of them the proof job', () => {
    const jobs = (parseYaml(read('.github/workflows/checks.yml')) as { jobs: Record<string, Job> }).jobs
    expect(reportedNames('unit', jobs.unit)).toEqual(['Typecheck + lints', 'Vitest (shard 1/4)', 'Vitest (shard 2/4)', 'Vitest (shard 3/4)', 'Vitest (shard 4/4)'])
  })

  it('the probe reads every attempt of the run and is told the aggregator\'s own attempt (#1621)', () => {
    const wf = read('.github/workflows/checks.yml')
    // comment lines may mention the old filter; the command must not
    const code = wf.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')
    expect(code).toContain('actions/runs/$RUN_ID/jobs?filter=all')
    expect(code).not.toContain('filter=latest')
    expect(code).toContain('node scripts/ci-unit-shards-ran.mjs --shards 4 --attempt "$GITHUB_RUN_ATTEMPT"')
  })

  it('the shadow comparer expects as many shards as the matrix runs (else every shadow pair reads "shard N missing")', async () => {
    const { SHARDS } = await import('../lib/ci-unit-shadow.mjs')
    const wf = read('.github/workflows/checks.yml')
    expect([...wf.matchAll(/^\s+- check: Vitest \(shard \d+\/(\d+)\)$/gm)].map((m) => Number(m[1]))).toEqual(Array(SHARDS).fill(SHARDS))
  })

  it('each anchor step is gated on its own probe output, and the probe looks for the leg and steps the workflow really has', () => {
    const jobs = (parseYaml(read('.github/workflows/checks.yml')) as { jobs: Record<string, Job> }).jobs
    const ifOf = (n: string) => jobs.checks.steps?.find((s) => s.name === n)?.if
    expect(ifOf('Every shard ran its unit tests')).toBe("steps.proof.outputs.proven == 'true'")
    expect(ifOf('Typecheck ran tsc --noEmit')).toBe("steps.proof.outputs.typecheck_proven == 'true'")
    // the probe's constants name the leg and steps the unit job really has
    expect(reportedNames('unit', jobs.unit)).toContain(TYPECHECK_JOB_NAME)
    expect(jobs.unit.steps?.filter((s) => s.name === TYPECHECK_STEP_NAME)).toHaveLength(1)
    expect(jobs.unit.steps?.filter((s) => s.name === UNIT_STEP_NAME)).toHaveLength(1)
  })
})
