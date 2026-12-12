// Structural guard for the ops-only scheduled workflows (definer-drift.yml, ci-allowance.yml) and their two switches,
// the repository variables OPS_HOST and APP_REPO (.github/workflows/README.md, "Repository variables").
//
// WHY: EagleWatch is also published as a public copy. These two workflows hold production credentials and act on the
// private repo's own issues and billing, so on a copy that never sets OPS_HOST they must not even queue a runner, and the
// drift audit may only ever fetch another repository ANONYMOUSLY (a token or PAT in a public repo's workflow is the leak).
import { describe, it, expect } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseYaml } from '../pipeline/lib/yaml.mjs'

const read = (name: string) => readFileSync(join(process.cwd(), '.github', 'workflows', name), 'utf8')
const drift = { text: read('definer-drift.yml'), doc: parseYaml(read('definer-drift.yml')) as any }
const allowance = { text: read('ci-allowance.yml'), doc: parseYaml(read('ci-allowance.yml')) as any }
const norm = (s: string) => String(s).replace(/\s+/g, ' ').trim()

describe('OPS_HOST gate', () => {
  it('definer-drift and ci-allowance jobs are gated on OPS_HOST', () => {
    // A job without the gate would run (and, in definer-drift, read production secrets and open issues) on any copy of the repo.
    for (const [file, { doc }] of [['definer-drift.yml', drift], ['ci-allowance.yml', allowance]] as const) {
      const entries = Object.entries(doc.jobs) as [string, any][]
      expect(entries.length, file).toBeGreaterThanOrEqual(3)
      for (const [id, job] of entries) {
        // the bare gate, or the gate AND-ed in front of the job's own condition in parentheses (never OR-ed, never behind it)
        expect(norm(job.if ?? ''), `${file} ${id}`).toMatch(/^vars\.OPS_HOST == 'true'( && \(.+\))?$/)
      }
    }
  })

  it('the gate wraps, and does not replace, the existing conditions (tripwires keep their status check)', () => {
    for (const id of ['tripwire', 'relation-tripwire', 'rls-tripwire', 'placeholder-history-tripwire', 'orphan-photo-refs-tripwire']) {
      expect(norm(drift.doc.jobs[id].if), id).toMatch(/^vars\.OPS_HOST == 'true' && \(always\(\) && needs\.[\w-]+\.result == 'failure'\)$/)
    }
    expect(norm(allowance.doc.jobs.check.if)).toBe("vars.OPS_HOST == 'true' && (github.ref == 'refs/heads/main')")
  })
})

describe('definer-drift APP_REPO', () => {
  const checkoutJobs = Object.entries(drift.doc.jobs as Record<string, any>).filter(([, j]) =>
    (j.steps ?? []).some((s: any) => /^actions\/checkout@/.test(s.uses ?? '')))

  it('definer-drift checks out APP_REPO when set and its own repo by default', () => {
    expect(checkoutJobs.map(([id]) => id).sort()).toEqual(['drift', 'orphan-photo-refs-drift', 'placeholder-history-drift', 'relation-drift', 'rls-drift'])
    for (const [id, job] of checkoutJobs) {
      const steps = job.steps as any[]
      const own = steps.find((s) => /^actions\/checkout@/.test(s.uses ?? ''))
      const other = steps.find((s) => s.name === 'Fetch the public app repository (no token)')
      expect(other, id).toBeDefined()
      // default (APP_REPO unset): the unchanged checkout of this repository: no repository:, token: or ref: override
      expect(own.if, id).toBe("vars.APP_REPO == ''")
      expect(own.with, id).toBeUndefined()
      // APP_REPO set: a plain anonymous clone of that repository, never the checkout action with a credential
      expect(other.if, id).toBe("vars.APP_REPO != ''")
      expect(other.env, id).toEqual({ APP_REPO: '${{ vars.APP_REPO }}' })
      expect(other.run, id).toContain('git clone --depth 1 "https://github.com/$APP_REPO.git" .')
      expect(other.run, id).not.toContain('${{')
      // exactly one of the two runs, and both come before anything that builds or runs the fetched code
      expect(steps.indexOf(other), id).toBe(steps.indexOf(own) + 1)
      expect(steps.findIndex((s) => /^actions\/setup-node@/.test(s.uses ?? '')), id).toBeGreaterThan(steps.indexOf(other))
    }
  })

  it('the app-repo fetch adds no credential: no new secret, no PAT, no token input', () => {
    expect(drift.text).not.toMatch(/APP_READ_TOKEN/)
    expect(drift.text).not.toMatch(/secrets\.(?!NEXT_PUBLIC_SUPABASE_URL\b|SUPABASE_SERVICE_ROLE_KEY\b|SUPABASE_DB_URL\b)\w+/)
    for (const [id, job] of checkoutJobs) {
      for (const s of job.steps as any[]) {
        if (s.name === 'Fetch the public app repository (no token)') expect(JSON.stringify({ ...s, name: undefined }), id).not.toMatch(/secrets\.|github\.token|GH_TOKEN|token/i)
      }
    }
  })

  it('the clone step accepts only a strict owner/name and clones https://github.com/<it>.git', () => {
    const step = (checkoutJobs[0][1].steps as any[]).find((s) => s.name === 'Fetch the public app repository (no token)')
    const dir = mkdtempSync(join(tmpdir(), 'app-repo-'))
    const log = join(dir, 'git.log')
    // a stand-in `git` that records its arguments: nothing touches the network
    writeFileSync(join(dir, 'git'), `#!/bin/sh\necho "$@" >> '${log}'\n`)
    chmodSync(join(dir, 'git'), 0o755)
    const run = (appRepo: string) =>
      spawnSync('bash', ['-e', '-c', step.run], { env: { PATH: `${dir}:/usr/bin:/bin`, APP_REPO: appRepo } as unknown as NodeJS.ProcessEnv, encoding: 'utf8' })
    const ok = run('eaglewatch-ph/eaglewatch-app')
    expect(ok.status).toBe(0)
    expect(readFileSync(log, 'utf8').trim()).toBe('clone --depth 1 https://github.com/eaglewatch-ph/eaglewatch-app.git .')
    for (const bad of ['', 'no-slash', 'a/b/c', 'a/b;rm -rf x', 'a/b c', '-x/y', 'a/b$(id)', 'https://evil.example/x/y', 'o/r\nx/y']) {
      const r = run(bad)
      expect(r.status, JSON.stringify(bad)).toBe(1)
      expect(r.stdout + r.stderr).toContain('APP_REPO must be owner/name')
    }
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1) // only the one good clone ever reached git
  })
})
