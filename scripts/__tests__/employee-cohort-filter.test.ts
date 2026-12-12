import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { analyzeSource } from '../lib/employee-cohort-filter-matchers.mjs'

const view = 'v_employees_with_effective_detachment'
const read = `const q = supabase.from(\n  '${view}',\n).select('*')\n`
const analyze = (src: string) => analyzeSource('app/reader.ts', src)

describe('employee cohort filter', () => {
  it('reports ordinary and multiline reads, including SQL templates and every location', () => {
    expect(analyze(`supabase.from('${view}')`)).toHaveLength(1)
    expect(analyze(read).map((v: { line: number }) => v.line)).toEqual([2])
    expect(analyze(`const sql = \`SELECT *\nFROM ${view}\`\n${read}`)
      .map((v: { line: number }) => v.line)).toEqual([2, 4])
  })

  it('accepts the helper anywhere in the same file; deleting it restores the violation', () => {
    const helper = "import {\n applyCohortFilter,\n} from '@/lib/employees/list-filter'\n"
    expect(analyze(helper + read)).toEqual([])
    expect(analyze(read + helper)).toEqual([])
    expect(analyze(read)).toHaveLength(1)
    expect(analyze(read + '\napplyCohortFilter(q, undefined)')).toEqual([])
  })

  it.each([
    '// applyCohortFilter',
    "const message = 'applyCohortFilter'",
    'const applyCohortFilterLater = true',
    '// cohort-ok:',
    '// cohort-ok:  \n// a reason on the next line',
    '/* cohort-ok: */',
    "const marker = '// cohort-ok: intentionally unfiltered'",
    'const sql = `\n// cohort-ok: intentionally unfiltered\n`',
  ])('does not let a decoy suppress the control: %s', (decoy) => {
    expect(analyze(decoy + '\n' + read)).toHaveLength(1)
  })

  it('accepts a real comment with a reason, including a trailing comment', () => {
    expect(analyze('// cohort-ok: deliberately includes all cohorts\n' + read)).toEqual([])
    expect(analyze(read + '// cohort-ok: deliberately includes all cohorts')).toEqual([])
  })

  it('ignores comment-only mentions but still sees a following read', () => {
    const comment = `// ${view}\n/* ${view} */\n`
    expect(analyze(comment)).toEqual([])
    expect(analyze(comment + read)).toHaveLength(1)
    expect(analyze('const unrelated = 1')).toEqual([])
  })

  it('CLI discovers tracked root/nested files, fails the control, accepts a reason, and passes after removal', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cohort-guard-'))
    const script = resolve('scripts/check-employee-cohort-filter.mjs')
    const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' })
    try {
      execFileSync('git', ['init', '-q', cwd])
      for (const dir of ['app/nested', 'lib', 'components']) mkdirSync(join(cwd, dir), { recursive: true })
      const paths = ['app/control.ts', 'app/nested/control.tsx', 'lib/control.ts', 'components/control.tsx']
      for (const path of paths) writeFileSync(join(cwd, path), read)
      writeFileSync(join(cwd, 'lib/ignored.test.ts'), read)
      execFileSync('git', ['add', '.'], { cwd })
      const red = run()
      expect(red.status).toBe(1)
      expect(red.stderr).toContain('4 violation(s)')
      for (const path of paths) expect(red.stderr).toContain(`${path}:2`)
      expect(red.stderr).not.toContain('ignored.test.ts')
      for (const path of paths) writeFileSync(join(cwd, path), '// cohort-ok: all cohorts required\n' + read)
      expect(run().status).toBe(0)
      writeFileSync(join(cwd, paths[0]), '// cohort-ok: \n// next-line reason\n' + read)
      expect(run().status).toBe(1)
      // Explicit file arguments must also measure untracked temporary controls.
      writeFileSync(join(cwd, 'untracked.ts'), read)
      expect(run('untracked.ts').stderr).toContain('untracked.ts:2')
      expect(run('untracked.ts').status).toBe(1)
      for (const path of paths) rmSync(join(cwd, path))
      const green = run()
      expect(green.status).toBe(0)
      expect(green.stdout).toContain('✓ employee-cohort-filter guard: no violations')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})
