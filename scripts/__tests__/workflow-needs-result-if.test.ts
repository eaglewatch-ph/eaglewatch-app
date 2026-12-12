// A job-level `if:` that tests `needs.<job>.result` but has no status-check function is silently
// AND-ed with an implicit `success()`. For a tripwire ("run when the needed job FAILED") that makes
// the condition impossible: the job is skipped exactly when it should fire (definer-drift.yml run
// 38228630589 skipped placeholder-history-tripwire beside a red drift job; no issue was opened).
// Every workflow `if:` that reads `needs.X.result` must therefore name always() (or failure() /
// cancelled() / success()) itself.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const DIR = join(process.cwd(), '.github', 'workflows')
const STATUS_FN = /\b(always|failure|cancelled|success)\s*\(\s*\)/

function offendingIfLines(yaml: string): string[] {
  return yaml
    .split('\n')
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => /^\s*if:\s/.test(line) && /\bneeds\.[\w-]+\.result\b/.test(line) && !STATUS_FN.test(line))
    .map(({ line, n }) => `${n}: ${line.trim()}`)
}

describe('workflow if: conditions on needs.<job>.result', () => {
  it('flags a bare result test and accepts one with a status function', () => {
    expect(offendingIfLines("    if: needs.a.result == 'failure'")).toHaveLength(1)
    expect(offendingIfLines("    if: always() && needs.a.result == 'failure'")).toEqual([])
    expect(offendingIfLines("    if: ${{ always() && needs.a.result == 'failure' }}")).toEqual([])
  })

  it('no workflow gates a job on needs.<job>.result without a status function', () => {
    const bad: Record<string, string[]> = {}
    for (const f of readdirSync(DIR).filter((n) => /\.ya?ml$/.test(n))) {
      const found = offendingIfLines(readFileSync(join(DIR, f), 'utf8'))
      if (found.length) bad[f] = found
    }
    expect(bad).toEqual({})
  })

  it('the definer-drift tripwires all require always()', () => {
    const text = readFileSync(join(DIR, 'definer-drift.yml'), 'utf8')
    const tripwireIfs = text.split('\n').filter((l) => /^\s*if:\s.*\.result == 'failure'/.test(l))
    expect(tripwireIfs).toHaveLength(5)
    for (const l of tripwireIfs) expect(l).toContain('always()')
  })
})
