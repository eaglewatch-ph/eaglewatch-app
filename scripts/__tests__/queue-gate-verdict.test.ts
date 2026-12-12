// The verdict of `Queue gate` (scripts/queue-gate-verdict.mjs): job rules, the tested sha, failed non-required checks on the
// members' heads (the SAME predicates `npm run merge` uses), and the stop conditions re-read at the end of the group run.
import { describe, expect, it } from 'vitest'
import { ADVISORY_CHECKS } from '../lib/expected-checks.mjs'
import { classifyMembers, memberAdvisories, memberFailures, queueGateVerdict, queueTipMatches, readQueueTips, settleOnce, stopConditions } from '../queue-gate-verdict.mjs'

const Q = 'q'.repeat(40)
const row = (name: string, bucket: string, link = '') => ({ name, bucket, state: bucket.toUpperCase(), link })
const owed = (...jobs: string[]) => Object.fromEntries(['replay', 'embed', 'webkit', 'e2e'].map((j) => [j, String(jobs.includes(j))]))
// toJSON(needs) for a decide result + per-job results; an owed job that succeeded reports the tested sha.
const needs = (o: string[], results: Record<string, string> = {}, tested: Record<string, string> = {}, decide = 'success') => ({
  decide: { result: decide, outputs: owed(...o) },
  ...Object.fromEntries(
    ['replay', 'embed', 'webkit', 'e2e'].map((j) => [
      j,
      o.includes(j) ? { result: results[j] ?? 'success', outputs: { tested_sha: tested[j] ?? Q } } : { result: results[j] ?? 'skipped', outputs: {} },
    ]),
  ),
})
const base = { memberFailures: [], stops: [], headSha: Q }

describe('queueGateVerdict — job rules', () => {
  it('pull_request ⇒ ok', () => {
    expect(queueGateVerdict({ mode: 'pull_request', needs: {} }).ok).toBe(true)
    expect(queueGateVerdict({ mode: 'pull_request', needs: { decide: { result: 'skipped' } } }).ok).toBe(true)
  })

  it('merge_group: all owed success, rest skipped ⇒ ok', () => {
    expect(queueGateVerdict({ mode: 'merge_group', needs: needs(['replay', 'webkit']), ...base })).toMatchObject({ ok: true, reasons: [] })
    expect(queueGateVerdict({ mode: 'merge_group', needs: needs([]), ...base }).ok).toBe(true)
  })

  it('merge_group: decide failed ⇒ fail', () => {
    const v = queueGateVerdict({ mode: 'merge_group', needs: needs([], {}, {}, 'failure'), ...base })
    expect(v.ok).toBe(false)
    expect(v.reasons.join('\n')).toMatch(/decide ended failure/)
  })

  it('merge_group: an owed replay that was skipped ⇒ fail naming replay', () => {
    const v = queueGateVerdict({ mode: 'merge_group', needs: needs(['replay'], { replay: 'skipped' }), ...base })
    expect(v.ok).toBe(false)
    expect(v.reasons).toEqual(['replay is owed but ended skipped'])
  })

  it('merge_group: an owed job that failed or was cancelled ⇒ fail; a missing job ⇒ fail', () => {
    expect(queueGateVerdict({ mode: 'merge_group', needs: needs(['embed'], { embed: 'failure' }), ...base }).reasons).toEqual(['embed is owed but ended failure'])
    expect(queueGateVerdict({ mode: 'merge_group', needs: needs(['e2e'], { e2e: 'cancelled' }), ...base }).ok).toBe(false)
    const n: any = needs(['webkit'])
    delete n.webkit
    expect(queueGateVerdict({ mode: 'merge_group', needs: n, ...base }).reasons).toEqual(['webkit is owed but ended missing'])
  })

  it('merge_group: a job that ran although not owed ⇒ fail', () => {
    const v = queueGateVerdict({ mode: 'merge_group', needs: needs([], { e2e: 'success' }), ...base })
    expect(v.reasons).toEqual(['e2e is not owed but ended success, not skipped'])
  })

  it('merge_group: a callee reports tested_sha ≠ merge_group.head_sha ⇒ fail', () => {
    const other = 'o'.repeat(40)
    const v = queueGateVerdict({ mode: 'merge_group', needs: needs(['replay', 'embed'], {}, { replay: other }), ...base })
    expect(v.ok).toBe(false)
    expect(v.reasons).toEqual([`replay tested ${other.slice(0, 12)}, not ${Q.slice(0, 12)}`])
    // no tested_sha at all is a mismatch, not a pass
    const n: any = needs(['replay'])
    delete n.replay.outputs.tested_sha
    expect(queueGateVerdict({ mode: 'merge_group', needs: n, ...base }).ok).toBe(false)
    // and without an expected sha there is nothing to compare with
    expect(queueGateVerdict({ mode: 'merge_group', needs: needs(['replay']), ...base, headSha: '' }).ok).toBe(false)
  })

  it('an unknown mode fails', () => {
    // @ts-expect-error — not a mode
    expect(queueGateVerdict({ mode: 'workflow_dispatch', needs: needs([]), ...base }).ok).toBe(false)
  })
})

describe('memberFailures — the same predicates as `npm run merge`', () => {
  it('member head has a failed check GitHub does not require ⇒ fail naming the PR and check', () => {
    const f = memberFailures({ members: [{ pr: 12, head: 'h'.repeat(40), checks: [row('Some optional job', 'fail', 'https://x/1'), row('Static guards', 'pass')] }] })
    expect(f).toHaveLength(1)
    expect(f[0].pr).toBe(12)
    expect(f[0].reasons.join()).toContain('"Some optional job" failed')
    const v = queueGateVerdict({ mode: 'merge_group', needs: needs([]), ...base, memberFailures: f })
    expect(v.ok).toBe(false)
    expect(v.reasons[0]).toMatch(/^#12: check "Some optional job" failed/)
  })

  it('member head has a cancelled check ⇒ fail', () => {
    const f = memberFailures({ members: [{ pr: 3, checks: [row('E2E (Playwright)', 'cancel')] }] })
    expect(f[0].reasons.join()).toContain('was cancelled')
    expect(queueGateVerdict({ mode: 'merge_group', needs: needs([]), ...base, memberFailures: f }).ok).toBe(false)
  })

  it('member head has a failed ADVISORY check ⇒ ok, listed as advisory', () => {
    const [advisoryName] = [...ADVISORY_CHECKS.keys()]
    const members = [{ pr: 5, checks: [row(advisoryName, 'fail'), row('Static guards', 'pass'), row('Vercel', 'pending')] }]
    const f = memberFailures({ members })
    expect(f).toEqual([])
    const adv = memberAdvisories({ members })
    expect(adv).toHaveLength(1)
    expect(adv[0]).toMatchObject({ pr: 5, name: advisoryName })
    const v = queueGateVerdict({ mode: 'merge_group', needs: needs([]), ...base, memberFailures: f, advisory: adv })
    expect(v.ok).toBe(true)
    expect(v.notes.join()).toContain(`#5 "${advisoryName}" failed`)
  })

  it('member checks unreadable ⇒ fail', () => {
    const f = memberFailures({ members: [{ pr: 9, head: 'h'.repeat(40), checks: null }] })
    expect(f).toEqual([{ pr: 9, reasons: [expect.stringContaining('could not be read')] }])
    expect(queueGateVerdict({ mode: 'merge_group', needs: needs([]), ...base, memberFailures: f }).ok).toBe(false)
  })

  it('members unreadable altogether (no failures list, or no stops list) ⇒ fail on merge_group', () => {
    expect(queueGateVerdict({ mode: 'merge_group', needs: needs([]), headSha: Q, stops: [] }).ok).toBe(false)
    expect(queueGateVerdict({ mode: 'merge_group', needs: needs([]), headSha: Q, memberFailures: null, stops: [] }).ok).toBe(false)
    expect(queueGateVerdict({ mode: 'merge_group', needs: needs([]), headSha: Q, memberFailures: [] }).ok).toBe(false)
  })

  it('a clean member list is ok', () => {
    expect(memberFailures({ members: [{ pr: 1, checks: [row('Static guards', 'pass'), row('Replay from zero', 'skipping')] }] })).toEqual([])
  })
})

describe('queueGateVerdict — acceptance', () => {
  it('members [] ⇒ job rules only, verdict says "acceptance: no members"', () => {
    const v = queueGateVerdict({ mode: 'acceptance', needs: needs(['replay', 'embed', 'webkit']), headSha: Q, memberCount: 0 })
    expect(v).toMatchObject({ ok: true, reasons: [] })
    expect(v.notes).toContain('acceptance: no members')
    // the job rules still bite
    expect(queueGateVerdict({ mode: 'acceptance', needs: needs(['replay'], { replay: 'failure' }), headSha: Q, memberCount: 0 }).ok).toBe(false)
  })

  it('members given ⇒ the member rules apply like merge_group', () => {
    expect(queueGateVerdict({ mode: 'acceptance', needs: needs([]), headSha: Q, memberCount: 1 }).ok).toBe(false)
    expect(queueGateVerdict({ mode: 'acceptance', needs: needs([]), headSha: Q, memberCount: 1, memberFailures: [], stops: [] }).ok).toBe(true)
  })
})

describe('stop conditions re-read at the end of the run (F6)', () => {
  it('merge_group: a member gained needs-human / a pause issue opened during the run ⇒ fail naming it', () => {
    const stops = stopConditions({
      members: [{ pr: 7, labels: ['needs-human', 'x'] }, { pr: 8, labels: [] }],
      issues: { 'pipeline-pause': [31], 'pipeline-rollback': [] },
    })
    expect(stops).toEqual(['#7 has the needs-human label', 'pipeline-pause issue #31 is open'])
    const v = queueGateVerdict({ mode: 'merge_group', needs: needs([]), headSha: Q, memberFailures: [], stops })
    expect(v.ok).toBe(false)
    expect(v.reasons).toEqual(stops)
  })

  it('pipeline-blocked and an open pipeline-rollback issue are stops too; labels compare case-insensitively', () => {
    expect(stopConditions({ members: [{ pr: 1, labels: ['Pipeline-Blocked'] }], issues: { 'pipeline-pause': [], 'pipeline-rollback': [4, 5] } })).toEqual([
      '#1 has the pipeline-blocked label',
      'pipeline-rollback issue #4, #5 is open',
    ])
  })

  it('nothing set ⇒ no stops; unreadable labels or issues ⇒ a stop (a condition we cannot see may be set)', () => {
    expect(stopConditions({ members: [{ pr: 1, labels: ['run-e2e'] }], issues: { 'pipeline-pause': [], 'pipeline-rollback': [] } })).toEqual([])
    const unreadable = stopConditions({ members: [{ pr: 1, labels: null }], issues: { 'pipeline-pause': null, 'pipeline-rollback': [] } })
    expect(unreadable).toHaveLength(2)
    expect(unreadable.join()).toMatch(/could not be read/)
  })
})

// ── R1-B1 + R1-F1: live members need verified guards; a predecessor that merged at its own queue commit is settled ─────────
const sha = (c: string) => c.repeat(40)
const G = (name: string, bucket = 'pass') => row(name, bucket)
const guardsOk = () => [G('Test integrity'), G('Hard-stop scan'), G('Static guards')]
const entry = (pr: number, commit: string | null, head = sha('h')) => ({ id: `E${pr}`, state: 'QUEUED', headCommit: commit, baseCommit: null, pr, head, prBase: 'main' })
const member = (pr: number, commit: string, head = sha('h')) => ({ pr, head, commit })

describe('memberFailures — a live member must carry verified guard statuses (R1-B1)', () => {
  const live = (checks: any, warnings: string[] = []) => ({ pr: 20, head: sha('h'), state: 'live' as const, checks, warnings })

  it('all guards verified success ⇒ ok', () => {
    expect(memberFailures({ members: [live(guardsOk())] })).toEqual([])
  })

  it('a guard status dropped for failing provenance (red guard hidden) ⇒ fail, naming the guard', () => {
    const warnings = ['ignored the "Hard-stop scan" status (failure), and so every older one: run 5: could not read the run']
    const f = memberFailures({ members: [live([G('Test integrity'), G('Static guards')], warnings)] })
    expect(f).toHaveLength(1)
    expect(f[0].pr).toBe(20)
    expect(f[0].reasons.join('\n')).toContain('Hard-stop scan')
  })

  it('a dropped Cross-model review status (not an always-owed guard) ⇒ fail too', () => {
    const warnings = ['ignored the "Cross-model review" status (success), and so every older one: run 5: nope']
    const f = memberFailures({ members: [live(guardsOk(), warnings)] })
    expect(f[0].reasons.join('\n')).toContain('Cross-model review')
  })

  it('a guard still pending (label-triggered re-run) ⇒ fail', () => {
    const f = memberFailures({ members: [live([G('Test integrity', 'pending'), G('Hard-stop scan'), G('Static guards')])] })
    expect(f[0].reasons.join('\n')).toMatch(/Test integrity.*(pending|PENDING)/)
    const review = memberFailures({ members: [live([...guardsOk(), G('Cross-model review', 'pending')])] })
    expect(review[0].reasons.join('\n')).toContain('Cross-model review')
  })

  it('a guard that never reported ⇒ fail', () => {
    const f = memberFailures({ members: [live([G('Static guards')])] })
    expect(f[0].reasons.join('\n')).toContain('Test integrity')
  })

  it('a settled member is not judged; a failed member carries its reason', () => {
    expect(memberFailures({ members: [{ pr: 1, head: sha('a'), state: 'settled' as const, checks: null }] })).toEqual([])
    expect(memberFailures({ members: [{ pr: 2, head: sha('a'), state: 'failed' as const, why: 'it left the queue', checks: null }] })).toEqual([{ pr: 2, reasons: ['it left the queue'] }])
  })
})

describe('classifyMembers — live / settled / failed (R1-F1)', () => {
  const qa = sha('a')
  const qb = sha('b')
  const prs = (m: Record<number, any>) => (pr: number) => {
    if (!(pr in m)) throw new Error('404')
    return m[pr]
  }
  const run = (over: any = {}) =>
    classifyMembers({
      members: [member(1, qa, sha('1')), member(2, qb, sha('2'))],
      entries: [entry(2, qb, sha('2'))],
      headSha: qb,
      readPr: prs({ 1: { merged: true, mergeCommit: qa } }),
      onDefaultBranch: () => true,
      ...over,
    })

  it('stacked: A merged at its own queue commit (on main) during B’s run, B live ⇒ A settled, B live, gate ok', () => {
    const got = run()
    expect(got.map((m: any) => [m.pr, m.state])).toEqual([[1, 'settled'], [2, 'live']])
    const withChecks = got.map((m: any) => (m.state === 'live' ? { ...m, checks: guardsOk(), warnings: [] } : m))
    const f = memberFailures({ members: withChecks })
    expect(f).toEqual([])
    expect(queueGateVerdict({ mode: 'merge_group', needs: needs([]), ...base, memberFailures: f }).ok).toBe(true)
  })

  it('a predecessor merged at ANOTHER commit ⇒ failed', () => {
    const got = run({ readPr: prs({ 1: { merged: true, mergeCommit: sha('z') } }) })
    expect(got[0]).toMatchObject({ pr: 1, state: 'failed' })
    expect(got[0].why).toMatch(/#1/)
  })

  it('a predecessor removed without merging, or one that is open, ⇒ failed; an unreadable PR ⇒ failed', () => {
    expect(run({ readPr: prs({ 1: { merged: false, mergeCommit: null } }) })[0].state).toBe('failed')
    expect(run({ readPr: prs({}) })[0].state).toBe('failed')
  })

  it('merged at its own commit but that commit is not on the default branch ⇒ failed', () => {
    expect(run({ onDefaultBranch: () => false })[0].state).toBe('failed')
  })

  it('the top member (the queue commit under test) that left the queue ⇒ failed, even if its PR merged at that commit', () => {
    const got = run({ entries: [], readPr: prs({ 1: { merged: true, mergeCommit: qa }, 2: { merged: true, mergeCommit: qb } }) })
    expect(got[1]).toMatchObject({ pr: 2, state: 'failed' })
  })

  it('a member re-queued under another commit ⇒ failed', () => {
    const got = run({ entries: [entry(2, sha('c'), sha('2'))] })
    expect(got[1]).toMatchObject({ pr: 2, state: 'failed' })
  })

  // eaglewatch#1771: the poster's memberStanding settles a predecessor merged at its own queue commit, listed or not.
  describe('a predecessor still LISTED in the queue (eaglewatch#1771)', () => {
    const listed = (over: any = {}) =>
      run({ entries: [entry(1, qa, sha('1')), entry(2, qb, sha('2'))], ...over })

    it('listed, not the top entry, merged at its own queue commit on the default branch ⇒ settled', () => {
      expect(listed().map((m: any) => [m.pr, m.state])).toEqual([[1, 'settled'], [2, 'live']])
    })

    it('listed, merged at ANOTHER commit ⇒ live (the full guard check stands)', () => {
      expect(listed({ readPr: prs({ 1: { merged: true, mergeCommit: sha('z') } }) })[0].state).toBe('live')
    })

    it('listed, merged at its own commit but that commit is not on the default branch ⇒ live', () => {
      expect(listed({ onDefaultBranch: () => false })[0].state).toBe('live')
    })

    it('listed, not merged ⇒ live', () => {
      expect(listed({ readPr: prs({ 1: { merged: false, mergeCommit: null } }) })[0].state).toBe('live')
    })

    it('listed, its PR read throws ⇒ live (fails closed: the guard check stands)', () => {
      const got = listed({ readPr: prs({}) })
      expect(got[0].state).toBe('live')
      expect((got[0] as any).retry).toBeFalsy()
    })

    it('the listed TOP entry is never settled, even if its PR reads merged at its own queue commit', () => {
      const got = listed({ readPr: prs({ 1: { merged: true, mergeCommit: qa }, 2: { merged: true, mergeCommit: qb } }) })
      expect(got[1].state).toBe('live')
    })

    it('a listed member that changed in the queue is still failed, whatever its PR says', () => {
      expect(listed({ entries: [entry(1, sha('c'), sha('1')), entry(2, qb, sha('2'))] })[0].state).toBe('failed')
    })
  })

  it('the queue cannot be read ⇒ every member failed', () => {
    const got = run({ entries: null, entriesWhy: 'boom' })
    expect(got.map((m: any) => m.state)).toEqual(['failed', 'failed'])
    expect(got[0].why).toContain('boom')
  })
})

// ── eaglewatch#1770: one re-read before a stacked predecessor that merged mid-run fails the group ──────────────────────────
describe('settleOnce — re-read the queue and the PR once before failing a member (#1770)', () => {
  const qa = sha('a')
  const qb = sha('b')
  const settled = (pr: number, commit: string) => ({ pr, head: sha('h'), commit, state: 'settled' as const })
  const droppedWarning = ['ignored the "Hard-stop scan" status (success), and so every older one: run 5: not on this pull request']
  // A is live in the first snapshot but its guards cannot be verified (it merged between the queue read and the guard read).
  const liveUnverified = () => ({ ...member(1, qa, sha('1')), state: 'live' as const, checks: [G('Test integrity'), G('Static guards')], warnings: droppedWarning })
  const liveOk = () => ({ ...member(2, qb, sha('2')), state: 'live' as const, checks: guardsOk(), warnings: [] as string[] })
  const topLive = () => ({ ...member(2, qb, sha('2')), state: 'live' as const })
  const goneNotMerged = () => ({ ...member(1, qa, sha('1')), state: 'failed' as const, why: '#1: it left the queue without merging its own queue commit', retry: true })
  const counted = (result: () => any[]) => {
    let calls = 0
    return {
      reclassify: () => {
        calls += 1
        return result()
      },
      calls: () => calls,
    }
  }
  const failuresOf = (r: { members: any[] }) => memberFailures({ members: r.members })

  it('a live member with unverifiable guards that the re-read shows merged at its own queue commit ⇒ settled, no failure', () => {
    const r = counted(() => [settled(1, qa), topLive()])
    const got = settleOnce({ members: [liveUnverified(), liveOk()], reclassify: r.reclassify })
    expect(got.members.map((m: any) => [m.pr, m.state])).toEqual([[1, 'settled'], [2, 'live']])
    expect(failuresOf(got)).toEqual([])
    expect(got.reread).toBe(true)
    expect(r.calls()).toBe(1)
  })

  it('a gone member not yet merged in the first read that the re-read shows merged at its own commit ⇒ settled', () => {
    const r = counted(() => [settled(1, qa), topLive()])
    const got = settleOnce({ members: [goneNotMerged(), liveOk()], reclassify: r.reclassify })
    expect(got.members[0].state).toBe('settled')
    expect(failuresOf(got)).toEqual([])
    expect(r.calls()).toBe(1)
  })

  it('the re-read still unverified (still live) ⇒ fails as before', () => {
    const r = counted(() => [{ ...member(1, qa, sha('1')), state: 'live' as const }, topLive()])
    const f = failuresOf(settleOnce({ members: [liveUnverified(), liveOk()], reclassify: r.reclassify }))
    expect(f).toHaveLength(1)
    expect(f[0].reasons.join('\n')).toContain('Hard-stop scan')
    expect(r.calls()).toBe(1)
  })

  it('the re-read says it is still not merged / merged at ANOTHER commit ⇒ fails as before', () => {
    const still = { ...member(1, qa, sha('1')), state: 'failed' as const, why: '#1: it left the queue without merging its own queue commit' }
    const r = counted(() => [still, topLive()])
    const f = failuresOf(settleOnce({ members: [goneNotMerged(), liveOk()], reclassify: r.reclassify }))
    expect(f).toEqual([{ pr: 1, reasons: ['#1: it left the queue without merging its own queue commit'] }])
    const r2 = counted(() => [still, topLive()])
    expect(failuresOf(settleOnce({ members: [liveUnverified(), liveOk()], reclassify: r2.reclassify }))).toHaveLength(1)
  })

  it('the re-read throws ⇒ fails closed with the first verdict', () => {
    const boom = () => {
      throw new Error('gh down')
    }
    const f = failuresOf(settleOnce({ members: [liveUnverified(), liveOk()], reclassify: boom }))
    expect(f).toHaveLength(1)
    expect(f[0].pr).toBe(1)
    expect(failuresOf(settleOnce({ members: [goneNotMerged(), liveOk()], reclassify: boom }))).toHaveLength(1)
  })

  it('a live re-read with good guards is not a pass: only “settled” replaces the first verdict', () => {
    const r = counted(() => [{ ...member(1, qa, sha('1')), state: 'live' as const, checks: guardsOk(), warnings: [] }, topLive()])
    expect(failuresOf(settleOnce({ members: [liveUnverified(), liveOk()], reclassify: r.reclassify }))).toHaveLength(1)
  })

  it('nothing to re-read when every member is fine; a non-retryable failure is not retried', () => {
    const r = counted(() => [])
    expect(failuresOf(settleOnce({ members: [settled(1, qa), liveOk()], reclassify: r.reclassify }))).toEqual([])
    const reQueued = { ...member(1, qa, sha('1')), state: 'failed' as const, why: '#1: it changed in the queue while the group ran' }
    expect(failuresOf(settleOnce({ members: [reQueued, liveOk()], reclassify: r.reclassify }))).toHaveLength(1)
    expect(r.calls()).toBe(0)
  })

  it('re-reads at most once however many members need it', () => {
    const r = counted(() => [settled(1, qa), settled(3, sha('c')), topLive()])
    const second = { ...liveUnverified(), pr: 3, commit: sha('c') }
    const got = settleOnce({ members: [liveUnverified(), second, liveOk()], reclassify: r.reclassify })
    expect(failuresOf(got)).toEqual([])
    expect(r.calls()).toBe(1)
  })

  it('first read: a listed predecessor with dropped guards; the re-read finds it merged at its own commit while STILL listed ⇒ settled (#1771)', () => {
    const entries = [entry(1, qa, sha('1')), entry(2, qb, sha('2'))]
    const members = [member(1, qa, sha('1')), member(2, qb, sha('2'))]
    let merged = false
    const classifyNow = () =>
      classifyMembers({
        members,
        entries,
        headSha: qb,
        readPr: (pr: number) => (pr === 1 && merged ? { merged: true, mergeCommit: qa } : { merged: false, mergeCommit: null }),
        onDefaultBranch: () => true,
      })
    const first = classifyNow().map((m: any) => (m.state === 'live' ? { ...m, checks: m.pr === 1 ? [G('Test integrity'), G('Static guards')] : guardsOk(), warnings: m.pr === 1 ? droppedWarning : [] } : m))
    expect(first[0].state).toBe('live')
    merged = true // A merges between the first classification and the re-read; its entry is still in the reply
    const got = settleOnce({ members: first, reclassify: classifyNow })
    expect(got.members.map((m: any) => [m.pr, m.state])).toEqual([[1, 'settled'], [2, 'live']])
    expect(failuresOf(got)).toEqual([])
  })

  it('classifyMembers marks only a not-yet-merged departure as retryable', () => {
    const base = { members: [member(1, qa, sha('1')), member(2, qb, sha('2'))], entries: [entry(2, qb, sha('2'))], headSha: qb, onDefaultBranch: () => true }
    expect((classifyMembers({ ...base, readPr: () => ({ merged: false, mergeCommit: null }) })[0] as any).retry).toBe(true)
    expect((classifyMembers({ ...base, readPr: () => ({ merged: true, mergeCommit: sha('z') }) })[0] as any).retry).toBeFalsy()
    expect(
      (classifyMembers({
        ...base,
        readPr: () => {
          throw new Error('404')
        },
      })[0] as any).retry,
    ).toBeFalsy()
  })
})

// ── R1-F2: the pull_request route must not put a green `Queue gate` on a merge-queue commit ───────────────────────────────
describe('queueGateVerdict — pull_request refuses a PR head that is a merge-queue commit (R1-F2)', () => {
  const head = sha('4')
  const ref = (name: string, at: string) => ({ ref: `refs/heads/gh-readonly-queue/main/${name}`, sha: at })

  it('queueTipMatches finds refs whose tip is the PR head', () => {
    expect(queueTipMatches([ref('pr-1-aaa', sha('1')), ref('pr-2-bbb', head)], head)).toEqual(['refs/heads/gh-readonly-queue/main/pr-2-bbb'])
    expect(queueTipMatches([ref('pr-1-aaa', sha('1'))], head)).toEqual([])
    expect(queueTipMatches([ref('pr-1-aaa', head.toUpperCase())], head)).toHaveLength(1)
  })

  it('a head that is the tip of a queue ref ⇒ fail "PR head is a merge-queue commit"', () => {
    const v = queueGateVerdict({ mode: 'pull_request', needs: {}, queueTips: ['refs/heads/gh-readonly-queue/main/pr-2-bbb'] })
    expect(v.ok).toBe(false)
    expect(v.reasons.join('\n')).toContain('PR head is a merge-queue commit')
  })

  it('no matching queue ref ⇒ ok', () => {
    expect(queueGateVerdict({ mode: 'pull_request', needs: {}, queueTips: [] }).ok).toBe(true)
  })

  it('the queue refs cannot be read ⇒ fail, telling the author to re-run', () => {
    const v = queueGateVerdict({ mode: 'pull_request', needs: {}, queueTips: null })
    expect(v.ok).toBe(false)
    expect(v.reasons.join('\n')).toMatch(/re-run/i)
  })
})

describe('readQueueTips — GET git/matching-refs/heads/gh-readonly-queue/ (paged)', () => {
  const ok = (out: string) => ({ ok: true, out, err: '' })
  it('reads every page as NDJSON and keeps ref + tip', () => {
    const calls: string[][] = []
    const runGh = (args: string[]) => {
      calls.push(args)
      return ok(`${JSON.stringify({ ref: 'refs/heads/gh-readonly-queue/main/pr-1-a', sha: sha('1') })}\n${JSON.stringify({ ref: 'refs/heads/gh-readonly-queue/main/pr-2-b', sha: sha('2') })}\n`)
    }
    expect(readQueueTips(runGh, 'o/r')).toEqual([
      { ref: 'refs/heads/gh-readonly-queue/main/pr-1-a', sha: sha('1') },
      { ref: 'refs/heads/gh-readonly-queue/main/pr-2-b', sha: sha('2') },
    ])
    expect(calls[0]).toContain('--paginate')
    expect(calls[0].join(' ')).toContain('repos/o/r/git/matching-refs/heads/gh-readonly-queue/')
  })
  it('no queue refs at all (empty reply) ⇒ []', () => {
    expect(readQueueTips(() => ok(''), 'o/r')).toEqual([])
  })
  it('a read error or an unparseable / malformed row ⇒ null (fail closed)', () => {
    expect(readQueueTips(() => ({ ok: false, out: '', err: 'HTTP 500' }), 'o/r')).toBeNull()
    expect(readQueueTips(() => ok('not json\n'), 'o/r')).toBeNull()
    expect(readQueueTips(() => ok(`${JSON.stringify({ ref: 'x' })}\n`), 'o/r')).toBeNull()
  })
})
