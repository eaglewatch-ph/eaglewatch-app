// The two `gh` shell blocks in .github/ both act on a failed remote mutation,
// and both used to act wrongly:
//
//   * broken-main-issue.yml retried `gh issue create` on any failure, so a POST
//     that landed before gh died filed a SECOND issue for one breakage.
//   * clear-broken-main let `set -e` abort the whole close loop on the first
//     stuck issue, abandoning every later one and re-commenting them next run.
//
// These are shell, so they are tested as shell: extract the real `run:` body
// from the real YAML, put a stub `gh` on PATH that fails the way GitHub fails,
// and observe what the block does. Asserting on the YAML as text would pass
// just as happily against the broken versions.
import { describe, it, expect } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { extractRunBlock } from '../lib/workflow-run-block.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const read = (p: string) => readFileSync(join(REPO_ROOT, p), 'utf8')

/** Run a workflow's real shell body with a stub `gh` on PATH. */
function runBlock(yamlPath: string, ghScript: string, env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'wf-'))
  const log = join(dir, 'gh.log')
  // One line per invocation: the issue body is multi-line, so newlines in the
  // arguments are flattened rather than splitting one call across log lines.
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/bash\n{ printf "%s " "$@" | tr "\\n" " "; printf "\\n"; } >> "${log}"\n${ghScript}\n`,
  )
  chmodSync(join(dir, 'gh'), 0o755)

  const res = spawnSync('bash', ['-c', extractRunBlock(read(yamlPath))], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ...env },
  })
  const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []
  return { ...res, calls }
}

const ISSUE_ENV = {
  GH_TOKEN: 't',
  LABEL: 'broken-main',
  REPO: 'o/r',
  SUMMARY: 'main is red',
  DETAIL: 'Static guards failed',
  OWNER: 'owner',
  SHA: '0123456789abcdef',
  RUN_URL: 'https://example.invalid/run/1',
}

describe('broken-main-issue.yml — a failed create that may have landed', () => {
  const creates = (calls: string[]) => calls.filter((c) => c.startsWith('issue create'))

  it('does not file a second issue when the create landed before gh failed', () => {
    // The dedup read at the top finds nothing; the create POSTs successfully and
    // THEN gh exits non-zero; a read afterwards shows the issue GitHub made.
    const res = runBlock(
      '.github/workflows/broken-main-issue.yml',
      `
      case "$1 $2" in
        "label create") exit 0 ;;
        "issue list")
          if grep -q '^issue create' "${'${BASH_SOURCE%/*}'}/gh.log"; then echo 42; fi
          exit 0 ;;
        "issue create") exit 1 ;;
      esac
      exit 0`,
      ISSUE_ENV,
    )

    expect(res.status).toBe(0)
    expect(creates(res.calls)).toHaveLength(1)
    expect(res.stdout).toMatch(/not filing a duplicate/i)
  })

  it('still retries without --assignee when the create genuinely did not land', () => {
    // The legitimate reason the fallback exists: the owner is not a collaborator,
    // the create really failed, and nothing is on GitHub afterwards.
    const res = runBlock(
      '.github/workflows/broken-main-issue.yml',
      `
      case "$1 $2" in
        "label create") exit 0 ;;
        "issue list") exit 0 ;;
        "issue create")
          for a in "$@"; do [ "$a" = "--assignee" ] && exit 1; done
          exit 0 ;;
      esac
      exit 0`,
      ISSUE_ENV,
    )

    expect(res.status).toBe(0)
    const c = creates(res.calls)
    expect(c).toHaveLength(2)
    expect(c[0]).toContain('--assignee')
    expect(c[1]).not.toContain('--assignee')
  })

  it('files exactly one issue on the happy path', () => {
    const res = runBlock(
      '.github/workflows/broken-main-issue.yml',
      `case "$1 $2" in "issue list") exit 0 ;; esac; exit 0`,
      ISSUE_ENV,
    )
    expect(res.status).toBe(0)
    expect(creates(res.calls)).toHaveLength(1)
  })
})

describe('clear-broken-main — one stuck issue must not abandon the rest', () => {
  const CLEAR_ENV = {
    GH_TOKEN: 't',
    LABEL: 'broken-main',
    REPO: 'o/r',
    SHA: '0123456789abcdef',
    RUN_URL: 'https://example.invalid/run/1',
  }
  // Three open issues; closing #2 fails the way a rate limit does.
  const GH = `
    case "$1 $2" in
      "issue list") printf '1\\n2\\n3\\n' ;;
      "issue comment") exit 0 ;;
      "issue close") [ "$3" = "2" ] && exit 1; exit 0 ;;
    esac
    exit 0`

  it('attempts every issue even after one fails to close', () => {
    const res = runBlock('.github/actions/clear-broken-main/action.yml', GH, CLEAR_ENV)
    const closed = res.calls.filter((c) => c.startsWith('issue close')).map((c) => c.split(' ')[2])

    expect(closed).toEqual(['1', '2', '3'])
    expect(res.status).toBe(0)
  })

  it('names the issue it could not clear instead of losing it', () => {
    const res = runBlock('.github/actions/clear-broken-main/action.yml', GH, CLEAR_ENV)
    expect(res.stdout).toMatch(/could not close #2/)
    expect(res.stdout).toMatch(/left open after this run:\s*#2/)
  })

  it('closes all three and warns about none when nothing fails', () => {
    const res = runBlock(
      '.github/actions/clear-broken-main/action.yml',
      `case "$1 $2" in "issue list") printf '1\\n2\\n3\\n' ;; esac; exit 0`,
      CLEAR_ENV,
    )
    expect(res.calls.filter((c) => c.startsWith('issue close'))).toHaveLength(3)
    expect(res.stdout).not.toMatch(/could not close/)
    expect(res.status).toBe(0)
  })
})
