// The review obligation follows main's ci.review_check at merge time (scripts/lib/review-check-policy.mjs), read with the
// guard run's own parser (parseYaml + validateConfig, as scripts/pipeline/lib/config.mjs#loadConfig does).
import { describe, it, expect } from 'vitest'
import { parseReviewCheck, reviewCheckAt } from '../lib/review-check-policy.mjs'
import { parseYaml } from '../pipeline/lib/yaml.mjs'
import { validateConfig } from '../pipeline/lib/config.mjs'

const SHA = 'a'.repeat(40)
// The smallest config validateConfig accepts; `ci` is whatever the case puts under `ci:`.
const BASE = 'version: 1\nproject: test\nverify:\n  full: x\n  quick: y\n'
const cfg = (tail: string) => BASE + tail

// What the guard run itself concludes: loadConfig = parseYaml, then validateConfig; null when it would refuse the file.
function guardRunReads(text: string): boolean | null {
  try {
    const result = validateConfig(parseYaml(text))
    return result.ok ? result.config.ci.review_check : null
  } catch {
    return null
  }
}

const CASES: Record<string, [string, boolean | null]> = {
  on: [cfg('ci:\n  guard_checks: true\n  review_check: true\n'), true],
  off: [cfg('ci:\n  review_check: false\n'), false],
  'key absent': [cfg('ci:\n  guard_checks: true\n'), false],
  'no ci block': [BASE, false],
  'garbage value': [cfg('ci:\n  review_check: maybe\n'), null],
  'empty value': [cfg('ci:\n  review_check:\n'), null],
  'not YAML': [': : [unclosed\n', null],
  'unparseable YAML': [cfg('ci:\n  review_check: [true\n'), null],
  'valid YAML but not a pipeline config': ['hello: world\n', null],
  'trailing comment': [cfg('ci:\n  review_check: true   # on since 2026-11\n'), true],
  'CRLF line endings': [cfg('ci:\n  review_check: true\n').replace(/\n/g, '\r\n'), true],
  // review_check under another block is never read as ci.review_check: the parser refuses the unknown key outright.
  'review_check under a different top-level block': [cfg('review:\n  review_check: true\nci:\n  guard_checks: true\n'), null],
  // Codex R2 regressions: a hand-rolled reader ended the ci block at an unindented comment, and missed a quoted key.
  'unindented comment inside ci (Codex)': [cfg('ci:\n  guard_checks: true\n# Review remains enabled\n  review_check: true\n'), true],
  'quoted key (Codex)': [cfg('ci:\n  "review_check": true\n'), true],
}

describe('parseReviewCheck', () => {
  it.each(Object.entries(CASES))('%s', (_name, [text, expected]) => {
    expect(parseReviewCheck(text)).toBe(expected)
  })

  it('agrees with the guard run\'s own parse (parseYaml + validateConfig) on every input', () => {
    for (const [name, [text]] of Object.entries(CASES)) {
      expect(parseReviewCheck(text), name).toBe(guardRunReads(text))
    }
  })

  it('reads the repo\'s real .claude/pipeline.yml exactly as the guard run does', async () => {
    const { readFileSync } = await import('node:fs')
    const text = readFileSync('.claude/pipeline.yml', 'utf8')
    expect(parseReviewCheck(text)).not.toBeNull()
    expect(parseReviewCheck(text)).toBe(guardRunReads(text))
  })
})

describe('reviewCheckAt', () => {
  it('reads .claude/pipeline.yml at the commit through the raw contents API', () => {
    const calls: string[][] = []
    const gh = (args: string[]) => {
      calls.push(args)
      return { ok: true, out: cfg('ci:\n  review_check: true\n') }
    }
    expect(reviewCheckAt(gh, SHA)).toEqual({ on: true, known: true, detail: `ci.review_check is on at ${SHA.slice(0, 8)}` })
    expect(calls).toEqual([
      ['api', `repos/{owner}/{repo}/contents/.claude/pipeline.yml?ref=${SHA}`, '-H', 'Accept: application/vnd.github.raw'],
    ])
  })
  it('an off policy is known and off', () => {
    const r = reviewCheckAt(() => ({ ok: true, out: cfg('ci:\n  guard_checks: true\n') }), SHA)
    expect(r.known).toBe(true)
    expect(r.on).toBe(false)
  })
  it('a failed gh call is not known', () => {
    const r = reviewCheckAt(() => ({ ok: false, out: '', err: 'HTTP 404: Not Found' }), SHA)
    expect(r.known).toBe(false)
    expect(r.detail).toContain('HTTP 404')
  })
  it('a gh that throws is not known', () => {
    const r = reviewCheckAt(() => {
      throw new Error('spawn ENOENT')
    }, SHA)
    expect(r.known).toBe(false)
    expect(r.detail).toContain('ENOENT')
  })
  it('a file with no readable switch is not known', () => {
    expect(reviewCheckAt(() => ({ ok: true, out: 'nothing: here\n' }), SHA).known).toBe(false)
    expect(reviewCheckAt(() => ({ ok: true, out: cfg('ci:\n  review_check: perhaps\n') }), SHA).known).toBe(false)
  })
  it('no commit sha is not known and does not call gh', () => {
    let called = false
    const r = reviewCheckAt(() => {
      called = true
      return { ok: true, out: '' }
    }, '')
    expect(r.known).toBe(false)
    expect(called).toBe(false)
  })
})
