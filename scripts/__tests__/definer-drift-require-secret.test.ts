// scripts/__tests__/definer-drift-require-secret.test.ts
// M14 (owner 2026-10-14): the weekly production arms of definer-drift.yml used to SKIP (green) while the
// SUPABASE_DB_URL secret was missing, so a deleted or rotated secret silently turned drift checks off. Every
// job that reads that secret must now start with a step that fails loudly when it is empty; the failure trips the
// job's existing tripwire, which opens the drift issue. The scripts keep --skip-without-url for local use.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseYaml } from '../pipeline/lib/yaml.mjs'

type Step = { name?: string; env?: Record<string, string>; run?: string }
type Job = { steps?: Step[] }

const wf = parseYaml(readFileSync(join(process.cwd(), '.github', 'workflows', 'definer-drift.yml'), 'utf8')) as { jobs: Record<string, Job> }
const SECRET = 'secrets.SUPABASE_DB_URL'
const usesSecret = (job: Job) => JSON.stringify(job.steps ?? []).includes(SECRET)
const secretJobs = Object.entries(wf.jobs).filter(([, job]) => usesSecret(job)).map(([id]) => id).sort()

describe('definer-drift.yml requires the production connection secret (M14)', () => {
  it('the jobs that read SUPABASE_DB_URL are the five weekly production arms', () => {
    expect(secretJobs).toEqual(['drift', 'orphan-photo-refs-drift', 'placeholder-history-drift', 'relation-drift', 'rls-drift'])
  })

  it.each(['drift', 'relation-drift', 'rls-drift', 'placeholder-history-drift', 'orphan-photo-refs-drift'])(
    '%s starts with a step that fails when the secret is empty',
    (id) => {
      const first = wf.jobs[id].steps![0]
      expect(first.name).toBe('Require the production connection secret')
      expect(first.env).toEqual({ DATABASE_URL: '${{ secrets.SUPABASE_DB_URL }}' })
      expect(first.run).toMatch(/-z "\$DATABASE_URL"/)
      expect(first.run).toMatch(/::error::/)
      expect(first.run).toMatch(/exit 1\b/)
    },
  )
})
