// Is the Cross-model review obligation in force on the base branch? Read from GitHub, not the local switch.
//
// The `Cross-model review` commit status is posted only by pipeline-guards.yml, which runs from the
// BASE branch and reads `ci.review_check` in .claude/pipeline.yml there (pull_request_target never runs
// the PR's own copy). So whether a PR owes the status is decided by main at merge time. The merge gate
// and the post-merge audit used to read the local REVIEW_CHECK constant (scripts/lib/expected-checks.mjs)
// instead, which broke on exactly the PRs where the two differ:
//   - the PR that turns the switch on: local on, main off -> the gate demanded a status no guard run
//     could post, so `npm run merge` could never pass;
//   - the audit of that PR (or of any PR merged before activation) after the switch landed: local on, so
//     it called every earlier merge a bypass.
// Both now ask GitHub for the policy of the commit that actually governed the merge. A policy that cannot
// be read is `known: false`: the gate fails closed (owed), the audit says unaudited. Neither guesses.

import { parseYaml } from '../pipeline/lib/yaml.mjs'
import { validateConfig } from '../pipeline/lib/config.mjs'

/**
 * `ci.review_check` from the text of .claude/pipeline.yml: true / false, or null when the text does not parse or
 * fails validation (so the caller must not guess). Parsed exactly as pipeline-guards.yml parses it
 * (scripts/pipeline/lib/config.mjs#loadConfig: parseYaml, then validateConfig), so the gate and the guard run can never
 * read the same file differently - a hand-rolled reader once took an unindented comment inside `ci:` as the end of the
 * block and read an ON switch as off. A key that is absent is false (validateConfig's default).
 * @param {string} ymlText
 * @returns {boolean | null}
 */
export function parseReviewCheck(ymlText) {
  let parsed
  try {
    parsed = parseYaml(String(ymlText ?? ''))
  } catch {
    return null
  }
  const result = validateConfig(parsed)
  if (!result.ok) return null
  const value = result.config?.ci?.review_check
  return typeof value === 'boolean' ? value : null
}

/**
 * The review-check policy of `.claude/pipeline.yml` at commit `sha`.
 * @param {(args: string[]) => { ok: boolean, out?: string, err?: string }} gh  never throws on a failed call
 * @param {string} sha
 * @returns {{ on: boolean, known: boolean, detail: string }}  `on` is meaningful only when `known`
 */
export function reviewCheckAt(gh, sha) {
  if (!/^[0-9a-f]{40}$/i.test(String(sha ?? ''))) {
    return { on: false, known: false, detail: `no commit to read .claude/pipeline.yml at (${String(sha)})` }
  }
  let res
  try {
    res = gh(['api', `repos/{owner}/{repo}/contents/.claude/pipeline.yml?ref=${sha}`, '-H', 'Accept: application/vnd.github.raw'])
  } catch (e) {
    return { on: false, known: false, detail: `reading .claude/pipeline.yml at ${sha.slice(0, 8)} threw: ${e instanceof Error ? e.message : String(e)}` }
  }
  if (!res?.ok) {
    const why = String(res?.err ?? '').trim().slice(0, 300) || 'gh exited non-zero with no message'
    return { on: false, known: false, detail: `could not read .claude/pipeline.yml at ${sha.slice(0, 8)}: ${why}` }
  }
  const parsed = parseReviewCheck(res.out ?? '')
  if (parsed === null) {
    return { on: false, known: false, detail: `.claude/pipeline.yml at ${sha.slice(0, 8)} has no readable ci.review_check` }
  }
  return { on: parsed, known: true, detail: `ci.review_check is ${parsed ? 'on' : 'off'} at ${sha.slice(0, 8)}` }
}
