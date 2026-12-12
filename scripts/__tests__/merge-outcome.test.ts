// `npm run merge` told us three times that a merge had been "refused by
// GitHub" when it had in fact already landed (#1168, #1169, #1164). Each time
// the real failure was `gh`'s LOCAL cleanup — checking out `main` while another
// worktree holds it — long after the server-side squash succeeded.
//
// These tests pin the rule that replaced that guess: the PR's own state decides,
// and an unreadable state is reported as unknown rather than as either outcome.
import { describe, it, expect } from 'vitest'
import { classifyMergeOutcome } from '../lib/merge-outcome.mjs'

const CLEANUP_ERR =
  "failed to run git: fatal: 'main' is already checked out at " +
  "'/Users/x/Claude/eaglewatch/.worktrees/ci-stats-viewer-scope'"

describe('classifyMergeOutcome', () => {
  it('reports a clean merge when gh exits zero, without needing a state read', () => {
    expect(
      classifyMergeOutcome({ mergeOk: true, mergeDetail: '', prState: null }),
    ).toEqual({ verdict: 'merged', mergeCommit: null, cleanupWarning: '' })
  })

  // The bug, in one test: gh failed, but the PR is MERGED.
  it('reports merged — not refused — when gh failed but the PR is MERGED', () => {
    const outcome = classifyMergeOutcome({
      mergeOk: false,
      mergeDetail: CLEANUP_ERR,
      prState: 'MERGED',
      mergeCommit: 'f572730d23bb65ce7dccbf9919fe1b8b402ff3ca',
    })
    expect(outcome.verdict).toBe('merged')
    expect(outcome.mergeCommit).toBe('f572730d23bb65ce7dccbf9919fe1b8b402ff3ca')
  })

  it('keeps the cleanup error as a warning so the leftover branch gets removed', () => {
    const outcome = classifyMergeOutcome({
      mergeOk: false,
      mergeDetail: CLEANUP_ERR,
      prState: 'MERGED',
    })
    expect(outcome.cleanupWarning).toBe(CLEANUP_ERR)
  })

  it('does not warn about cleanup when nothing failed', () => {
    expect(
      classifyMergeOutcome({ mergeOk: true, mergeDetail: '', prState: null }).cleanupWarning,
    ).toBe('')
  })

  it.each(['OPEN', 'CLOSED'])('reports a real refusal when the PR is still %s', (prState) => {
    const outcome = classifyMergeOutcome({
      mergeOk: false,
      mergeDetail: 'Pull request is not mergeable: the base branch policy prohibits the merge.',
      prState,
    })
    expect(outcome.verdict).toBe('refused')
    expect(outcome.mergeCommit).toBeNull()
  })

  // The dangerous middle case: gh failed AND we cannot tell what happened.
  // Guessing "refused" is the original bug; guessing "merged" is worse.
  it('reports unknown — never merged or refused — when the state cannot be read', () => {
    const outcome = classifyMergeOutcome({
      mergeOk: false,
      mergeDetail: CLEANUP_ERR,
      prState: null,
    })
    expect(outcome.verdict).toBe('unknown')
    expect(outcome.mergeCommit).toBeNull()
  })

  it('treats an empty-string state as unreadable rather than as a refusal', () => {
    expect(
      classifyMergeOutcome({ mergeOk: false, mergeDetail: CLEANUP_ERR, prState: '' }).verdict,
    ).toBe('unknown')
  })

  // The exit code was 0 on #1168 and 2 on #1164 for the SAME failure, which is
  // why it is not an input here at all. This asserts that absence: the verdict
  // is decided by prState alone.
  it('decides on PR state alone — identical inputs give identical verdicts', () => {
    const base = { mergeOk: false as const, mergeDetail: CLEANUP_ERR }
    expect(classifyMergeOutcome({ ...base, prState: 'MERGED' }).verdict).toBe('merged')
    expect(classifyMergeOutcome({ ...base, prState: 'OPEN' }).verdict).toBe('refused')
  })
})
