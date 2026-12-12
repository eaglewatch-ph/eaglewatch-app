import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { advisoryJsx, advisoryForFile, exitCode, annotation } from '../check-datetime-join.mjs'

const head = `import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\n`
describe('datetime-join advisory R7', () => {
  it('reports a convertible bare JSX child, not kept ones, not string contexts', () => {
    const files: Record<string, string> = {
      'components/a/A.tsx': head + `export const A = ({r}) => <p>{formatPhtDateTime(r.a, 'medium')}</p>`,
      'components/a/B.tsx': head + `export const B = ({r}) => <p title={formatPhtDateTime(r.a, 'medium')}>{\`at \${formatPhtDateTime(r.a, 'medium')}\`}</p>`,
      'components/a/C.tsx': head + `export const C = ({r}) => <div className="flex">x {formatPhtDateTime(r.a, 'medium')}</div>`,
      'lib/a/d.ts': head + `export const d = (r) => formatPhtDateTime(r.a, 'medium')`,
    }
    const out = advisoryJsx(Object.keys(files), (f: string) => files[f])
    expect(out.map((x: any) => `${x.file}:${x.line}`)).toEqual(['components/a/A.tsx:2'])
  })
  it('advisory alone never fails; --strict fails; a real finding fails regardless', () => {
    expect(exitCode({ errors: [], findings: [], advisory: [{}], strict: false })).toBe(0)
    expect(exitCode({ errors: [], findings: [], advisory: [{}], strict: true })).toBe(1)
    expect(exitCode({ errors: [], findings: [{}], advisory: [{}], strict: false })).toBe(1)
    expect(exitCode({ errors: ['x'], findings: [], advisory: [], strict: false })).toBe(1)
  })
  it('annotation escapes newlines/percent in data and : , in properties; is one line', () => {
    const a = annotation({ file: 'a,b:c.tsx', line: 2, column: 3, valueText: 'x\n  ? y\n  : z', preset: 'medium' })
    expect(a.split('\n')).toHaveLength(1)
    expect(a.startsWith('::warning file=a%2Cb%3Ac.tsx,line=2,col=3::')).toBe(true)
    expect(a).toContain('value={x ? y : z}')
  })
  it('CLI wiring: advisory-only exits 0 and prints R7; --strict exits 1; GITHUB_ACTIONS prints ::warning', () => {
    const dir = mkdtempSync(join(tmpdir(), 'r7-'))
    const f = join(dir, 'A.tsx')
    writeFileSync(f, `import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\nexport const A = ({r}) => <p>{formatPhtDateTime(r.a, 'medium')}</p>\n`)
    const run = (args: string[], env = {}) => spawnSync(process.execPath, ['scripts/check-datetime-join.mjs', ...args, f], { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: '', ...env } })
    const plain = run([])
    expect(plain.status).toBe(0)
    expect(plain.stdout).toContain('advisory R7: 1')
    expect(plain.stdout).not.toContain('::warning')
    expect(run(['--strict']).status).toBe(1)
    expect(run([], { GITHUB_ACTIONS: 'true' }).stdout).toContain('::warning file=')
    // a real R1–R6 finding next to an advisory: exit 1, both diagnostics printed
    writeFileSync(f, `import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\nexport const A = ({r}) => <p>{formatPhtDateTime(r.a, 'medium')} {new Date(r.b).toLocaleString('en-PH', { timeZone: 'Asia/Manila' })}</p>\n`)
    const mixed = run([])
    expect(mixed.status).toBe(1)
    expect(mixed.stdout).toContain('advisory R7: 1')
    expect(mixed.stderr).toMatch(/\[R[1-6]\]/)
  })
  it('npm run lint:datetime-join (CI + pre-push) is --strict: a new R7 site fails the build', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }
    expect(pkg.scripts['lint:datetime-join'].split(/\s+/)).toContain('--strict')
    // the pre-push hook calls the script directly (not through npm), so it must pass the flag itself
    const hook = readFileSync('.githooks/pre-push', 'utf8')
    expect(hook).toMatch(/\[ "\$guard" = check-datetime-join \] && guard_args="--strict"/)
    expect(hook).toMatch(/node "scripts\/\$guard\.mjs" \$guard_args/)
  })

  // ── PR E task E3b: every callee is reported with the component that replaces it ──
  const PHT = `import { formatDatePHT, formatTimestampDatePHT, formatPhtTimeIso } from '@/lib/datetime/pht'\n`
  const one = (body: string, imp = PHT) => advisoryForFile('components/a/A.tsx', imp + `export const A = ({r}: any) => <p>${body}</p>\n`)
  it('reports one site per callee with its callee, component and the element to write', () => {
    const cases: Array<[string, string, string, string]> = [
      ['{formatDatePHT(r.d)}', 'formatDatePHT', 'PhtDate', '<PhtDate ymd={r.d} />'],
      ["{formatTimestampDatePHT(r.at)}", 'formatTimestampDatePHT', 'PhtDate', '<PhtDate instant={r.at} />'],
      ["{formatTimestampDatePHT(r.at, { month: 'short' })}", 'formatTimestampDatePHT', 'PhtDate', '<PhtDate instant={r.at} month="short" />'],
      ['{formatPhtTimeIso(r.at)}', 'formatPhtTimeIso', 'PhtTime', '<PhtTime value={r.at} />'],
      ['{formatPhtTimeIso(r.at, false)}', 'formatPhtTimeIso', 'PhtTime', '<PhtTime value={r.at} hour12={false} />'],
    ]
    for (const [body, callee, component, element] of cases) {
      const out = one(body)
      expect(out, body).toHaveLength(1)
      expect(out[0]).toMatchObject({ file: 'components/a/A.tsx', line: 2, callee, component })
      expect(annotation(out[0]), body).toContain(`use ${element}`)
    }
    const dt = one("{formatPhtDateTime(r.at, 'medium')}", `import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\n`)
    expect(dt[0]).toMatchObject({ callee: 'formatPhtDateTime', component: 'PhtDateTime' })
    expect(annotation(dt[0])).toContain('use <PhtDateTime value={r.at} preset="medium" />')
  })
  it('does not report a helper that is not the PHT helper, or one the codemod keeps', () => {
    expect(one('{formatDatePHT(r.d)}', `import { formatDatePHT } from '@/lib/other/format'\n`)).toEqual([])
    expect(advisoryForFile('components/a/A.tsx', PHT + `export const A = ({r}: any) => <div className="flex">x {formatDatePHT(r.d)}</div>\n`)).toEqual([])
  })
  it('a multi-line value on a PhtDate / PhtTime site is still ONE ::warning line, with the whole element', () => {
    const [a] = one('{formatDatePHT(\n  r.a\n    ? r.b\n    : r.c\n)}')
    const line = annotation(a)
    expect(line.split('\n')).toHaveLength(1)
    expect(line.startsWith('::warning file=components/a/A.tsx,line=2,col=')).toBe(true)
    expect(line).toContain('use <PhtDate ymd={r.a ? r.b : r.c} />')
    const [b] = one('{formatPhtTimeIso(\n  r.a ?? r.b,\n  false\n)}')
    expect(annotation(b)).toContain('use <PhtTime value={r.a ?? r.b} hour12={false} />')
    expect(annotation(b).split('\n')).toHaveLength(1)
  })
  it('CLI: the listing names each callee and its component; --strict semantics are unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'r7-all-'))
    const f = join(dir, 'A.tsx')
    writeFileSync(f, PHT + `export const A = ({r}: any) => <p><b>{formatDatePHT(r.d)}</b><i>{formatPhtTimeIso(r.at)}</i></p>\n`)
    const run = (args: string[]) => spawnSync(process.execPath, ['scripts/check-datetime-join.mjs', ...args, f], { encoding: 'utf8', env: { ...process.env, GITHUB_ACTIONS: 'true' } })
    const plain = run([])
    expect(plain.status).toBe(0)
    expect(plain.stdout).toContain('advisory R7: 2')
    expect(plain.stdout).toContain('formatDatePHT(r.d)')
    expect(plain.stdout).toContain('<PhtDate ymd={r.d} />')
    expect(plain.stdout).toContain('<PhtTime value={r.at} />')
    expect(plain.stdout).toContain('::warning file=')
    expect(run(['--strict']).status).toBe(1)
  })
})
