// Guard for the vendored checker (scripts/pipeline/workflow-contexts.mjs + lib/, updated by `pipeline vendor`). Every rule has a failing case AND a passing case
// (memory: vacuous-assertions trap).
import { describe, it, expect, afterAll } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { workflowContextFindings, contextsIn, functionsIn, findingKind } from '../pipeline/lib/workflow-contexts.mjs'
import { main } from '../pipeline/workflow-contexts.mjs'

const run = (yaml: string) => workflowContextFindings(new Map([['w.yml', yaml]]))

const job = (lines: string) => `
on: push
jobs:
  j:
    runs-on: ubuntu-latest
${lines}
    steps:
      - run: echo hi
`

describe('contextsIn', () => {
  it('finds contexts, ignores functions, literals and nested property names', () => {
    expect(contextsIn(" runner.temp ")).toEqual(['runner'])
    expect(contextsIn(" contains(github.ref, 'x') && needs.a.outputs.steps ")).toEqual(['github', 'needs'])
    expect(contextsIn(" format('runner.{0}', github.run_id) ")).toEqual(['github'])
    expect(contextsIn(" secrets['TOKEN'] ")).toEqual(['secrets'])
  })
})

describe('workflowContextFindings', () => {
  it('flags runner.* in a job-level env (the queue-guards.yml jam of 2026-11-10)', () => {
    const f = run(job('    env:\n      DIR: ${{ runner.temp }}/queue-verdict'))
    expect(f).toHaveLength(1)
    expect(f[0]).toContain('jobs.j.env uses `runner`')
  })

  it('passes a job-level env that uses only allowed contexts', () => {
    expect(run(job("    env:\n      A: ${{ github.token }}\n      B: ${{ github.event.workflow_run.head_sha }}\n      C: ${{ secrets.X }}"))).toEqual([])
  })

  it('allows runner.* inside steps', () => {
    expect(
      run(`
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: echo "\${{ runner.temp }}"
        env: { DIR: "\${{ runner.temp }}/x" }
      - uses: actions/upload-artifact@v4
        with: { path: "\${{ runner.temp }}/x" }
`),
    ).toEqual([])
  })

  it('checks a bare job if: expression, and allows github/needs there', () => {
    expect(run(job("    if: steps.a.outputs.ok == 'true'"))).toHaveLength(1)
    expect(run(job("    if: github.event.workflow_run.event == 'merge_group' && needs.a.result == 'success'"))).toEqual([])
  })

  it('flags runner.* in a workflow-level env and env.* in a job concurrency', () => {
    expect(run(`on: push\nenv:\n  T: \${{ runner.temp }}\njobs: {}\n`)).toHaveLength(1)
    expect(run(job('    concurrency: ${{ env.GROUP }}'))).toHaveLength(1)
    expect(run(job('    concurrency: ${{ github.workflow }}-${{ github.ref }}'))).toEqual([])
  })

  it('reports unparseable YAML instead of skipping it', () => {
    expect(run('jobs: [unclosed')).toHaveLength(1)
  })

  it('the planted fixture reports exactly 6 (contexts, a special function, an unclosed expression), and every real workflow is clean', () => {
    expect(workflowContextFindings(new Map([['planted.yml', fs.readFileSync('scripts/__fixtures__/workflow-contexts/planted.yml', 'utf8')]]))).toHaveLength(6)
    const dir = '.github/workflows'
    const real = new Map(
      fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(`${dir}/${f}`, 'utf8')] as [string, string]),
    )
    expect(workflowContextFindings(real)).toEqual([])
  })
})

describe('review round 1 (#1787): wider coverage', () => {
  it('R1-B1: environment.url has its own wider list; the environment name does not', () => {
    expect(run(job("    environment:\n      name: production\n      url: ${{ steps.deploy.outputs.url }}"))).toEqual([])
    expect(run(job("    environment:\n      name: ${{ steps.pick.outputs.env }}\n      url: https://x"))).toHaveLength(1)
    expect(run(job('    environment: ${{ runner.os }}'))).toHaveLength(1)
  })

  it('R1-B2: a bare context name counts (toJSON(runner)); a function name and a property name do not', () => {
    expect(run(job('    env:\n      R: ${{ toJSON(runner) }}'))).toHaveLength(1)
    expect(run(job('    env:\n      N: ${{ toJSON(needs) }}\n      J: ${{ fromJSON(github.event.inputs.x).steps }}'))).toEqual([])
    expect(contextsIn(' toJSON(runner) ')).toEqual(['runner'])
    expect(contextsIn(' github.event.steps ')).toEqual(['github'])
  })

  it('R1-F1: job-level with:/secrets: of a reusable call, defaults.run, container, services and workflow_call outputs', () => {
    const call = (lines: string) => `
on: push
jobs:
  c:
    uses: ./.github/workflows/x.yml
${lines}
`
    expect(run(call('    with:\n      sha: ${{ env.HEAD }}'))).toHaveLength(1)
    expect(run(call('    with:\n      dir: ${{ runner.temp }}'))).toHaveLength(1)
    expect(run(call("    with:\n      sha: ${{ github.event.workflow_run.head_sha || needs.a.outputs.sha }}"))).toEqual([])
    expect(run(call('    secrets:\n      T: ${{ steps.a.outputs.t }}'))).toHaveLength(1)
    expect(run(call('    secrets:\n      T: ${{ secrets.T }}'))).toEqual([])
    expect(run(call('    secrets: inherit'))).toEqual([])
    expect(run(job('    defaults:\n      run:\n        working-directory: ${{ runner.temp }}'))).toHaveLength(1)
    expect(run(job('    defaults:\n      run:\n        working-directory: ${{ env.DIR }}'))).toEqual([])
    expect(run(job('    container:\n      image: ${{ env.IMG }}\n      env:\n        T: ${{ runner.temp }}\n      credentials:\n        password: ${{ secrets.P }}'))).toHaveLength(1)
    expect(run(job('    services:\n      db:\n        image: ${{ secrets.IMG }}\n        env:\n          T: ${{ runner.temp }}'))).toHaveLength(1)
    expect(run(job('    services:\n      db:\n        image: postgres\n        env:\n          T: ${{ runner.temp }}\n        credentials:\n          password: ${{ secrets.P }}'))).toEqual([])
    const wfCall = (value: string) => `
on:
  workflow_call:
    outputs:
      o:
        value: ${value}
jobs: {}
`
    expect(run(wfCall('${{ jobs.a.outputs.o }}'))).toEqual([])
    expect(run(wfCall('${{ steps.a.outputs.o }}'))).toHaveLength(1)
  })

  it('R1-F2: context names match case-insensitively, as GitHub resolves them', () => {
    expect(run(job('    env:\n      D: ${{ Runner.temp }}'))).toHaveLength(1)
    expect(run(job('    env:\n      D: ${{ RUNNER.temp }}'))).toHaveLength(1)
    expect(run(job('    env:\n      D: ${{ GitHub.sha }}'))).toEqual([])
  })
})

describe('review round 2 (#1787)', () => {
  const steps = (lines: string) => `
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
${lines}
`
  it('R2-F1: a step if: may not read secrets; no step key or job output may read jobs', () => {
    expect(run(steps("      - if: secrets.NTFY_TOKEN != ''\n        run: echo"))).toHaveLength(1)
    expect(run(steps("      - if: ${{ env.T != '' && steps.a.outputs.ok == 'true' && runner.os == 'Linux' }}\n        run: echo"))).toEqual([])
    expect(run(steps('      - run: echo "${{ jobs.x.result }}"'))).toHaveLength(1)
    expect(run(steps('      - run: echo "${{ secrets.T }} ${{ runner.temp }} ${{ steps.a.outputs.b }}"\n        env: { T: "${{ secrets.T }}" }'))).toEqual([])
    expect(run(job('    outputs:\n      o: ${{ jobs.x.outputs.y }}'))).toHaveLength(1)
    expect(run(job('    outputs:\n      o: ${{ steps.a.outputs.y }}'))).toEqual([])
  })

  it('R2-F2: a }} inside a string literal does not end the expression (no miss, no false red)', () => {
    expect(run(job("    env:\n      X: ${{ format('{{0}}', runner.temp) }}"))).toHaveLength(1)
    expect(run(job("    env:\n      X: ${{ fromJSON('{\"a\":{\"b\":1}}')[runner.os] }}"))).toHaveLength(1)
    expect(run(job("    strategy:\n      matrix: ${{ fromJSON('{\"include\":[{\"cfg\":{\"runner\":\"a\"}}]}') }}"))).toEqual([])
  })

  it('R2-F3: services written as one whole expression is checked', () => {
    expect(run(job('    services: ${{ fromJSON(env.SERVICES) }}'))).toHaveLength(1)
    expect(run(job('    services: ${{ fromJSON(vars.SERVICES) }}'))).toEqual([])
  })
})

describe('review round 3 (#1787)', () => {
  it('R3-F1: an unclosed ${{ followed by many quoted strings returns promptly (no catastrophic backtracking)', () => {
    // Bounded on purpose: the regex is synchronous, so a regression can only be caught by timing it, never
    // interrupted (vitest's testTimeout cannot fire inside it). Measured 2026-11-11 with the round-3 regex
    // (`\$\{\{((?:'(?:[^']|'')*'|[\s\S])*?)\}\}`, PR #1787 commit 547312cbe) through run(): 20 strings 1.4 s,
    // 22 strings 10 s, 23 strings 25 s (x2.5 per string; a cold, not-yet-tiered-up regex ~5x slower: 22 -> 48.6 s).
    // 22 makes a regression fail the 1000 ms assertion within seconds; 60 strings (~Fib(120) paths) would hang a worker.
    const quotes = Array.from({ length: 22 }, (_, i) => `'q${i}'`).join(' ')
    const yaml = `
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: |
          echo "\${{ github.sha }"
          echo ${quotes}
`
    const t0 = Date.now()
    const findings = run(yaml)
    expect(Date.now() - t0).toBeLessThan(1000)
    // ...and since #1791 the unclosed ${{ itself is a finding (GitHub rejects the whole file for it)
    expect(findings).toHaveLength(1)
    expect(findings[0]).toContain("not closed")
    // a doubled-quote escape still ends where GitHub ends
    expect(run(job("    env:\n      X: ${{ format('it''s {0}', runner.temp) }}"))).toHaveLength(1)
  })
})

describe('unclosed expression (#1791)', () => {
  const steps = (lines: string) => `
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
${lines}
`
  it('flags a ${{ with no closing }} in a step run, a job env and a workflow-level key, naming the key', () => {
    const f = run(steps('      - run: echo "${{ github.sha }"'))
    expect(f).toHaveLength(1)
    expect(f[0]).toContain('w.yml: jobs.j.steps[0].run')
    expect(f[0]).toContain('not closed')
    expect(run(job('    env:\n      A: ${{ github.sha }'))).toHaveLength(1)
    expect(run('on: push\nname: ${{ github.sha\njobs: {}\n')).toHaveLength(1)
  })

  it('flags an unclosed one that follows a closed one, and still reports a disallowed context in the closed one', () => {
    expect(run(steps('      - run: echo "${{ github.sha }} ${{ github.ref }"'))).toHaveLength(1)
    expect(run(job('    env:\n      A: ${{ runner.temp }} ${{ github.ref }'))).toHaveLength(2)
  })

  it('passes closed expressions, a }} or ${{ inside a string literal, and a lone } or {{', () => {
    expect(run(steps('      - run: echo "${{ github.sha }}"'))).toEqual([])
    expect(run(steps("      - run: echo \"${{ format('{{0}} ${{', github.sha) }}\""))).toEqual([])
    expect(run(steps('      - run: echo "{{ x }} } {{"'))).toEqual([])
  })

  it('R1-B1: removing a closed expression never joins its neighbours into a false ${{ (GitHub accepts `$${{ x }}{{`)', () => {
    expect(run(steps("      - run: echo '$${{ github.sha }}{{'"))).toEqual([])
    expect(run(steps("      - run: echo '$${{ github.sha }}{{ github.ref }}'"))).toEqual([])
    // ...while a real unclosed one after a closed one is still flagged
    expect(run(steps("      - run: echo '$${{ github.sha }}${{ github.ref'"))).toHaveLength(1)
  })
})

describe('special functions outside their keys (#1789)', () => {
  const steps = (lines: string) => `
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
${lines}
`
  it('functionsIn: finds special functions, ignores string literals, property names and other functions', () => {
    expect(functionsIn(" hashFiles('**/package-lock.json') ")).toEqual(['hashfiles'])
    expect(functionsIn(' always() && failure() ')).toEqual(['always', 'failure'])
    expect(functionsIn(" format('{0}', 'hashFiles(x)') && github.event.always(1) && contains(a, b) ")).toEqual([])
    expect(functionsIn(" HashFiles('x') ")).toEqual(['hashfiles'])
    expect(functionsIn(" CANCELLED() ")).toEqual(['cancelled'])
  })

  it('flags hashFiles in a job-level env and names the function, key and file', () => {
    const f = run(job("    env:\n      KEY: ${{ hashFiles('package-lock.json') }}"))
    expect(f).toHaveLength(1)
    expect(f[0]).toContain('w.yml: jobs.j.env calls `hashFiles()`')
    expect(f[0]).toContain('Unrecognized function')
  })

  it('flags a status function outside if: (job continue-on-error, step env) and hashFiles in a job if:', () => {
    expect(run(job('    continue-on-error: ${{ failure() }}'))).toHaveLength(1)
    expect(run(steps('      - run: echo\n        env: { S: "${{ success() }}" }'))).toHaveLength(1)
    expect(run(job("    if: hashFiles('x') != ''"))).toHaveLength(1)
    expect(run(`on: push\nenv:\n  K: \${{ hashFiles('x') }}\njobs: {}\n`)).toHaveLength(1)
    expect(run(`on: push\nconcurrency: \${{ always() }}\njobs: {}\n`)).toHaveLength(1)
  })

  it('flags a function in a step key GitHub gives no special functions (shell) and a status function in a step run', () => {
    expect(run(steps('      - run: echo "${{ always() }}"'))).toHaveLength(1)
    expect(run(steps("      - run: echo\n        shell: ${{ hashFiles('x') }}"))).toHaveLength(1)
  })

  it('passes the functions in the keys GitHub allows them', () => {
    expect(run(job('    if: always() && !cancelled() || success() || failure()'))).toEqual([])
    expect(run(job('    if: ${{ failure() }}'))).toEqual([])
    expect(run(steps("      - if: always() && hashFiles('x') != ''\n        run: echo"))).toEqual([])
    expect(
      run(
        steps(
          [
            "      - name: ${{ hashFiles('a') }}",
            "        run: echo ${{ hashFiles('b') }}",
            "        env: { K: \"${{ hashFiles('c') }}\" }",
            "        working-directory: ${{ hashFiles('d') }}",
            "        continue-on-error: ${{ hashFiles('e') != '' }}",
            "        timeout-minutes: ${{ hashFiles('f') && 1 }}",
          ].join('\n'),
        ),
      ),
    ).toEqual([])
    expect(run(steps("      - uses: actions/cache@v4\n        with:\n          key: k-${{ hashFiles('**/package-lock.json') }}"))).toEqual([])
  })

  it('reports a disallowed context and a disallowed function in the same scalar separately; other functions pass anywhere', () => {
    expect(run(job("    env:\n      A: ${{ runner.temp }}-${{ hashFiles('x') }}"))).toHaveLength(2)
    expect(run(job("    env:\n      A: ${{ format('{0}', github.sha) }}-${{ fromJSON(needs.a.outputs.o) }}-${{ toJSON(github) }}"))).toEqual([])
  })

  it('R1-F2: prints the allow-list with GitHub\'s casing (hashFiles, not hashfiles)', () => {
    const g = run(`
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: echo
        shell: \${{ always() }}
        continue-on-error: \${{ success() }}
`)
    expect(g).toHaveLength(2)
    expect(g[0]).toContain('calls `always()`')
    expect(g[0]).toContain('no special function')
    const h = run(job("    if: hashFiles('x') != ''"))
    expect(h[0]).toContain('only always, cancelled, success, failure there')
    const i = run(`
on: push
jobs:
  j:
    runs-on: ubuntu-latest
    steps:
      - run: echo
        working-directory: \${{ always() }}
`)
    expect(i[0]).toContain('only hashFiles there')
    expect(i[0]).not.toContain('hashfiles')
  })
})

describe('findingKind (picks the remedy the CLI prints)', () => {
  it('tells a context, a special function, an unclosed expression and a YAML syntax error apart', () => {
    const body = (lines: string) => `on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n${lines}\n`
    expect(findingKind(run(job('    env:\n      A: ${{ runner.temp }}'))[0])).toBe('context')
    expect(findingKind(run(job("    env:\n      A: ${{ hashFiles('x') }}"))[0])).toBe('function')
    expect(findingKind(run(body('      - run: echo "${{ github.sha }"'))[0])).toBe('unclosed')
    expect(findingKind(run('on: push\njobs: [unclosed\n')[0])).toBe('yaml')
  })
})

// The vendored CLI has no built-in anti-blindness check (the old EW runner refused to scan unless the planted fixture
// reported exactly 6), so the planted count is pinned here, end to end through the CLI's exported `main`.
describe('vendored CLI (main), end to end', () => {
  const tmps: string[] = []
  const makeRepo = (files: Record<string, string> = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfctx-'))
    tmps.push(dir)
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true })
      fs.writeFileSync(path.join(dir, '.github/workflows', name), body)
    }
    return dir
  }
  const exec = (repo: string) => {
    const out: string[] = []
    const err: string[] = []
    const code = main(['--repo', repo], { out: (s: string) => out.push(s), err: (s: string) => err.push(s) })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  afterAll(() => {
    for (const d of tmps) fs.rmSync(d, { recursive: true, force: true })
  })

  it('the planted fixture exits 1 and reports exactly 6 findings (one per kind of violation)', () => {
    const repo = makeRepo({ 'planted.yml': fs.readFileSync('scripts/__fixtures__/workflow-contexts/planted.yml', 'utf8') })
    const { code, err } = exec(repo)
    expect(code).toBe(1)
    // finding lines start with two spaces; the remedy lines are "  - ..." and the summary has no indent
    const findingLines = err.split('\n').filter((l) => l.startsWith('  ') && !l.startsWith('  - '))
    expect(findingLines).toHaveLength(6)
    expect(err).toContain('6 finding(s) in 1 workflow file(s)')
  })

  it('every real workflow in this repo is clean (exit 0)', () => {
    const { code, out, err } = exec(process.cwd())
    expect(err).toBe('')
    expect(code).toBe(0)
    expect(out).toContain('no disallowed contexts')
    // The CLI exits 0 with "0 workflow file(s) checked" when .github/workflows is missing, so pin the scanned count.
    const checked = /workflow-contexts: (\d+) workflow file\(s\) checked, no disallowed contexts/.exec(out)
    expect(checked, `unexpected CLI output: ${out}`).not.toBeNull()
    const scanned = Number(checked![1])
    const dir = path.join(process.cwd(), '.github/workflows')
    const onDisk = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && /\.ya?ml$/.test(e.name)).length
    expect(scanned).toBe(onDisk)
    expect(scanned).toBeGreaterThanOrEqual(20) // a scan that matches nothing would pass vacuously (22 today)
  })

  it('a project with no .github/workflows exits 0', () => {
    expect(exec(makeRepo()).code).toBe(0)
  })
})
