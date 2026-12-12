// scripts/lib/ci-allowance-summary.mjs — plain-English job summary for the backup workflow (ci-allowance.yml).
// Pure Node, no npm packages (scripts/ is checked out on its own there). Input: the one JSON line
// `ci-allowance.mjs --json` prints (or null when it printed nothing) and the tool's exit code. Output: Markdown for
// $GITHUB_STEP_SUMMARY. Never prints anything but fields of that result: the token is never in it.

const ACTIONS = {
  none: 'Nothing to do',
  'switch-to-ubicloud': 'Move runner groups found on GitHub-hosted back to Ubicloud',
  'close-warning': 'Close the "Ubicloud app not connected" warning',
  'blocked-not-connected': 'Could not move groups back to Ubicloud (the app is not connected)',
  'ubicloud-unreachable': 'CI is on Ubicloud but the app no longer counts as connected',
}
const usd = (n) => (n === null || n === undefined ? 'unknown' : `$${n}`)
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()
// Where to look after a run that may have stopped part-way (the failure path of ci-allowance-run.mjs returns applied:false
// even when some CI_RUNNER_* variables or issues are already written).
const INSPECT = 'Inspect the repository variables CI_RUNNER_* (Settings, Secrets and variables, Actions) and the open `ci-allowance:credit` / `ci-allowance:warning` issues; the next run retries, and the steps are in .github/workflows/README.md ("CI allowance", "GitHub-side backup").'
const CREDIT = { 'warn-credit': 'warn', 'refresh-credit': 'refresh', 'close-credit': 'close', none: 'none' }

// Why the check did not run, by the failure kind the environment check reports (scripts/lib/ci-allowance-env.mjs KINDS). Unknown: name every cause.
const CHECK_NOT_RUN = {
  token: 'The environment check showed that GitHub **refused the `CI_ALLOWANCE_TOKEN` token** (HTTP 401): it is expired or revoked. Rotate it (.github/workflows/README.md, CI allowance, "Rotation").',
  access: 'The environment check showed that the token **cannot see this repository or the `ci-allowance` environment** (wrong account, missing repo scope, or SSO not authorised). See .github/workflows/README.md, CI allowance, "Credential".',
  unreadable: 'The environment check got **no answer from GitHub** (network trouble or a timed-out call). The next scheduled run retries.',
  busy: 'The environment check got **a server error or a rate-limit answer from GitHub** (HTTP 5xx, 429, or a 403 for an exhausted rate limit; the token\'s hourly budget is shared with the Mac and every local session). Nothing is known to be wrong with the token or the environment. The next scheduled run retries.',
  environment: 'The environment check found the **`ci-allowance` environment or the secret placement wrong** (not limited to the branch main, or the secret also at repository or organisation level). Open the failed step above; see .github/workflows/README.md, CI allowance, "Credential".',
  unknown: 'Open the failed step above. Either the token was refused (expired or revoked: rotate it, README "Rotation"), or the `ci-allowance` environment or the secret placement is wrong (not limited to the branch main; see README "Credential"), or the checkout or Node setup failed.',
}

/**
 * @param {object|null} result parsed --json output, or null when the tool printed none
 * @param {{ exitCode?: number|string|null, apply?: boolean|null, checkRan?: boolean|null, toolStarted?: boolean|null, envCheckKind?: string|null }} [ctx] checkRan false: the check step never started (an earlier step failed); toolStarted false: the step stopped before it called the tool (empty token); envCheckKind: why the environment check failed (token | access | unreadable | busy | environment), empty when it did not fail
 */
export function summaryMarkdown(result, { exitCode = null, apply = null, checkRan = null, toolStarted = null, envCheckKind = null } = {}) {
  const code = exitCode === null || exitCode === '' ? null : Number(exitCode)
  const lines = ['## CI allowance check (backup)', '']
  if (checkRan === false) {
    lines.push(`**The allowance check did not run**, because an earlier step of the job failed. Nothing was changed by this run: the tool never started. ${CHECK_NOT_RUN[envCheckKind] ?? CHECK_NOT_RUN.unknown}`)
    return `${lines.join('\n')}\n`
  }
  if (toolStarted === false) {
    lines.push('**The check stopped before the tool started** (the `CI_ALLOWANCE_TOKEN` secret is empty). Nothing was changed by this run: the tool never started. Add the secret to the `ci-allowance` environment (see .github/workflows/README.md, CI allowance, "Credential").')
    return `${lines.join('\n')}\n`
  }
  if (!result || typeof result !== 'object') {
    lines.push(`**The check did not produce a result** (exit code ${code ?? 'unknown'}). Open the step log above for the reason; a missing or expired \`CI_ALLOWANCE_TOKEN\` is the usual cause (see .github/workflows/README.md).`)
    if (apply === false) lines.push('', 'This was a dry run, which does not write anything.')
    else lines.push('', `**This summary cannot prove that nothing was changed:** the tool prints its result only when it finishes, so a run that was stopped part-way (for example by the time limit) leaves no record. ${INSPECT}`)
    return `${lines.join('\n')}\n`
  }
  const failed = (code !== null && code !== 0) || result.ok === false
  lines.push(failed
    ? '**This run FAILED.** GitHub marks the run red and emails about it.'
    : '**This run finished normally.**')
  lines.push('')
  const s = result.standby
  const what = ACTIONS[result.action] ?? String(result.action)
  lines.push(`- **What the figures say:** ${what}`)
  if (result.creditAction) lines.push(`- **Credit:** ${CREDIT[result.creditAction] ?? String(result.creditAction)}${result.creditIssue ? ` (#${result.creditIssue})` : ''}`)
  if (result.cashUsd !== null && result.cashUsd !== undefined) lines.push(`- **Billed beyond the credit:** ${usd(result.cashUsd)}`)
  if (Array.isArray(result.retired) && result.retired.length) lines.push(`- **Retired old issue(s):** ${result.retired.map((n) => `#${n}`).join(', ')}`)
  if (s) {
    if (s.fresh) lines.push(`- **Backup state:** stood by. The Mac's last successful check was ${s.ageMin} minutes ago (the limit is ${s.thresholdMin}), so this run changed nothing.`)
    else lines.push(`- **Backup state:** the Mac's check has gone quiet (${oneLine(s.reason)}), so this run ${apply === false ? 'would act (it is a dry run, so it did not)' : 'acted as the backup'}.`)
  } else {
    lines.push(failed
      ? "- **Backup state:** unknown. The check failed before it read the Mac's last check time."
      : '- **Backup state:** not a standby run.')
  }
  if (result.applied) lines.push('- **Changes made:** yes')
  else if (failed && result.phase === 'lookup') lines.push('- **Changes made:** none (the check failed before it changed anything)')
  else if (failed && apply !== false) lines.push(`- **Changes made:** **unknown, possibly part of them.** The run failed while it may have been changing things, so some of the changes may already be done. ${INSPECT}`)
  else lines.push('- **Changes made:** none')
  lines.push(`- **Allowance used:** ${usd(result.usedUsd)} of ${usd(result.includedUsd)}${result.pct === null || result.pct === undefined ? '' : ` (${result.pct}%)`}`)
  // Billed cash with counted usage under the credit: "GitHub does not bill them" and a projection would contradict the bill.
  const billedUncounted = Number(result.cashUsd) > 0 && Number(result.usedUsd) < Number(result.includedUsd)
  if (Array.isArray(result.excludedRepos) && result.excludedRepos.length) lines.push(`- **Public repos left out of the figures:** ${result.excludedRepos.map(oneLine).join(', ')} (${usd(result.excludedUsd)}${billedUncounted ? '' : '; GitHub does not bill them'})`)
  if (Array.isArray(result.unknownRepos) && result.unknownRepos.length) lines.push(`- **Visibility unknown (counted as private):** ${result.unknownRepos.map(oneLine).join(', ')}`)
  lines.push(`- **Spending per active day:** ${usd(result.perDayUsd)}`)
  // A public repo left out is only a possible cause (nothing shows it was private earlier); otherwise there is no candidate at all.
  const uncountedWhy = Number(result.excludedUsd) > 0 ? 'a repo that is public now may have been private earlier this month, which is not visible in these figures: check the billing page' : 'counted usage is under the credit and the cause is not visible in these figures: check the billing page'
  lines.push(`- **Projected exhaustion:** ${billedUncounted ? `already billed beyond the credit this month (${uncountedWhy})` : result.projectedExhaustion ?? 'not this month'}`)
  lines.push(`- **Ubicloud app connected:** ${result.ubicloudConnected === null || result.ubicloudConnected === undefined ? 'unknown' : result.ubicloudConnected ? 'yes' : 'NO'}`)
  if (result.held) lines.push(`- **Hold:** ${oneLine(result.held)}`)
  if (result.issue) lines.push(`- **Issue:** #${result.issue}`)
  if (result.heartbeat) lines.push(`- **Check time recorded:** ${result.heartbeat}`)
  if (result.notify) lines.push('', `**Notice:** ${oneLine(result.notify)}`)
  return `${lines.join('\n')}\n`
}
