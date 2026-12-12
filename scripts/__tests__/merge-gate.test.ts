// The merge gate's LOOP, end to end, against a fake GitHub.
//
// merge-freshness.test.ts pins the verdicts; this file pins what the loop in
// scripts/lib/merge-gate.mjs DOES with them, because the cases that broke or
// nearly broke main only exist as sequences of GitHub responses:
//   - a status rollup that still shows the OLD head's green checks right after
//     `gh pr update-branch` (judging those would merge an untested head);
//   - an update-branch that `gh` reports as failed and that lands anyway;
//   - main moving again while we wait for the new checks.
//
// The fake is a tiny simulated GitHub, not a list of canned replies: the gate
// reads it through the same `gh` argv it sends the real CLI, time only moves
// when the gate sleeps, and scheduled events ("the new head's runs finish five
// minutes after the update") fire at a time, not after the Nth read. So the
// tests pin behaviour, not how many times the loop happens to poll.
import { describe, it, expect } from 'vitest'
import {
  execGh,
  runMergeGate,
  FAILED_UPDATE_READBACK_MS,
  MAX_BRANCH_UPDATES,
  MAX_HEAD_WAITS,
  UPDATE_SETTLE_MS,
} from '../lib/merge-gate.mjs'
import { REVIEW_CHECK, expectedFor } from '../lib/expected-checks.mjs'

const PR = 1300
// A pipeline.yml the guard run's own parser accepts (parseYaml + validateConfig), carrying main's ci.review_check.
const UNINDENTED_COMMENT_ON = 'version: 1\nproject: test\nverify:\n  full: x\n  quick: y\nci:\n  guard_checks: true\n# Review remains enabled\n  review_check: true\n'
const policyYml = (reviewCheck: boolean) => `version: 1\nproject: test\nverify:\n  full: x\n  quick: y\nci:\n  guard_checks: true\n  review_check: ${reviewCheck}\n`
const H1 = '1'.repeat(40) // the PR head when the gate starts
const H2 = '2'.repeat(40) // after the first update-branch (or a push)
const H3 = '3'.repeat(40) // after the second update-branch
const M1 = 'a'.repeat(40) // main when H1's checks ran
const M2 = 'b'.repeat(40) // main now
const M3 = 'c'.repeat(40)
const M4 = 'd'.repeat(40)

// scripts/** obliges exactly these two CHECK RUNS (expectedFor) — both must be bound
// and fresh. Since 2026-10-06 every PR also owes the pipeline-guards commit STATUSES
// below (the third, `Cross-model review`, only while REVIEW_CHECK is on: ci.review_check);
// the fake posts them green for any head unless a test says otherwise (`w.pipeline`),
// so the rest of this file keeps testing what it tests.
const REQUIRED = ['Static guards', 'Typecheck + Vitest']
const PIPELINE_STATUSES = ['Test integrity', 'Hard-stop scan', ...(REVIEW_CHECK ? ['Cross-model review'] : [])]
// What the genuine run's verdict artifact says about the review: `success` when the run posted the status, `off` when it did not.
const REVIEW_ARTIFACT_STATE = REVIEW_CHECK ? 'success' : 'off'

type Res = { ok: boolean; code: number; out: string; err?: string; message?: string }
type Bucket = 'pass' | 'fail' | 'pending' | 'skipping' | 'cancel'
type RollupEntry = { name: string; bucket: Bucket; jobId: number }
type Job = { head: string; log: string | null } // log null = unreadable
type HoldPr = { title: string; isDraft: boolean; labels: string[]; events: { id: number; created_at: string }[]; eventsUnreadable: boolean }
// A check run as the REST API (GET commits/<sha>/check-runs) returns it.
type ApiRun = {
  id: number
  name: string
  head_sha: string
  status: string
  conclusion: string | null
  started_at: string
  completed_at: string | null
  details_url: string
}
// A legacy commit status as GET commits/<sha>/statuses returns it.
type ApiStatus = {
  id: number
  context: string
  state: string
  created_at: string
  target_url: string
  creator?: { login: string }
  description?: string
}
// Each head's pipeline-guards run (a push starts a NEW run, so a head's statuses point at its own run),
// and the base-branch commit it "ran from".
const runIdFor = (sha: string) => 7000 + parseInt(sha.slice(0, 2), 16)
const runUrlFor = (sha: string) => `https://github.com/ianjamila/eaglewatch/actions/runs/${runIdFor(sha)}`
// The receipt a `labeled` run posts is a DIFFERENT run (its own id), created when the label was applied.
const receiptRunIdFor = (sha: string) => 8000 + parseInt(sha.slice(0, 2), 16)
const receiptRunUrlFor = (sha: string) => `https://github.com/ianjamila/eaglewatch/actions/runs/${receiptRunIdFor(sha)}`
// Every head a test world can reach: H1–H3 plus the one-digit heads the update-loop tests mint
// (`String(n).repeat(40)`), so a guard run can be looked up for whichever head the gate judges.
const KNOWN_HEADS = [H1, H2, H3, ...[...'0123456789abcdef'].map((c) => c.repeat(40))]
const isoAt = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z')
const PIPELINE_SRC = 'e'.repeat(40)
const BOT = { login: 'github-actions[bot]' }
const BASE_TIME = Date.parse('2026-09-30T08:00:00Z')
const STATUS_OF: Record<Bucket, [string, string | null]> = {
  pass: ['completed', 'success'],
  fail: ['completed', 'failure'],
  pending: ['in_progress', null],
  skipping: ['completed', 'skipped'],
  cancel: ['completed', 'cancelled'],
}

const ok = (out = ''): Res => ({ ok: true, code: 0, out })
const err = (message: string, code = 1): Res => ({ ok: false, code, out: '', err: message })
const checkoutLog = (head: string, base: string) =>
  [
    'Syncing repository: ianjamila/eaglewatch',
    `2026-09-30T02:41:46.3590838Z HEAD is now at f9640c9 Merge ${head} into ${base}`,
    'Run npm ci',
  ].join('\n')

class FakeGitHub {
  t = 0
  head = H1
  tip = M2
  isDraft = false
  // What `gh pr view` says about the branch; 'BEHIND' is GitHub's own answer, independent of the compare API.
  mergeStateStatus = 'CLEAN'
  // What `gh pr view` says GitHub thinks of the merge itself (conflicts).
  mergeable = 'MERGEABLE'
  rollup: RollupEntry[] = []
  jobs = new Map<number, Job>()
  // "head H contains main tip T" — what the compare API's behind_by === 0 means.
  contains = new Set<string>()
  compareFails = false
  // The files in main's tip commit, as GET git/trees serves them (rule 4b asks whether a directory is still there). null = not
  // scripted: a tree read then fails the test loudly. A tree's sha is "T:<dir>" (opaque to the gate); the root answers to the tip.
  tipFiles: string[] | null = null
  treesFail = false
  treesPatch: Record<string, unknown> | null = null // fields merged over every tree answer (e.g. { truncated: true }) or replaced by 'garbage'
  treeReads: string[] = []
  // What the PR changes and which guards that obliges, as `gh api --paginate pulls/<n>/files`
  // serves it (GitHub stops at 3000). The gate must not read `gh pr view --json files`: it lists 100.
  prFiles = ['scripts/some-script.mjs']
  // pulls/<n>/files' per-file `status` (default 'modified') and, for a rename, its `previous_filename`: keyed by filename.
  prFileStatus: Record<string, { status: string; previous_filename?: string }> = {}
  // false = the stub prints the plain JSON-string lines of the old read (no statuses).
  prFilesWithStatus = true
  required: string[] = REQUIRED
  // What main changed since a base, as GET compare/<base>...<tip> returns it. Keyed by base.
  mainCompare: Record<string, { status: string; files?: { filename: string; previous_filename?: string; status?: string }[] }> = {}
  calls: string[][] = []
  events: { at: number; fire: () => void }[] = []
  // Answers `gh pr update-branch`; the default lands at once as a new head.
  onUpdate: (w: FakeGitHub) => Res = () => ok()
  // Called on `gh pr ready`: schedule the ready_for_review runs here.
  onReady: (w: FakeGitHub) => void = () => {}
  onMerge: (w: FakeGitHub) => Res = () => ok(`✓ Squashed and merged pull request #${PR}`)
  mergeState: Res | null = null
  // The PR's remote head branch. The repo deletes it on merge itself
  // (delete_branch_on_merge), so by default it is already gone afterwards.
  remoteBranchAfterMerge = false
  remoteBranch = true
  refsReadFails = false
  deleteFails = false
  // What the rollup looked like when `gh pr merge` was called.
  rollupAtMerge: RollupEntry[] | null = null
  // Extra raw check runs (re-runs, a draft-era skip beside a ready-run pass, other
  // SHAs) that sit beside the rollup entries — the full list GitHub holds.
  extraRuns: ApiRun[] = []
  // Legacy commit statuses (Vercel) per head sha — NOT check runs, so only the
  // statuses endpoint shows them.
  statuses: { head: string; status: ApiStatus }[] = []
  // What pipeline-guards.yml has published for EVERY head: the registered
  // statuses (PIPELINE_STATUSES) green ('pass'), absent ('none', a PR opened before the workflow
  // reached main), or in another state.
  pipeline: 'pass' | 'none' | 'pending' | 'failure' = 'pass'
  // Which of those contexts the guards run posted (a test drops one to model a status that never came).
  pipelineContexts: string[] = PIPELINE_STATUSES
  // What GET actions/runs/777 says about the run that posted them, and what
  // compare(<its source commit>...main).status says. Tests bend these to forge provenance.
  // Fields to overwrite on the run the fake returns (path, event, head_sha, pull_requests, run_started_at,
  // updated_at ...), or 'unreadable'. The default run is genuine and about THIS PR at the requested head.
  runPatch: Record<string, unknown> | 'unreadable' = {}
  pipelineSourceStatus: string | 'unreadable' = 'ahead'
  pipelineTargetUrl: string | null = null // overrides every pipeline status's target_url
  pipelineStatusAt = BASE_TIME // when the genuine pipeline statuses were posted (ms)
  // The VERDICT ARTIFACTS the genuine guard runs uploaded (listed by GET actions/runs/N/artifacts):
  // 'default' = `pipeline-verdict_v2_<head>_<integrity>_<hardstops>_<review>` with the first two states from artifactStates and
  // the review state from reviewArtifactState; 'none' = the run
  // uploaded nothing; 'unreadable' = the list cannot be read; or the exact names.
  artifacts: 'default' | 'none' | 'unreadable' | string[] = 'default'
  artifactStates: [string, string] = ['success', 'success']
  reviewArtifactState: string = REVIEW_ARTIFACT_STATE
  // What .claude/pipeline.yml says on main's CURRENT tip (GET contents/.claude/pipeline.yml?ref=<tip>): 'match' = the
  // same switch as the local REVIEW_CHECK, so every other test keeps its meaning; 'on' / 'off' = main's ci.review_check;
  // 'unreadable' = the read fails; 'garbage' = a file with no usable switch. Only the tip is served (other refs 404).
  // 'unindented-comment' = an ON switch written after an unindented `# comment` inside ci (Codex R2: a hand-rolled reader read it as off).
  reviewPolicy: 'match' | 'on' | 'off' | 'unreadable' | 'garbage' | 'unindented-comment' = 'match'
  // Extra top-level config appended to main's tip copy of that file (e.g. a `merge:` block for merge.behind_base), and the
  // exact text served for any OTHER ref (the PR branch's own copy), which the gate must never trust.
  mergePolicy = ''
  ymlByRef: Record<string, string> = {}
  // The approval RECEIPT (status `pipeline-approval: human-approved`) on the head being asked about. 'auto' = a genuine one for
  // the latest human-approved labeler, posted just after that labeling, when the PR carries the label; 'none' = no receipt
  // anywhere. `forHead` puts it on that sha instead (a receipt on an OLDER head); the rest bend what the receipt looks like.
  receipt: 'auto' | 'none' | {
    forHead?: string
    creator?: string
    state?: string
    createdAt?: number
    description?: string
    targetUrl?: string
    // fields of the run the receipt points at (GET actions/runs/N), or 'unreadable'
    runPatch?: Record<string, unknown> | 'unreadable'
    // the verdict artifact names of that run; 'default' = one naming the receipt's label and approver
    artifacts?: 'default' | 'none' | string[]
    artifactLogin?: string
    artifactLabel?: string
  } = 'auto'
  // label events (GET issues/N/events, already filtered to `labeled`); null = synthesize one by
  // the owner for each human-approved label, so existing cases keep their meaning.
  labelEvents: { id: number; created_at: string; label: string; actor: string | null }[] | 'unreadable' | null = null
  owner: { login: string; type: string } | 'unreadable' = { login: 'ianjamila', type: 'User' }
  // runMergeGate's `approvers`: [] (the default here) = "the owner of a user-owned repo", the path most tests exercise;
  // undefined = leave it out, so the gate falls back to CONFIGURED_APPROVERS exactly as the CLI does.
  approvers: string[] | undefined = []
  // The PR's labels, as names; the fake wraps them the way gh does ({ name }).
  labels: string[] = []
  // What `gh pr view --json files,changedFiles` says. changedFiles defaults to the
  // list's own length (complete); set it higher to simulate a truncated list.
  // Per-call hook on a `pr view` that carries labels: lets a test add a label
  // "while the gate was waiting for checks".
  onLabelsRead: ((w: FakeGitHub, call: number) => void) | null = null
  labelReads = 0
  // Every sleep the gate asked for, in order: [kind, ms].
  sleeps: ['async' | 'sync', number][] = []
  comments: { pr: number; body: string }[] = []
  pushed = false // scratch flag for tests that script a one-off push
  filesReads = 0 // GET pulls/<n>/files calls

  // ── merge queue (GraphQL): `queueEnabled` is what GitHub says about the PR's base; the default (off) is today's gate ──
  queueEnabled = false
  queueRead: 'ok' | 'unreadable' | 'malformed' = 'ok'
  queuePrState: 'OPEN' | 'MERGED' | 'CLOSED' = 'OPEN'
  // The PR's queue entry (null = not queued), and the head the fake's PR has (this.head), which is what a queued entry holds.
  queueEntry: { position: number } | null = null
  queueEntryHead: string | null = null // overrides the head the read reports (a queue holding another commit)
  // Answers the pinned enqueue mutation; the default is GitHub accepting it and putting the PR in the queue at position 1.
  onEnqueue: (w: FakeGitHub) => Res = (w) => {
    w.queueEntry = { position: 1 }
    return ok(JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQE_1', state: 'QUEUED', position: 1 } } } }))
  }
  enqueues: { headOid: string; pullRequestId: string; rollup: RollupEntry[] }[] = []
  queueReads = 0

  // ── merge-hold (the cooperative lock) ──
  // OTHER PRs that carry the label: number -> PR + its merge-hold `labeled` events. THIS PR's own live in
  // `labels` (the label) and `ownHoldEvents`.
  holdPrs: Record<number, HoldPr> = {}
  ownHoldEvents: { id: number; created_at: string }[] = []
  prState = 'OPEN'
  nextEventId = 5000
  labelExists = false // the repo already has a `merge-hold` label
  addLabelFails = false // `gh pr edit --add-label` fails
  addWritesNoEvent = false // the add lands (label present) but GitHub shows no `labeled` event (yet)
  addEventLagsMs: number | null = null // the event only shows up this long after the add
  removeLabelFails = false
  prListFails = false
  commentFails = false
  onPrList: ((w: FakeGitHub, call: number) => void) | null = null
  prListCalls = 0

  /** Another PR (or this one) holds the queue since `minutesAgo` before the fake's now. */
  addHold(n: number, opts: { minutesAgo?: number; createdAt?: string | null; title?: string; isDraft?: boolean; labels?: string[]; eventsUnreadable?: boolean } = {}) {
    const created = opts.createdAt === undefined ? isoAt(this.t - (opts.minutesAgo ?? 10) * 60_000) : opts.createdAt
    const event = { id: this.nextEventId++, created_at: created as string }
    if (n === PR) {
      if (!this.labels.includes('merge-hold')) this.labels.push('merge-hold')
      this.ownHoldEvents.push(event)
      return
    }
    this.holdPrs[n] = {
      title: opts.title ?? `other PR ${n}`,
      isDraft: opts.isDraft ?? false,
      labels: opts.labels ?? ['merge-hold'],
      events: [...(this.holdPrs[n]?.events ?? []), event],
      eventsUnreadable: opts.eventsUnreadable ?? false,
    }
  }

  /** Every call that changes GitHub: label edits, comments, label creation. */
  mutations() {
    return this.calls.filter((a) => (a[0] === 'pr' && (a[1] === 'edit' || a[1] === 'comment')) || a[0] === 'label')
  }

  clock = {
    now: () => this.t,
    sleep: async (ms: number) => {
      this.sleeps.push(['async', ms])
      this.t += ms
    },
    sleepSync: (ms: number) => {
      this.sleeps.push(['sync', ms])
      this.t += ms
    },
  }

  /** The latest `human-approved` labeled event (what the gate's events read returns), or null. */
  latestApprovalEvent(): { id: number; created_at: string; label: string; actor: string | null } | null {
    if (this.labelEvents === 'unreadable') return null
    const evs =
      this.labelEvents ??
      this.labels
        .filter((l) => l.toLowerCase() === 'human-approved')
        .map((label, i) => ({ id: 100 + i, created_at: '2026-10-06T09:00:00Z', label, actor: 'ianjamila' as string | null }))
    const mine = evs.filter((e) => e.label.toLowerCase() === 'human-approved')
    return mine.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)[0] ?? null
  }

  at(delayMs: number, fire: () => void) {
    this.events.push({ at: this.t + delayMs, fire })
  }

  /** Register jobs for `head` that merged into `base`, and make them the rollup. */
  runs(head: string, base: string, firstJobId: number, bucket: Bucket = 'pass', log?: string | null) {
    this.rollup = this.required.map((name, i) => {
      const jobId = firstJobId + i
      this.jobs.set(jobId, { head, log: log === undefined ? checkoutLog(head, base) : log })
      return { name, bucket, jobId }
    })
  }

  setBucket(bucket: Bucket) {
    this.rollup = this.rollup.map((c) => ({ ...c, bucket }))
  }

  /** Every check run GitHub holds: the rollup entries, as API runs, plus extraRuns. */
  apiRuns(): ApiRun[] {
    const fromRollup = this.rollup.map((c): ApiRun => {
      const [status, conclusion] = STATUS_OF[c.bucket]
      return {
        id: c.jobId,
        name: c.name,
        head_sha: this.jobs.get(c.jobId)!.head,
        status,
        conclusion,
        started_at: new Date(BASE_TIME).toISOString().replace('.000Z', 'Z'),
        completed_at: status === 'completed' ? new Date(BASE_TIME + 1000).toISOString().replace('.000Z', 'Z') : null,
        details_url: `https://github.com/ianjamila/eaglewatch/actions/runs/9${c.jobId}/job/${c.jobId}`,
      }
    })
    return [...fromRollup, ...this.extraRuns]
  }

  called(verb: string) {
    return this.calls.filter((a) => a[0] === 'pr' && a[1] === verb)
  }

  gh = (args: string[]): Res => {
    this.calls.push(args)
    for (const e of this.events.filter((e) => e.at <= this.t)) {
      this.events.splice(this.events.indexOf(e), 1)
      e.fire()
    }
    const [a0, a1] = args
    if (a0 === 'auth') return ok('Logged in')
    if (a0 === 'pr' && a1 === 'view') {
      const fields = args[args.indexOf('--json') + 1]
      if (fields === 'headRefOid') return ok(JSON.stringify({ headRefOid: this.head }))
      if (fields === 'headRefOid,labels') {
        // The gate's last look before `gh pr merge`.
        this.labelReads++
        this.onLabelsRead?.(this, this.labelReads)
        return ok(JSON.stringify({ headRefOid: this.head, labels: this.labels.map((name) => ({ name })) }))
      }
      if (fields === 'state,mergeCommit') return this.mergeState ?? err('no merge state scripted')
      if (fields === 'state,isDraft,labels') {
        // acquireHold's read of THIS PR (exact argv: gh pr view <n> --json state,isDraft,labels)
        expect(args).toEqual(['pr', 'view', String(PR), '--json', 'state,isDraft,labels'])
        return ok(JSON.stringify({ state: this.prState, isDraft: this.isDraft, labels: this.labels.map((name) => ({ name })) }))
      }
      return ok(
        JSON.stringify({
          number: PR,
          title: 'test PR',
          state: 'OPEN',
          isDraft: this.isDraft,
          mergeable: this.mergeable,
          mergeStateStatus: this.mergeStateStatus,
          baseRefName: 'main',
          headRefName: 'test/branch',
          headRefOid: H1,
          labels: this.labels.map((name) => ({ name })),
        }),
      )
    }
    if (a0 === 'pr' && a1 === 'checks') {
      // What gh really returns: ONE row per name, the run with the latest
      // started_at — and on a tie the first one it saw (arbitrary; that is the
      // #1247 bug). It also reads the last-commit rollup, so it can show runs
      // that belong to an older head.
      const picked = new Map<string, ApiRun>()
      for (const r of this.apiRuns()) {
        const prev = picked.get(r.name)
        if (!prev || Date.parse(r.started_at) > Date.parse(prev.started_at)) picked.set(r.name, r)
      }
      const rows = [...picked.values()].map((r) => {
        const bucket = ({ success: 'pass', skipped: 'skipping', failure: 'fail', cancelled: 'cancel' } as Record<string, Bucket>)[
          r.conclusion ?? ''
        ] ?? 'pending'
        return { name: r.name, bucket, state: (r.conclusion ?? r.status).toUpperCase(), link: r.details_url }
      })
      if (!rows.length) return err('no checks reported on the \'test/branch\' branch')
      // gh exits 8 while anything is pending and 1 when something failed — with JSON either way.
      const code = rows.some((r) => r.bucket === 'pending') ? 8 : rows.some((r) => r.bucket === 'fail') ? 1 : 0
      return { ok: code === 0, code, out: JSON.stringify(rows) }
    }
    if (a0 === 'pr' && a1 === 'ready') {
      this.isDraft = false
      this.onReady(this)
      return ok()
    }
    if (a0 === 'pr' && a1 === 'update-branch') return this.onUpdate(this)
    if (a0 === 'pr' && a1 === 'list') {
      // The hold read: open PRs carrying the label, capped at 100 (a full 100 may be truncated).
      expect(args).toEqual(['pr', 'list', '--state', 'open', '--label', 'merge-hold', '--json', 'number,title,isDraft,labels', '--limit', '100'])
      this.prListCalls++
      this.onPrList?.(this, this.prListCalls)
      if (this.prListFails) return err('HTTP 502: Bad Gateway')
      const own = this.labels.some((l) => l.toLowerCase() === 'merge-hold') && this.prState === 'OPEN'
        ? [{ number: PR, title: 'test PR', isDraft: this.isDraft, labels: this.labels.map((name) => ({ name })) }]
        : []
      const others = Object.entries(this.holdPrs).map(([n, p]) => ({ number: Number(n), title: p.title, isDraft: p.isDraft, labels: p.labels.map((name) => ({ name })) }))
      return ok(JSON.stringify([...own, ...others]))
    }
    if (a0 === 'pr' && a1 === 'edit') {
      const [, , n, flag, label] = args
      expect(args).toHaveLength(5)
      expect(label).toBe('merge-hold')
      expect(['--add-label', '--remove-label']).toContain(flag)
      if (Number(n) !== PR) throw new Error(`fake gh: pr edit on another PR: ${args.join(' ')}`)
      if (flag === '--add-label') {
        if (this.addLabelFails) return err('HTTP 403: Resource not accessible by personal access token')
        if (!this.labels.includes('merge-hold')) this.labels.push('merge-hold')
        const addedAt = this.t
        const ev = { id: this.nextEventId++, created_at: isoAt(addedAt) }
        if (this.addEventLagsMs !== null) this.at(this.addEventLagsMs, () => this.ownHoldEvents.push(ev))
        else if (!this.addWritesNoEvent) this.ownHoldEvents.push(ev)
        return ok()
      }
      if (this.removeLabelFails) return err('HTTP 403: Resource not accessible by personal access token')
      this.labels = this.labels.filter((l) => l.toLowerCase() !== 'merge-hold')
      return ok()
    }
    if (a0 === 'pr' && a1 === 'comment') {
      expect(args).toHaveLength(5)
      expect(args[3]).toBe('--body')
      if (this.commentFails) return err('HTTP 403: Resource not accessible')
      this.comments.push({ pr: Number(args[2]), body: args[4] })
      return ok()
    }
    if (a0 === 'label' && a1 === 'create') {
      expect(args.slice(0, 3)).toEqual(['label', 'create', 'merge-hold'])
      expect(args).toContain('--color')
      expect(args).toContain('--description')
      if (this.labelExists) return err('label with name "merge-hold" already exists; use `--force` to update its color and description')
      this.labelExists = true
      return ok('✓ Label "merge-hold" created in ianjamila/eaglewatch')
    }
    if (a0 === 'pr' && a1 === 'merge') {
      this.rollupAtMerge = this.rollup.map((c) => ({ ...c }))
      const res = this.onMerge(this)
      this.remoteBranch = this.remoteBranchAfterMerge
      return res
    }
    if (a0 === 'api' && a1 === 'graphql') {
      const query = args.find((a) => a.startsWith('query=')) ?? ''
      if (query.includes('enqueuePullRequest')) {
        const field = (k: string) => args.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1) ?? ''
        this.enqueues.push({ headOid: field('expectedHeadOid'), pullRequestId: field('pullRequestId'), rollup: this.rollup.map((c) => ({ ...c })) })
        return this.onEnqueue(this)
      }
      expect(query).toContain('isMergeQueueEnabled')
      // gh fills {owner}/{repo} itself; the gate must send the placeholders, not a guessed repository.
      expect(args).toContain('owner={owner}')
      expect(args).toContain('name={repo}')
      expect(args).toContain(`number=${PR}`)
      this.queueReads++
      if (this.queueRead === 'unreadable') return err('HTTP 502: Bad Gateway')
      if (this.queueRead === 'malformed') return ok(JSON.stringify({ data: { repository: { pullRequest: { id: 'PR_1', state: 'OPEN' } } } }))
      return ok(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: 'PR_kwDOtest',
                state: this.queuePrState,
                headRefOid: this.queueEntryHead ?? this.head,
                isMergeQueueEnabled: this.queueEnabled,
                isInMergeQueue: this.queueEntry !== null,
                mergeQueueEntry: this.queueEntry ? { id: 'MQE_1', state: 'QUEUED', position: this.queueEntry.position } : null,
              },
            },
          },
        }),
      )
    }
    if (a0 === 'api') {
      const last = args[args.length - 1]
      // GET pulls/<n>/files, paginated: the jq filter runs per page, so the output is one
      // JSON-encoded filename per line, across every page.
      if (args.includes('--paginate') && args.some((a) => new RegExp(`/pulls/${PR}/files\\?per_page=100$`).test(a))) {
        this.filesReads++
        // One record per file, the way prFilesApiArgs' jq prints it ({f, p, s}); a rename shows its old name in `p`.
        return ok(
          this.prFiles
            .slice(0, 3000)
            .map((f) => {
              if (!this.prFilesWithStatus) return JSON.stringify(f)
              const st = this.prFileStatus[f]
              return JSON.stringify({ f, p: st?.previous_filename ?? null, s: st?.status ?? 'modified' })
            })
            .join('\n'),
        )
      }
      if (/git\/matching-refs\/heads\/test\/branch$/.test(last)) {
        if (this.refsReadFails) return err('HTTP 502: Bad Gateway')
        // matching-refs is a PREFIX match — a sibling branch must not count.
        const refs = [{ ref: 'refs/heads/test/branch-2' }]
        if (this.remoteBranch) refs.push({ ref: 'refs/heads/test/branch' })
        return ok(JSON.stringify(refs))
      }
      if (args.includes('DELETE') && /git\/refs\/heads\/test\/branch$/.test(last)) {
        if (this.deleteFails) return err('HTTP 403: Resource not accessible')
        this.remoteBranch = false
        return ok()
      }
      // The vendored provenance module reads by the repository's REAL name (resolved once from the placeholder path).
      if (args.includes('repos/{owner}/{repo}') && args.includes('.full_name')) return ok('ianjamila/eaglewatch\n')
      if (args.includes('repos/ianjamila/eaglewatch') && args.includes('.default_branch')) return ok('main\n')
      const artifactsCall = args.map((a) => /^repos\/ianjamila\/eaglewatch\/actions\/runs\/(\d+)\/artifacts\?per_page=100$/.exec(a)).find(Boolean)
      if (artifactsCall) {
        const id = Number(artifactsCall[1])
        const guardSha = KNOWN_HEADS.find((h) => runIdFor(h) === id)
        const receiptSha = KNOWN_HEADS.find((h) => receiptRunIdFor(h) === id)
        if (guardSha) {
          if (this.artifacts === 'unreadable') return err('HTTP 502: Bad Gateway')
          if (this.artifacts === 'none') return ok('')
          if (Array.isArray(this.artifacts)) return ok(this.artifacts.join('\n'))
          return ok(`pipeline-verdict_v2_${guardSha}_${this.artifactStates[0]}_${this.artifactStates[1]}_${this.reviewArtifactState}\n`)
        }
        if (receiptSha && typeof this.receipt === 'object') {
          const r = this.receipt
          if (r.artifacts === 'none') return ok('')
          if (Array.isArray(r.artifacts)) return ok(r.artifacts.join('\n'))
          const latest = this.latestApprovalEvent()
          return ok(`pipeline-verdict_v1_${receiptSha}_success_success_${r.artifactLabel ?? 'human-approved'}_${r.artifactLogin ?? latest?.actor ?? 'ianjamila'}\n`)
        }
        if (receiptSha) {
          const latest = this.latestApprovalEvent()
          return ok(`pipeline-verdict_v1_${receiptSha}_success_success_human-approved_${latest?.actor ?? 'ianjamila'}\n`)
        }
        return err('HTTP 404: Not Found')
      }
      const runCall = args.map((a) => /^repos\/ianjamila\/eaglewatch\/actions\/runs\/(\d+)$/.exec(a)).find(Boolean)
      if (runCall) {
        const id = Number(runCall[1])
        const guardSha = KNOWN_HEADS.find((h) => runIdFor(h) === id)
        const receiptSha = KNOWN_HEADS.find((h) => receiptRunIdFor(h) === id)
        const sha = guardSha ?? receiptSha
        if (!sha) return err('HTTP 404: Not Found')
        const patch = guardSha ? this.runPatch : typeof this.receipt === 'object' ? (this.receipt.runPatch ?? {}) : {}
        if (patch === 'unreadable') return err('HTTP 404: Not Found')
        // A genuine run: the workflow, the event, attempt 1, created a few seconds before the status it posts, about THIS PR at `sha`.
        // The receipt's run is the one the LABELING woke: it began a few seconds before the labeled event.
        const labelAt = Date.parse(this.latestApprovalEvent()?.created_at ?? '2026-10-06T09:00:00Z')
        const [from, to] = guardSha ? [BASE_TIME - 5000, BASE_TIME + 60_000] : [labelAt - 5000, labelAt + 60_000]
        return ok(
          JSON.stringify({
            id,
            path: '.github/workflows/pipeline-guards.yml',
            event: 'pull_request_target',
            // GitHub's real shape for pull_request_target: head_sha is the PR HEAD; the workflow source is the PR entry's base.sha.
            head_sha: sha,
            run_attempt: 1,
            pull_requests: [{ number: PR, head: { sha }, base: { ref: 'main', sha: PIPELINE_SRC } }],
            created_at: isoAt(from),
            updated_at: isoAt(to),
            ...patch,
          }),
        )
      }
      if (args.some((a) => /\/compare\/[0-9a-f]{40}\.\.\.main$/.test(a))) {
        return this.pipelineSourceStatus === 'unreadable' ? err('HTTP 502: Bad Gateway') : ok(this.pipelineSourceStatus + '\n')
      }
      if (args.includes('repos/{owner}/{repo}') && !args.includes('.full_name')) {
        return this.owner === 'unreadable' ? err('HTTP 500') : ok(JSON.stringify(this.owner))
      }
      const eventsArg = args.map((a) => /\/issues\/(\d+)\/events/.exec(a)).find(Boolean)
      if (eventsArg) {
        const n = Number(eventsArg[1])
        // The exact request: paginated, per_page=100, the labeled-events filter.
        expect(args).toEqual([
          'api',
          '--paginate',
          `repos/{owner}/{repo}/issues/${n}/events?per_page=100`,
          '--jq',
          '.[] | select(.event == "labeled") | {id, created_at, label: .label.name, actor: .actor.login} | tojson',
        ])
        const hold = n === PR ? undefined : this.holdPrs[n]
        if (n === PR ? this.labelEvents === 'unreadable' : !hold || hold.eventsUnreadable) return err('HTTP 502: Bad Gateway')
        const approvals =
          n !== PR
            ? []
            : (this.labelEvents ??
              this.labels
                .filter((l) => l.toLowerCase() === 'human-approved')
                .map((label, i) => ({ id: 100 + i, created_at: '2026-10-06T09:00:00Z', label, actor: 'ianjamila' as string | null })))
        const holdEvents = (n === PR ? this.ownHoldEvents : hold!.events).map((e) => ({ ...e, label: 'merge-hold', actor: 'ianjamila' as string | null }))
        return ok([...approvals, ...holdEvents].map((e) => JSON.stringify(e)).join('\n'))
      }
      const statusesCall = args.find((a) => /\/commits\/[0-9a-f]{40}\/statuses\?/.test(a))
      if (statusesCall) {
        const sha = /commits\/([0-9a-f]{40})\//.exec(statusesCall)![1]
        const pipeline: ApiStatus[] =
          this.pipeline === 'none'
            ? []
            : this.pipelineContexts.map((context, i) => ({
                id: 9000 + i,
                context,
                state: this.pipeline === 'pass' ? 'success' : this.pipeline,
                created_at: new Date(this.pipelineStatusAt).toISOString().replace('.000Z', 'Z'),
                target_url: this.pipelineTargetUrl ?? runUrlFor(sha),
                creator: BOT,
              }))
        const latest = this.latestApprovalEvent()
        const rc = this.receipt
        const receipts: ApiStatus[] =
          rc === 'none' || !latest || !this.labels.some((l) => l.toLowerCase() === 'human-approved')
            ? []
            : (() => {
                const r = rc === 'auto' ? {} : rc
                if ((r.forHead ?? sha) !== sha) return []
                return [
                  {
                    id: 9500,
                    context: 'pipeline-approval: human-approved',
                    state: r.state ?? 'success',
                    created_at: isoAt(r.createdAt ?? Date.parse(latest.created_at) + 2000),
                    target_url: r.targetUrl ?? receiptRunUrlFor(sha),
                    creator: { login: r.creator ?? BOT.login },
                    description: r.description ?? `human-approved approved by ${latest.actor}`,
                  } as ApiStatus,
                ]
              })()
        return ok(
          [...pipeline, ...receipts, ...this.statuses.filter((x) => x.head === sha).map((x) => x.status)]
            .map((x) => JSON.stringify(x))
            .join('\n'),
        )
      }
      const checkRuns = args.find((a) => /\/commits\/[0-9a-f]{40}\/check-runs\?/.test(a))
      if (checkRuns) {
        // The gate asks for ONE commit; the fake, like GitHub, answers for that commit only.
        const sha = /commits\/([0-9a-f]{40})\//.exec(checkRuns)![1]
        return ok(
          this.apiRuns()
            .filter((r) => r.head_sha === sha)
            .map((r) => JSON.stringify(r))
            .join('\n'),
        )
      }
      const contentsCall = args.find((a) => /\/contents\/\.claude\/pipeline\.yml\?ref=/.test(a))
      if (contentsCall) {
        const other = Object.entries(this.ymlByRef).find(([ref]) => contentsCall.endsWith(`?ref=${ref}`))
        if (other) return ok(other[1])
        if (this.reviewPolicy === 'unreadable') return err('HTTP 502: Bad Gateway')
        if (!contentsCall.endsWith(`?ref=${this.tip}`)) return err('HTTP 404: Not Found')
        if (this.reviewPolicy === 'garbage') return ok('no: ci block\n')
        const on = this.reviewPolicy === 'match' ? REVIEW_CHECK : this.reviewPolicy === 'on'
        if (this.reviewPolicy === 'unindented-comment') return ok(UNINDENTED_COMMENT_ON)
        return ok(policyYml(on) + this.mergePolicy)
      }
      const endpoint = args[args.length - 1]
      const treeM = /git\/trees\/(.+)$/.exec(endpoint)
      if (treeM) {
        if (this.tipFiles === null) throw new Error(`fake gh: unscripted call: gh ${args.join(' ')}`)
        this.treeReads.push(treeM[1])
        if (this.treesFail) return err('HTTP 502: Bad Gateway')
        const dir = treeM[1] === this.tip ? '' : treeM[1].startsWith('T:') ? treeM[1].slice(2) : null
        if (dir === null) return err('HTTP 404: Not Found')
        const prefix = dir === '' ? '' : `${dir}/`
        const names = new Map<string, boolean>() // entry name -> is a tree
        for (const p of this.tipFiles.filter((p) => p.startsWith(prefix))) {
          const rest = p.slice(prefix.length).split('/')
          names.set(rest[0], rest.length > 1 || names.get(rest[0]) === true)
        }
        const tree = [...names].map(([path, isTree]) => ({
          path,
          type: isTree ? 'tree' : 'blob',
          sha: isTree ? `T:${prefix}${path}` : '0'.repeat(40),
        }))
        return ok(JSON.stringify({ sha: treeM[1], truncated: false, tree, ...this.treesPatch }))
      }
      let m = /git\/ref\/heads\/main$/.exec(endpoint)
      if (m) return ok(JSON.stringify({ object: { sha: this.tip } }))
      m = /compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(endpoint)
      if (m) {
        if (this.compareFails) return err('HTTP 502: Bad Gateway')
        const main = m[2] === this.tip ? this.mainCompare[m[1]] : undefined
        if (main) return ok(JSON.stringify({ status: main.status, behind_by: 0, files: main.files }))
        return ok(JSON.stringify({ behind_by: this.contains.has(`${m[2]}>${m[1]}`) ? 0 : 1 }))
      }
      m = /actions\/jobs\/(\d+)\/logs$/.exec(endpoint)
      if (m) {
        const log = this.jobs.get(Number(m[1]))?.log
        return log == null ? err('HTTP 410: Gone (logs expired)') : ok(log)
      }
      m = /actions\/jobs\/(\d+)$/.exec(endpoint)
      if (m) {
        const job = this.jobs.get(Number(m[1]))
        return job ? ok(JSON.stringify({ id: Number(m[1]), head_sha: job.head })) : err('HTTP 404')
      }
    }
    throw new Error(`fake gh: unscripted call: gh ${args.join(' ')}`)
  }

  /** Mark head `head` as containing main tip `tip`. */
  headContains(head: string, tip: string) {
    this.contains.add(`${head}>${tip}`)
  }

  async run(...flags: string[]) {
    return this.runArgv([String(PR), ...flags])
  }

  /** Run with an exact argv — for the flag-ordering cases. */
  async runArgv(argv: string[]) {
    // One interleaved transcript for "what did it say", plus each stream on its
    // own so a refusal that drifted from stderr to stdout would show.
    const all: string[] = []
    const streams = { log: [] as string[], warn: [] as string[], error: [] as string[] }
    const sink = (k: keyof typeof streams) => (...a: unknown[]) => {
      const line = a.join(' ')
      all.push(line)
      streams[k].push(line)
    }
    const io = { log: sink('log'), warn: sink('warn'), error: sink('error') }
    const { code } = await runMergeGate({ argv, gh: this.gh, clock: this.clock, io, ...(this.approvers === undefined ? {} : { approvers: this.approvers }) })
    return {
      code,
      text: all.join('\n'),
      stdout: streams.log.join('\n'),
      warned: streams.warn.join('\n'),
      stderr: streams.error.join('\n'),
    }
  }
}

/** H1 green, but its runs merged into M1 while main is at M2: stale. */
function staleWorld() {
  const w = new FakeGitHub()
  w.runs(H1, M1, 11)
  return w
}

/**
 * Update-branch lands as H2 (containing M2); H2's runs start `startMs` later
 * as pending and finish green `finishMs` after the update.
 */
function updateLandsAsH2(w: FakeGitHub, { startMs = 0, finishMs = 5 * 60_000 } = {}) {
  w.onUpdate = (world) => {
    world.head = H2
    world.headContains(H2, M2)
    world.at(startMs, () => world.runs(H2, M2, 21, 'pending'))
    world.at(finishMs, () => world.setBucket('pass'))
    return ok()
  }
}

const mergeCalls = (w: FakeGitHub) => w.called('merge')
const matchedHead = (w: FakeGitHub) => {
  const args = mergeCalls(w)[0]
  return args[args.indexOf('--match-head-commit') + 1]
}

describe('merge gate loop — stale checks are brought up to date, then merged', () => {
  it('stale → update-branch → waits for the NEW head\'s checks → merges that head', async () => {
    const w = staleWorld()
    updateLandsAsH2(w)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('STALE')
    expect(w.called('update-branch')).toHaveLength(1)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
    // Merged on H2's own finished runs, not on anything H1 reported.
    expect(w.rollupAtMerge!.every((c) => w.jobs.get(c.jobId)!.head === H2 && c.bucket === 'pass')).toBe(true)
  })

  it('a head that already contains main\'s tip merges without reading a single job log', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M1, 11) // tested an older main — irrelevant: H1 contains M2
    w.headContains(H1, M2)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain("Up to date: the branch already contains main's tip")
    expect(w.called('update-branch')).toHaveLength(0)
    expect(w.calls.some((a) => a.some((s) => s.endsWith('/logs')))).toBe(false)
    expect(matchedHead(w)).toBe(H1)
  })
})

describe('merge gate loop — the old head\'s runs linger after an update', () => {
  // GitHub can keep H1's all-green runs listed after update-branch has already
  // moved the head to H2. The gate reads runs BY the head SHA, so they are not
  // even seen; the freshness binding (merge-freshness.test.ts) stays behind it.
  function laggingRollup(w: FakeGitHub, lagMs: number) {
    w.onUpdate = (world) => {
      world.head = H2
      world.headContains(H2, M2)
      // H1's green runs stay in the rollup until lagMs, THEN H2's appear.
      world.at(lagMs, () => world.runs(H2, M2, 21, 'pending'))
      world.at(lagMs + 5 * 60_000, () => world.setBucket('pass'))
      return ok()
    }
  }

  it('waits through the old head\'s green checks and merges only on the new head\'s own', async () => {
    const w = staleWorld()
    laggingRollup(w, 20_000)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('waiting for the ready-for-review runs to start')
    expect(w.called('update-branch')).toHaveLength(1) // waiting, never re-updating
    expect(matchedHead(w)).toBe(H2)
    expect(w.rollupAtMerge!.every((c) => w.jobs.get(c.jobId)!.head === H2)).toBe(true)
  })

  it('never merges on the old head\'s green checks, however long the rollup lags', async () => {
    const w = staleWorld()
    laggingRollup(w, 24 * 60 * 60_000)
    const { code, stdout, stderr } = await w.run()

    expect(code).toBe(1)
    expect(stderr).toContain('MERGE BLOCKED')
    expect(stderr).toContain('never reported')
    expect(stdout).not.toContain('MERGE BLOCKED')
    expect(mergeCalls(w)).toHaveLength(0)
    // Waiting is the answer — updating again would not produce H2's runs.
    expect(w.called('update-branch')).toHaveLength(1)
  })
})

describe('merge gate loop — update-branch readback', () => {
  it('a failed update-branch that lands within the readback window still proceeds', async () => {
    const w = staleWorld()
    w.onUpdate = (world) => {
      // GitHub accepted the update; gh saw a 502 on the way back.
      // 25 s: inside the 30 s window a failed update is given (a literal, not the
      // constant, so widening or shrinking the window is a visible change here).
      world.at(25_000, () => {
        world.head = H2
        world.headContains(H2, M2)
        world.runs(H2, M2, 21)
      })
      return err('HTTP 502: Bad Gateway')
    }
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
  })

  it('a failed update-branch that never lands blocks after ~30 s, quoting gh\'s error', async () => {
    const w = staleWorld()
    w.onUpdate = () => err('Cannot update PR branch due to conflicts')
    const { code, text } = await w.run()

    expect(code).toBe(1)
    expect(text).toContain('could not bring the branch up to date with main')
    expect(text).toContain('Cannot update PR branch due to conflicts')
    expect(mergeCalls(w)).toHaveLength(0)
    // Bounded by the short failed-update window (30 s + one 5 s poll), not the 2-minute one.
    expect(FAILED_UPDATE_READBACK_MS).toBe(30_000)
    expect(w.t).toBeGreaterThanOrEqual(30_000)
    expect(w.t).toBeLessThanOrEqual(40_000)
  })
})

// Every update lands as a new head that tested the main of its moment; main
// moves on again just before that head's runs finish. `budget` updates are
// answered, a further one throws (the gate must have refused first).
function mainKeepsMoving(w: FakeGitHub, budget: number) {
  const heads = Array.from({ length: budget }, (_, i) => String(i + 2).repeat(40))
  // tip[0] = M2 (the world's initial main); each update tests the tip it found.
  const tips = [M2, M3, M4, 'e'.repeat(40), 'f'.repeat(40), '0'.repeat(40), '9'.repeat(40), '8'.repeat(40)]
  w.onUpdate = (world) => {
    const n = world.called('update-branch').length // 1-based
    if (n > budget) throw new Error(`fake gh: update-branch #${n} was never expected`)
    const head = heads[n - 1]
    world.head = head
    world.headContains(head, tips[n - 1])
    world.runs(head, tips[n - 1], 20 * n + 1, 'pending')
    world.at(4 * 60_000, () => {
      world.tip = tips[n] // main moves just before the runs finish
    })
    world.at(5 * 60_000, () => world.setBucket('pass'))
    return ok()
  }
  return { tips }
}

describe('merge gate loop — main keeps moving', () => {
  it(`refuses after ${MAX_BRANCH_UPDATES} branch updates when main moves again each time`, async () => {
    const w = staleWorld()
    const { tips } = mainKeepsMoving(w, MAX_BRANCH_UPDATES)
    const { code, text } = await w.run()

    expect(code).toBe(1)
    expect(w.called('update-branch')).toHaveLength(MAX_BRANCH_UPDATES)
    expect(text).toContain(`main moved again after ${MAX_BRANCH_UPDATES} branch update(s)`)
    expect(text).toContain(`the budget is ${MAX_BRANCH_UPDATES}`)
    expect(text).toContain('--max-updates')
    expect(text).toContain(
      `tested against main ${tips[MAX_BRANCH_UPDATES - 1].slice(0, 8)}; main is now ${tips[MAX_BRANCH_UPDATES].slice(0, 8)}`,
    )
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('the default budget is 4', () => {
    expect(MAX_BRANCH_UPDATES).toBe(4)
  })

  it('waits 2 min, 4 min, 6 min for main to settle before updates 2, 3, 4 — and not before the first', async () => {
    const w = staleWorld()
    mainKeepsMoving(w, MAX_BRANCH_UPDATES)
    // Record the clock at each update-branch call and the async sleeps before it.
    const marks: { sleepsBefore: number }[] = []
    const inner = w.gh
    w.gh = (args) => {
      if (args[0] === 'pr' && args[1] === 'update-branch') marks.push({ sleepsBefore: w.sleeps.length })
      return inner(args)
    }
    const { text } = await w.run()

    expect(UPDATE_SETTLE_MS).toBe(2 * 60_000)
    expect(marks).toHaveLength(MAX_BRANCH_UPDATES)
    // The settle is the async sleep issued immediately before update k (k >= 2).
    const settles = marks.slice(1).map((m) => w.sleeps[m.sleepsBefore - 1])
    expect(settles).toEqual([
      ['async', 2 * 60_000],
      ['async', 4 * 60_000],
      ['async', 6 * 60_000],
    ])
    // No settle sleep of that size before the first update.
    expect(w.sleeps.slice(0, marks[0].sleepsBefore).some(([, ms]) => ms >= 2 * 60_000)).toBe(false)
    expect(text).toContain('main is busy — waiting 2 min for it to settle before updating again')
    expect(text).toContain('waiting 4 min')
    expect(text).toContain('waiting 6 min')
  })

  it('a push during the settle wait is re-judged, not mistaken for the update landing', async () => {
    const w = staleWorld()
    mainKeepsMoving(w, 2)
    // A teammate pushes while the gate sits out the first settle delay.
    const PUSHED = '7'.repeat(40)
    const inner = w.clock.sleep
    w.clock.sleep = async (ms: number) => {
      await inner(ms)
      if (ms === UPDATE_SETTLE_MS && w.head !== PUSHED && !w.pushed) {
        w.pushed = true
        w.head = PUSHED
        w.headContains(PUSHED, w.tip)
        w.runs(PUSHED, w.tip, 71)
      }
    }
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('HEAD MOVED  the PR is now at 77777777')
    // The pushed head contains main's tip and its runs are green: merged as-is,
    // with no second update-branch issued over the top of the push.
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(PUSHED)
  })

  it('--max-updates=1 refuses after ONE update (and does not wait to settle first)', async () => {
    const w = staleWorld()
    mainKeepsMoving(w, 1)
    const { code, text } = await w.run('--max-updates=1')

    expect(code).toBe(1)
    expect(w.called('update-branch')).toHaveLength(1)
    expect(text).toContain('main moved again after 1 branch update(s) (the budget is 1')
    expect(w.sleeps.some(([kind, ms]) => kind === 'async' && ms === UPDATE_SETTLE_MS)).toBe(false)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('--max-updates=6 raises the budget past the default', async () => {
    const w = staleWorld()
    mainKeepsMoving(w, 6)
    const { code, text } = await w.run('--max-updates=6')

    expect(code).toBe(1)
    expect(w.called('update-branch')).toHaveLength(6)
    expect(text).toContain('the budget is 6')
  })

  it.each(['--max-updates=0', '--max-updates=abc', '--max-updates=-2', '--max-updates=1.5', '--max-updates=', '--max-updates'])(
    'rejects %s before touching GitHub',
    async (flag) => {
      const w = staleWorld()
      const { code, stderr } = await w.run(flag)

      expect(code).toBe(2)
      expect(stderr).toContain('--max-updates needs a positive whole number')
      expect(w.calls).toHaveLength(0)
    },
  )

  it('--max-updates=N does not confuse the positional PR number', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.headContains(H1, M2)
    const { code } = await w.run('--max-updates=3')

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
  })
})

describe('merge gate loop — an unreadable base is never assumed current', () => {
  it('an unreadable job log (unknown) updates the branch instead of merging', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M1, 11, 'pass', null) // logs expired / 410
    updateLandsAsH2(w)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('UNVERIFIED')
    expect(text).toContain('could not read which main these checks tested')
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
  })

  it('a log without the checkout line is unknown too', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M1, 11, 'pass', 'Run npm ci\n(no checkout step)')
    updateLandsAsH2(w)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('UNVERIFIED')
    expect(w.called('update-branch')).toHaveLength(1)
  })

  it('a failed compare is not "contains the tip": the job logs still decide, and stale is stale', async () => {
    const w = staleWorld() // H1's logs say M1; main is M2
    w.compareFails = true
    updateLandsAsH2(w)
    w.onUpdate = ((inner) => (world: FakeGitHub) => {
      world.compareFails = false
      return inner(world)
    })(w.onUpdate)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('STALE')
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
  })
})

describe('merge gate loop — --dry-run and --no-update never touch the branch', () => {
  it('--no-update refuses stale checks instead of updating', async () => {
    const w = staleWorld()
    updateLandsAsH2(w)
    const { code, text } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(text).toContain(`\`gh pr update-branch ${PR}\``)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('--dry-run refuses stale checks and says what a real run would do', async () => {
    const w = staleWorld()
    updateLandsAsH2(w)
    const { code, text } = await w.run('--dry-run')

    expect(code).toBe(1)
    expect(text).toContain('A real run would bring the branch up to date with main')
    expect(w.called('update-branch')).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('--dry-run on fresh checks reports clean and merges nothing', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const { code, text } = await w.run('--dry-run')

    expect(code).toBe(0)
    expect(text).toContain('--dry-run: not merging.')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('--dry-run on a draft does not mark it ready', async () => {
    const w = new FakeGitHub()
    w.isDraft = true
    w.headContains(H1, M2) // not behind
    w.runs(H1, M2, 11, 'skipping')
    const { code } = await w.run('--dry-run')

    expect(code).toBe(0)
    expect(w.called('ready')).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(0)
  })
})

describe('merge gate loop — --match-head-commit carries the judged head', () => {
  it('pins the head judged NOW, not the one the PR view reported at the start', async () => {
    const w = new FakeGitHub()
    // The PR view said H1; a push moved the head to H2 before the checks were judged.
    w.head = H2
    w.runs(H2, M2, 21)
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(mergeCalls(w)[0]).toContain('--match-head-commit')
    expect(matchedHead(w)).toBe(H2)
  })
})

describe('merge gate loop — draft and merge-outcome paths', () => {
  it('readies a draft, waits for the ready-for-review runs, then merges', async () => {
    const w = new FakeGitHub()
    w.isDraft = true
    w.headContains(H1, M2) // not behind: no pre-ready update
    w.runs(H1, M2, 11, 'skipping')
    // The ready_for_review runs appear 40 s after `gh pr ready`, finish at 6 min.
    w.onReady = (world) => {
      world.at(40_000, () => world.runs(H1, M2, 21, 'pending'))
      world.at(6 * 60_000, () => world.setBucket('pass'))
    }
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(w.called('ready')).toHaveLength(1)
    expect(text).toContain('waiting for the ready-for-review runs to start')
    expect(w.rollupAtMerge!.every((c) => c.jobId >= 21 && c.bucket === 'pass')).toBe(true)
  })

  it('converted_to_draft: a CANCELLED run of this head is not "fresh" — the gate waits for the ready-for-review runs, then merges', async () => {
    const w = new FakeGitHub()
    w.isDraft = true
    w.headContains(H1, M2)
    // The PR was ready, run R1 was in flight, converting it back to draft CANCELLED R1; the head is unchanged.
    w.runs(H1, M2, 11, 'cancel')
    w.onReady = (world) => {
      world.at(40_000, () => world.runs(H1, M2, 21, 'pending'))
      world.at(6 * 60_000, () => world.setBucket('pass'))
    }
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('waiting for the ready-for-review runs to start')
    expect(text).not.toContain('was cancelled')
    expect(w.rollupAtMerge!.every((c) => c.jobId >= 21 && c.bucket === 'pass')).toBe(true)
  })

  it('converted_to_draft: a cancelled run with no ready-for-review run ever starting is still refused (fails closed)', async () => {
    const w = new FakeGitHub()
    w.isDraft = true
    w.headContains(H1, M2)
    w.runs(H1, M2, 11, 'cancel')
    // onReady schedules nothing: the ready_for_review runs never appear.
    const { code, text } = await w.run()

    expect(code).not.toBe(0)
    expect(text).toContain('still no run for')
    expect(text).toContain('cancelled')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a merge that landed but that gh reported as failed exits 0 with a warning', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err('HTTP 502: Bad Gateway')
    w.mergeState = ok(JSON.stringify({ state: 'MERGED', mergeCommit: { oid: 'e'.repeat(40) } }))
    const { code, warned } = await w.run()

    expect(code).toBe(0)
    expect(warned).toContain('the merge landed, but `gh pr merge` reported an error')
  })
})

describe('merge gate loop — a draft that is behind main is updated BEFORE it is marked ready', () => {
  // The old head H1 has GREEN runs from an earlier ready period (they must never count), and its
  // draft-era runs are skipped. `gh pr update-branch` lands as H2 (contains M2) and — because the PR
  // is still a draft when the synchronize event fires — H2's first runs are draft-era 'skipping'
  // ones. The ready_for_review runs appear 60 s after `gh pr ready` and finish at 6 min.
  function behindDraft(w: FakeGitHub) {
    w.isDraft = true
    w.runs(H1, M1, 11, 'skipping')
    w.extraRuns = REQUIRED.map((name, i): ApiRun => ({
      id: 90 + i,
      name,
      head_sha: H1,
      status: 'completed',
      conclusion: 'success',
      started_at: isoAt(BASE_TIME),
      completed_at: isoAt(BASE_TIME + 1000),
      details_url: `https://github.com/ianjamila/eaglewatch/actions/runs/990${i}/job/${90 + i}`,
    }))
    w.jobs.set(90, { head: H1, log: checkoutLog(H1, M1) })
    w.jobs.set(91, { head: H1, log: checkoutLog(H1, M1) })
    w.onUpdate = (world) => {
      world.head = H2
      world.headContains(H2, M2)
      world.runs(H2, M2, 21, 'skipping')
      return ok()
    }
    w.onReady = (world) => {
      world.at(60_000, () => world.runs(H2, M2, 31, 'pending'))
      world.at(6 * 60_000, () => world.setBucket('pass'))
    }
  }
  const idx = (w: FakeGitHub, verb: string) => w.calls.findIndex((a) => a[0] === 'pr' && a[1] === verb)

  // A draft whose checks tested the CURRENT main (the PR-merge ref) but whose branch lacks the tip:
  // behind by the compare API, yet fresh by the log — so only the pre-ready update could change anything.
  function behindButFresh(w: FakeGitHub) {
    w.isDraft = true
    w.runs(H1, M2, 11, 'skipping')
    w.onReady = (world) => {
      world.at(30_000, () => world.runs(H1, M2, 41, 'pending'))
      world.at(3 * 60_000, () => world.setBucket('pass'))
    }
    w.onUpdate = () => {
      throw new Error('fake gh: update-branch must not be called')
    }
  }

  it('exactly one update-branch, BEFORE the single ready; the merge judges the NEW head\'s checks', async () => {
    const w = new FakeGitHub()
    behindDraft(w)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(1)
    expect(w.called('ready')).toHaveLength(1)
    expect(idx(w, 'update-branch')).toBeLessThan(idx(w, 'ready'))
    expect(text).toContain('PR is a draft and behind main')
    expect(text).toContain('git pull')
    expect(matchedHead(w)).toBe(H2)
    expect(w.rollupAtMerge!.every((c) => w.jobs.get(c.jobId)!.head === H2 && c.bucket === 'pass')).toBe(true)
    // The gate never needed its own loop update: the pre-ready one was the only update.
    expect(text).not.toContain('STALE')
  })

  it('the update counts toward --max-updates: with --max-updates=1 a later stale verdict blocks instead of updating again', async () => {
    const w = new FakeGitHub()
    behindDraft(w)
    // main moves on again while H2's ready_for_review runs are going.
    w.onReady = (world) => {
      world.at(60_000, () => world.runs(H2, M2, 31, 'pending'))
      world.at(2 * 60_000, () => {
        world.tip = M3
      })
      world.at(6 * 60_000, () => world.setBucket('pass'))
    }
    const { code, text } = await w.run('--max-updates=1')

    expect(code).toBe(1)
    expect(w.called('update-branch')).toHaveLength(1)
    expect(idx(w, 'update-branch')).toBeLessThan(idx(w, 'ready'))
    expect(text).toContain('main moved again after 1 branch update(s)')
    expect(text).toContain('the budget is 1')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('EVENT RACE: the new head\'s draft-era skipped runs are not judged — the gate waits for the ready-for-review runs', async () => {
    const w = new FakeGitHub()
    behindDraft(w)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(1)
    expect(idx(w, 'update-branch')).toBeLessThan(idx(w, 'ready'))
    expect(text).toContain('waiting for the ready-for-review runs to start')
    // The merge saw H2's finished ready-run (jobs 31+), never H2's skipped draft-era runs (21+) nor H1's greens (90+).
    expect(w.rollupAtMerge!.every((c) => c.jobId >= 31 && c.bucket === 'pass')).toBe(true)
    expect(w.rollupAtMerge!.every((c) => w.jobs.get(c.jobId)!.head === H2)).toBe(true)
    expect(w.sleeps.some(([, ms]) => ms >= 15_000)).toBe(true)
  })

  it('a draft that is NOT behind is readied as before — no update', async () => {
    const w = new FakeGitHub()
    behindButFresh(w)
    w.headContains(H1, M2)
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(w.called('ready')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H1)
  })

  it('GitHub saying BEHIND is enough on its own, even when the compare API says the head contains main', async () => {
    const w = new FakeGitHub()
    behindDraft(w)
    w.headContains(H1, M2)
    w.mergeStateStatus = 'BEHIND'
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(1)
    expect(idx(w, 'update-branch')).toBeLessThan(idx(w, 'ready'))
  })

  it('--no-update: no update, a NOTE says why, and the draft is readied as today', async () => {
    const w = new FakeGitHub()
    behindButFresh(w)
    const { code, text } = await w.run('--no-update')

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(w.called('ready')).toHaveLength(1)
    expect(text).toMatch(/NOTE .*draft is behind main.*\(--no-update\)/)
  })

  it('--expect-head: no update (the pin is the head), a NOTE says why', async () => {
    const w = new FakeGitHub()
    behindButFresh(w)
    const { code, text } = await w.run('--expect-head', H1)

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(w.called('ready')).toHaveLength(1)
    expect(text).toMatch(/NOTE .*draft is behind main.*--expect-head pins the head/)
    expect(matchedHead(w)).toBe(H1)
  })

  it('FINAL-HEAD APPROVAL: needs-human + human-approved with a valid receipt for this head → no update, the approval still counts at merge', async () => {
    const w = new FakeGitHub()
    behindButFresh(w)
    w.labels = ['needs-human', 'human-approved']
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(text).toMatch(/NOTE .*draft is behind main.*approval is recorded for this exact head/)
    expect(w.called('ready')).toHaveLength(1)
    // Merged on H1: the head the receipt was posted for.
    expect(matchedHead(w)).toBe(H1)
    expect(mergeCalls(w)).toHaveLength(1)
  })

  // Any approval label is a per-sha receipt (pipeline-guards removes one that has no receipt for the
  // current head), with or without needs-human: a hard-stop PR's Hard-stop scan needs human-approved
  // AFTER the final head, and test-change-approved steers Test integrity the same way.
  it.each([['human-approved'], ['test-change-approved']])('FINAL-HEAD APPROVAL: %s alone (no needs-human) → no pre-ready update', async (label) => {
    const w = new FakeGitHub()
    behindButFresh(w)
    w.labels = [label]
    const { text } = await w.run()

    expect(w.called('update-branch')).toHaveLength(0)
    expect(text).toMatch(/NOTE .*draft is behind main.*approval is recorded for this exact head/)
    expect(w.called('ready')).toHaveLength(1)
  })

  it('--dry-run on a behind draft says a real run would update first, then mark ready — and touches nothing', async () => {
    const w = new FakeGitHub()
    behindDraft(w)
    const { code, text } = await w.run('--dry-run')

    expect(code).toBe(0)
    expect(text).toContain('bring the branch up to date with main first, then mark it ready')
    expect(w.called('update-branch')).toHaveLength(0)
    expect(w.called('ready')).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('--dry-run on a draft that is not behind keeps the old message', async () => {
    const w = new FakeGitHub()
    behindButFresh(w)
    w.headContains(H1, M2)
    const { text } = await w.run('--dry-run')

    expect(text).toContain('A real run would mark it ready for review')
    expect(text).not.toContain('up to date')
  })

  it('an unreadable compare with a branch GitHub does not call BEHIND is not treated as behind', async () => {
    const w = new FakeGitHub()
    behindButFresh(w)
    w.compareFails = true
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(w.called('ready')).toHaveLength(1)
    expect(text).not.toContain('NOTE  the draft is behind')
  })
})

describe('merge gate loop — branch cleanup never touches the local checkout', () => {
  // `gh pr merge --delete-branch` also checks out the base branch LOCALLY, which
  // fails whenever another worktree holds main — routine here — and printed a
  // WARNING after every such merge although nothing was wrong. The gate now
  // never asks gh for local cleanup; the remote branch is GitHub's job
  // (delete_branch_on_merge), with a REST delete as the fallback.
  it('never passes --delete-branch to gh pr merge', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const { code, warned } = await w.run()

    expect(code).toBe(0)
    expect(mergeCalls(w)[0]).not.toContain('--delete-branch')
    expect(warned).toBe('')
  })

  it('leaves the remote branch alone when GitHub already deleted it', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    await w.run()

    expect(w.calls.filter((a) => a.includes('DELETE'))).toEqual([])
  })

  it('deletes the remote branch itself when GitHub did not (exact ref, not the prefix sibling)', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.remoteBranchAfterMerge = true
    const { code, warned } = await w.run()

    expect(code).toBe(0)
    const deletes = w.calls.filter((a) => a.includes('DELETE'))
    expect(deletes).toHaveLength(1)
    expect(deletes[0][deletes[0].length - 1]).toMatch(/git\/refs\/heads\/test\/branch$/)
    expect(w.remoteBranch).toBe(false)
    expect(warned).toBe('')
  })

  it('warns, but still exits 0, when the remote branch cannot be deleted', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.remoteBranchAfterMerge = true
    w.deleteFails = true
    const { code, warned } = await w.run()

    expect(code).toBe(0)
    expect(warned).toContain("remote branch 'test/branch' still exists")
  })

  it('warns, but still exits 0, when the remote branch state cannot be read', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.refsReadFails = true
    const { code, warned } = await w.run()

    expect(code).toBe(0)
    expect(warned).toContain("could not confirm the remote branch 'test/branch' was deleted")
    expect(w.calls.filter((a) => a.includes('DELETE'))).toEqual([])
  })

  it('a failed merge whose state cannot be read back exits 2 and says not to re-run blindly', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err('HTTP 502: Bad Gateway')
    w.mergeState = err('HTTP 502: Bad Gateway')
    const { code, text } = await w.run()

    expect(code).toBe(2)
    expect(text).toContain('do NOT just re-run this')
  })
})

describe('execGh — the real runner keeps gh stderr and the Node message apart', () => {
  // execFileSync throws this shape when gh exits non-zero.
  const thrown = (fields: Record<string, unknown>) =>
    Object.assign(new Error('Command failed: gh pr checks 1300'), fields)

  it('returns stdout on success', () => {
    const run = execGh((() => '[]') as never)
    expect(run(['pr', 'checks'])).toEqual({ ok: true, code: 0, out: '[]' })
  })

  it('a failure with empty stderr leaves err EMPTY — the message rides separately', () => {
    const run = execGh((() => {
      throw thrown({ status: 1, stdout: '', stderr: '' })
    }) as never)
    const res = run(['pr', 'checks'])
    expect(res).toMatchObject({ ok: false, code: 1, out: '', err: '' })
    expect(res.message).toContain('Command failed')
  })

  it('keeps stdout and stderr from a failed call (gh pr checks exits 8 with JSON)', () => {
    const run = execGh((() => {
      throw thrown({ status: 8, stdout: '[{"name":"x"}]', stderr: Buffer.from('pending') })
    }) as never)
    expect(run(['pr', 'checks'])).toMatchObject({ ok: false, code: 8, out: '[{"name":"x"}]', err: 'pending' })
  })
})

describe('merge gate loop — an empty failed read is not an error message', () => {
  it('gh pr checks failing with empty stdout AND stderr reads as "no checks" (exit 1), not an abort (exit 2)', async () => {
    const w = new FakeGitHub()
    const inner = w.gh
    w.gh = (args) =>
      args[0] === 'pr' && args[1] === 'checks'
        ? { ok: false, code: 1, out: '', err: '', message: 'Command failed: gh pr checks 1300' }
        : inner(args)
    const { code, stderr } = await w.run()

    expect(code).toBe(1)
    expect(stderr).toContain('expected check "Typecheck + Vitest" never reported')
  })

  it('a REQUIRED call that fails with empty stderr still names what failed', async () => {
    const w = new FakeGitHub()
    const inner = w.gh
    w.gh = (args) =>
      args[0] === 'auth'
        ? { ok: false, code: 1, out: '', err: '', message: 'spawn gh ENOENT' }
        : inner(args)
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(stderr).toContain('spawn gh ENOENT')
  })
})

// ── The latest completed run per check, from ALL runs on the head ───────────
// PR #1247 (2026-09-30): both "SQL arms" runs on head ae35c1a0 started at the
// same second — the draft run (completed, skipped, 08:28:50) and the ready run
// (completed, success, 08:31:27). `gh pr checks` de-duplicates by name on
// started_at, tied, and handed back the SKIPPED one; the gate blocked on "ended
// in state 'skipping'" and an empty commit was the only way out. These tests
// model that on the two checks a scripts/ change is obliged to report.
describe('merge gate loop — judges the latest completed run per check, not gh pr checks\' pick', () => {
  const TIE = '2026-09-30T08:28:59Z'
  const mk = (
    id: number,
    name: string,
    status: string,
    conclusion: string | null,
    completed: string | null,
    over: Partial<ApiRun> = {},
  ): ApiRun => ({
    id,
    name,
    head_sha: H1,
    status,
    conclusion,
    started_at: TIE,
    completed_at: completed,
    details_url: `https://github.com/ianjamila/eaglewatch/actions/runs/9${id}/job/${id}`,
    ...over,
  })

  /** Two runs per obliged check: the draft-era skip listed FIRST, then the ready run's result. */
  function tiedWorld(readyStatus: string, readyConclusion: string | null, readyCompleted: string | null) {
    const w = new FakeGitHub()
    w.headContains(H1, M2)
    const runs: ApiRun[] = []
    REQUIRED.forEach((name, i) => {
      runs.push(mk(900 + i, name, 'completed', 'skipped', '2026-09-30T08:28:50Z')) // draft run (higher id than the ready run's)
      runs.push(mk(20 + i, name, readyStatus, readyConclusion, readyCompleted)) // ready run
    })
    w.extraRuns = runs
    for (const r of runs) w.jobs.set(r.id, { head: H1, log: checkoutLog(H1, M2) })
    return w
  }

  it('the #1247 shape (tied started_at, skip completed earlier, success later) merges', async () => {
    const w = tiedWorld('completed', 'success', '2026-09-30T08:31:27Z')
    const { code, stderr } = await w.run()

    expect(stderr).not.toContain("ended in state 'SKIPPED'")
    expect(stderr).not.toContain('MERGE BLOCKED')
    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
  })

  it('a re-run still in progress outranks the older completed pass: the gate waits for it', async () => {
    const w = new FakeGitHub()
    w.headContains(H1, M2)
    const runs: ApiRun[] = []
    REQUIRED.forEach((name, i) => {
      runs.push(mk(100 + i, name, 'completed', 'success', '2026-09-30T08:10:00Z', { started_at: '2026-09-30T08:00:00Z' }))
      runs.push(mk(200 + i, name, 'in_progress', null, null, { started_at: '2026-09-30T08:20:00Z' })) // newer re-run
    })
    w.extraRuns = runs
    for (const r of runs) w.jobs.set(r.id, { head: H1, log: checkoutLog(H1, M2) })
    let mergedAt = -1
    w.onMerge = (world) => {
      mergedAt = world.t
      return ok(`✓ Squashed and merged pull request #${PR}`)
    }
    // The re-run finishes RED five minutes in: the older pass must not have won.
    w.at(5 * 60_000, () => {
      w.extraRuns = w.extraRuns.map((r) =>
        r.id >= 200 ? { ...r, status: 'completed', conclusion: 'failure', completed_at: '2026-09-30T08:25:00Z' } : r,
      )
    })
    const { code, text, stderr } = await w.run()

    expect(text).toContain('pending:')
    expect(code).toBe(1)
    expect(stderr).toContain('failed')
    expect(mergeCalls(w)).toHaveLength(0)
    expect(mergedAt).toBe(-1)
  })

  it('a re-run still in progress that finishes green is merged only after it finishes', async () => {
    const w = new FakeGitHub()
    w.headContains(H1, M2)
    const runs: ApiRun[] = []
    REQUIRED.forEach((name, i) => {
      runs.push(mk(100 + i, name, 'completed', 'success', '2026-09-30T08:10:00Z', { started_at: '2026-09-30T08:00:00Z' }))
      runs.push(mk(200 + i, name, 'in_progress', null, null, { started_at: '2026-09-30T08:20:00Z' }))
    })
    w.extraRuns = runs
    for (const r of runs) w.jobs.set(r.id, { head: H1, log: checkoutLog(H1, M2) })
    let mergedAt = -1
    w.onMerge = (world) => {
      mergedAt = world.t
      return ok(`✓ Squashed and merged pull request #${PR}`)
    }
    w.at(5 * 60_000, () => {
      w.extraRuns = w.extraRuns.map((r) =>
        r.id >= 200 ? { ...r, status: 'completed', conclusion: 'success', completed_at: '2026-09-30T08:25:00Z' } : r,
      )
    })
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(mergedAt).toBeGreaterThanOrEqual(5 * 60_000)
  })

  it('runs for an older SHA never stand in for the head\'s own checks', async () => {
    const w = new FakeGitHub()
    w.headContains(H1, M2)
    w.extraRuns = REQUIRED.map((name, i) =>
      mk(300 + i, name, 'completed', 'success', '2026-09-30T08:10:00Z', { head_sha: H2 }),
    )
    for (const r of w.extraRuns) w.jobs.set(r.id, { head: H2, log: checkoutLog(H2, M2) })
    const { code, stderr } = await w.run()

    expect(code).toBe(1)
    expect(stderr).toContain('never reported')
    expect(mergeCalls(w)).toHaveLength(0)
  })
})

describe('merge gate loop — legacy commit statuses (Vercel) are judged too', () => {
  const vercel = (state: string, id = 1): { head: string; status: ApiStatus } => ({
    head: H1,
    status: {
      id,
      context: 'Vercel',
      state,
      created_at: '2026-09-30T08:31:22Z',
      target_url: 'https://vercel.com/example-team-projects/eaglewatch/abc',
    },
  })
  const greenWorld = () => {
    const w = new FakeGitHub()
    w.headContains(H1, M2)
    w.runs(H1, M2, 11)
    return w
  }

  it('a failed Vercel deploy blocks the merge', async () => {
    const w = greenWorld()
    w.statuses = [vercel('failure')]
    const { code, stderr } = await w.run()
    expect(code).toBe(1)
    expect(stderr).toContain('check "Vercel" failed')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('an errored Vercel deploy blocks too', async () => {
    const w = greenWorld()
    w.statuses = [vercel('error')]
    expect((await w.run()).code).toBe(1)
  })

  it('a pending Vercel deploy is waited for, and merge happens only after it succeeds', async () => {
    const w = greenWorld()
    w.statuses = [vercel('pending', 1)]
    let mergedAt = -1
    w.onMerge = (world) => {
      mergedAt = world.t
      return ok('merged')
    }
    w.at(4 * 60_000, () => w.statuses.push(vercel('success', 2)))
    const { code, text } = await w.run()
    expect(text).toContain('pending: Vercel')
    expect(code).toBe(0)
    expect(mergedAt).toBeGreaterThanOrEqual(4 * 60_000)
  })

  it('a successful Vercel status passes and is listed', async () => {
    const w = greenWorld()
    w.statuses = [vercel('pending', 1), vercel('success', 2)]
    const { code, stdout } = await w.run()
    expect(code).toBe(0)
    expect(stdout).toMatch(/\[pass\s*\] Vercel/)
  })
})

describe('merge gate loop — the head moved between reading the checks and judging freshness', () => {
  it('re-reads and says so instead of pairing one head\'s checks with another head', async () => {
    const w = new FakeGitHub()
    w.headContains(H1, M2)
    w.headContains(H2, M2)
    w.runs(H1, M2, 11, 'pass')
    // A push lands right after the gate read H1's green checks: H2's runs exist and are green.
    const orig = w.gh
    let pushed = false
    w.gh = (args: string[]) => {
      const r = orig(args)
      if (!pushed && args[0] === 'api' && args.some((x) => /check-runs\?/.test(x))) {
        pushed = true
        w.head = H2
        w.runs(H2, M2, 21, 'pass')
      }
      return r
    }
    const { code, text } = await w.run()
    expect(text).toContain('HEAD MOVED')
    expect(code).toBe(0)
    expect(matchedHead(w)).toBe(H2)
  })

  it('blocks when the head will not hold still', async () => {
    const w = new FakeGitHub()
    w.headContains(H1, M2)
    // Every read of the checks finds the head one push further on.
    let n = 0
    const shas = ['2', '3', '4', '5', '6', '7', '8', '9'].map((c) => c.repeat(40))
    const orig = w.gh
    w.gh = (args: string[]) => {
      const r = orig(args)
      if (args[0] === 'api' && args.some((a) => /check-runs\?/.test(a))) {
        w.head = shas[n++ % shas.length]
        w.headContains(w.head, M2)
      }
      return r
    }
    w.runs(H1, M2, 11, 'pass')
    const { code, stderr } = await w.run()
    expect(code).toBe(1)
    expect(stderr).toContain('head kept moving')
    expect(mergeCalls(w)).toHaveLength(0)
  })
})

// ── Transient GitHub failures are retried; refusals never are ───────────────
// A 502 / timeout from GitHub says nothing about the PR, so the gate backs off
// (2 s, 5 s, 10 s) and asks again instead of stopping. A 4xx, a conflict, a
// "not mergeable" or a red check is GitHub's ANSWER and is never retried. The
// merge call is the dangerous one: a transient error there may mean the squash
// landed, so the PR state is read back before anything is repeated.
import { isTransientGhFailure, TRANSIENT_BACKOFF_MS } from '../lib/gh-transient.mjs'

/** Make the first `times` calls matching `match` fail with `res`; later ones pass through. */
function failFirst(w: FakeGitHub, match: (a: string[]) => boolean, times: number, res: Res) {
  const inner = w.gh
  let left = times
  w.gh = (args) => {
    if (match(args) && left > 0) {
      left--
      w.calls.push(args)
      return res
    }
    return inner(args)
  }
}
const isAuth = (a: string[]) => a[0] === 'auth'
const isPrView = (a: string[]) => a[0] === 'pr' && a[1] === 'view' && a.includes('number,title,state,isDraft,mergeable,mergeStateStatus,baseRefName,headRefName,headRefOid,labels')
const callsTo = (w: FakeGitHub, match: (a: string[]) => boolean) => w.calls.filter(match).length
const OPEN = ok(JSON.stringify({ state: 'OPEN', mergeCommit: null }))
const MERGED = ok(JSON.stringify({ state: 'MERGED', mergeCommit: { oid: 'e'.repeat(40) } }))
const ATTEMPTS = TRANSIENT_BACKOFF_MS.length + 1

describe('isTransientGhFailure — a conservative, explicit list', () => {
  it.each([
    'HTTP 502: Bad Gateway',
    'HTTP 503: Service Unavailable',
    'HTTP 504: Gateway Timeout',
    'Post "https://api.github.com/graphql": net/http: TLS handshake timeout',
    'read tcp 1.2.3.4:5->140.82.1.6:443: read: connection reset by peer',
    'dial tcp: lookup api.github.com: i/o timeout',
    'connect ETIMEDOUT 140.82.112.5:443',
    'read ECONNRESET',
    'getaddrinfo ENOTFOUND api.github.com',
    'GraphQL: Something went wrong while executing your query. (repository.pullRequest)',
    'Post "https://api.github.com/graphql": unexpected EOF',
  ])('retries: %s', (err) => {
    expect(isTransientGhFailure({ ok: false, code: 1, out: '', err })).toBe(true)
  })

  it.each([
    'HTTP 404: Not Found',
    'HTTP 422: Validation Failed',
    'HTTP 401: Bad credentials',
    'HTTP 403: Resource not accessible by integration',
    'HTTP 405: Pull Request is not mergeable',
    'GraphQL: Pull Request is not mergeable (mergePullRequest)',
    'Pull request has merge conflicts',
    'X Pull request #1 is not mergeable: the base branch policy prohibits the merge',
    'HTTP 409: Head branch was modified. Review and try the merge again.',
    'gh auth login required: you are not logged in',
    '',
  ])('never retries: %s', (err) => {
    expect(isTransientGhFailure({ ok: false, code: 1, out: '', err })).toBe(false)
  })

  it('a 4xx wins over a transient-looking word in the same message', () => {
    expect(isTransientGhFailure({ ok: false, code: 1, out: '', err: 'HTTP 422: request timeout is not a valid field' })).toBe(false)
  })

  it('a success is never transient', () => {
    expect(isTransientGhFailure({ ok: true, code: 0, out: '' })).toBe(false)
  })
})

describe('merge gate loop — transient GitHub failures are retried', () => {
  it('(a) a transient failure on a required call, then success: the gate proceeds and merges', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    failFirst(w, isAuth, 2, err('HTTP 503: Service Unavailable'))
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(callsTo(w, isAuth)).toBe(3)
    expect(mergeCalls(w)).toHaveLength(1)
  })

  it('(a) a transient failure resolving the PR is retried, not reported as "no PR"', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    failFirst(w, isPrView, 1, err('Post "https://api.github.com/graphql": net/http: TLS handshake timeout'))
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(callsTo(w, isPrView)).toBe(2)
  })

  it('backs off 2 s, 5 s, 10 s (the clock, not the test, does the waiting)', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    failFirst(w, isAuth, 3, err('HTTP 502: Bad Gateway'))
    const before = w.t
    await w.run()

    expect(TRANSIENT_BACKOFF_MS).toEqual([2_000, 5_000, 10_000])
    expect(w.t - before).toBeGreaterThanOrEqual(17_000)
  })

  it('(b) a persistent transient failure stops after the bounded attempts with a clear message', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    failFirst(w, isAuth, 99, err('HTTP 503: Service Unavailable'))
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(callsTo(w, isAuth)).toBe(ATTEMPTS)
    expect(stderr).toContain(`after ${ATTEMPTS} attempts`)
    expect(stderr).toContain('transient')
    expect(stderr).toContain('HTTP 503')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('(b) a persistent transient failure resolving the PR says GitHub is unreachable, not "no PR"', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    failFirst(w, isPrView, 99, err('HTTP 504: Gateway Timeout'))
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(callsTo(w, isPrView)).toBe(ATTEMPTS)
    expect(stderr).toContain(`after ${ATTEMPTS} attempts`)
    expect(stderr).not.toContain('no PR #')
  })
})

describe('merge gate loop — real refusals are never retried', () => {
  it('(c) a 404 on the PR lookup is asked once', async () => {
    const w = new FakeGitHub()
    failFirst(w, isPrView, 99, err('HTTP 404: Not Found'))
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(callsTo(w, isPrView)).toBe(1)
    expect(stderr).toContain('no PR #')
  })

  it('(c) an auth error is asked once', async () => {
    const w = new FakeGitHub()
    failFirst(w, isAuth, 99, err('HTTP 401: Bad credentials'))
    const { code } = await w.run()

    expect(code).toBe(2)
    expect(callsTo(w, isAuth)).toBe(1)
  })

  it('(c) a 422 / "not mergeable" merge is refused after ONE merge call, state read once', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err('GraphQL: Pull Request is not mergeable (mergePullRequest)')
    w.mergeState = OPEN
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(stderr).toContain('merge refused by GitHub')
  })

  it('(c) a red check blocks without any retry of the check reads', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11, 'fail')
    const { code, stderr } = await w.run()

    expect(code).toBe(1)
    expect(stderr).toContain('MERGE BLOCKED')
    expect(mergeCalls(w)).toHaveLength(0)
  })
})

describe('merge gate loop — a transient error on the merge itself reads the PR back first', () => {
  it('(d) merge errors transiently but the PR is MERGED: reports merged, ONE merge call', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err('HTTP 504: Gateway Timeout')
    w.mergeState = MERGED
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(text).toContain(`Merged PR #${PR}`)
  })

  it('merge errors transiently, the read-back says OPEN: merge is retried (head still pinned) and lands', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    let n = 0
    w.onMerge = () => {
      n++
      if (n === 1) {
        w.mergeState = OPEN
        return err('HTTP 502: Bad Gateway')
      }
      return ok(`✓ Squashed and merged pull request #${PR}`)
    }
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(2)
    for (const args of mergeCalls(w)) expect(args[args.indexOf('--match-head-commit') + 1]).toBe(H1)
  })

  it('merge keeps erroring transiently while the PR stays OPEN: stops after the bounded attempts, says so', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err('HTTP 503: Service Unavailable')
    w.mergeState = OPEN
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(mergeCalls(w)).toHaveLength(ATTEMPTS)
    expect(stderr).toContain(`after ${ATTEMPTS} attempts`)
    expect(stderr).toContain('still OPEN')
  })

  it('merge errors transiently and the state is unreadable: NO second merge call', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err('HTTP 502: Bad Gateway')
    w.mergeState = err('HTTP 502: Bad Gateway')
    const { code, text } = await w.run()

    expect(code).toBe(2)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(text).toContain('do NOT just re-run this')
  })

  it('a merge that is MERGED after a transient error is merged even when the error text is unrecognised', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err('something nobody has seen before')
    w.mergeState = MERGED
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
  })
})

// A transient merge failure with the PR still OPEN is repeated after a short backoff — but
// --match-head-commit pins only the PR head, not main or the labels. So the repeat goes back through
// the same checks / freshness / label validation as the first attempt (exactly as a rate-limited
// merge does), never straight into another `gh pr merge`.
describe('merge gate loop — a transient merge failure is re-judged before it is repeated', () => {
  const transientThenOk = (w: FakeGitHub, whileBackingOff: () => void) => {
    let n = 0
    w.onMerge = () => {
      n++
      if (n === 1) {
        w.mergeState = OPEN
        whileBackingOff()
        return err('HTTP 502: Bad Gateway')
      }
      return ok(`✓ Squashed and merged pull request #${PR}`)
    }
  }

  it('(a) main moves with a watched file during the backoff, --no-update: BLOCKED as stale, never merged again', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    transientThenOk(w, () => w.at(1_000, () => (w.tip = M3)))
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(stderr).toContain('older main')
  })

  it('(a) main moves during the backoff: the old head is NOT merged on the old base — branch updated, new head merged', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    transientThenOk(w, () => w.at(1_000, () => (w.tip = M3)))
    w.onUpdate = (world) => {
      world.head = H2
      world.headContains(H2, M3)
      world.at(0, () => world.runs(H2, M3, 21, 'pending'))
      world.at(60_000, () => world.setBucket('pass'))
      return ok()
    }
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('STALE')
    expect(w.called('update-branch')).toHaveLength(1)
    const merges = mergeCalls(w)
    expect(merges).toHaveLength(2)
    expect(merges[0][merges[0].indexOf('--match-head-commit') + 1]).toBe(H1)
    expect(merges[1][merges[1].indexOf('--match-head-commit') + 1]).toBe(H2)
  })

  it('(b) needs-human lands during the backoff: refused, the merge is not repeated', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    transientThenOk(w, () => w.at(1_000, () => (w.labels = ['needs-human'])))
    const { code, stderr } = await w.run()

    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(stderr).toContain('needs-human')
  })

  it('(c) nothing changes during the backoff: the repeat merges (no regression)', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    transientThenOk(w, () => {})
    const { code } = await w.run()

    expect(code).toBe(0)
    const merges = mergeCalls(w)
    expect(merges).toHaveLength(2)
    for (const args of merges) expect(args[args.indexOf('--match-head-commit') + 1]).toBe(H1)
  })

  it('persistent transient failures across re-judges still stop after the bounded attempts', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err('HTTP 503: Service Unavailable')
    w.mergeState = OPEN
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(mergeCalls(w)).toHaveLength(ATTEMPTS)
    expect(stderr).toContain(`after ${ATTEMPTS} attempts`)
  })
})

// ── The autonomous pipeline's merge (added 2026-10-06) ───────────────────────
//
// The ship pipeline merges with `npm run merge -- {pr} --no-update --expect-head
// {sha}` and signals "not this one" with labels. Everything below is about the two
// things that must hold no matter what happens while the gate waits: the head it
// merges is the head that was reviewed, and a label added at any point before the
// merge call still stops it. Each case asserts the MERGE CALL COUNT, not just the
// exit code — a refusal that still merged would otherwise look like a pass.

const lookup = (w: FakeGitHub) => w.calls.find((a) => a[0] === 'pr' && a[1] === 'view' && a.includes('--json') && a[a.indexOf('--json') + 1].startsWith('number,'))!
const READ_CHECKS = (w: FakeGitHub) => w.calls.some((a) => a.some((x) => /\/check-runs\?/.test(x)))
const SHORT = H1.slice(0, 7) // an abbreviated pin: refused (exit 2) since the 2026-10-06 security review

describe('merge gate — --expect-head pins the head', () => {
  it('a matching FULL sha merges, and the merge is pinned to that exact head', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const { code, text } = await w.run('--no-update', '--expect-head', H1)

    expect(code).toBe(0)
    expect(text).toContain(`head pinned by --expect-head ${H1}`)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(matchedHead(w)).toBe(H1)
  })

  it('REQUIRES the full 40-hex sha: an abbreviated pin is a usage error, however plausible — a 7-char prefix can be brute-forced (~2^28 commits)', async () => {
    for (const short of [SHORT, H1.slice(0, 12), H1.slice(0, 39)]) {
      const w = new FakeGitHub()
      w.runs(H1, M2, 11)
      const { code, stderr } = await w.run('--no-update', '--expect-head', short)

      expect(code, short).toBe(2)
      expect(stderr).toContain('FULL 40-hex')
      expect(mergeCalls(w)).toHaveLength(0)
    }
  })

  it('compares by EQUALITY: a head that merely shares a long prefix with the pin is refused', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const nearMiss = H1.slice(0, 39) + '0' // same 39 characters, different commit
    const { code, stderr } = await w.run('--no-update', '--expect-head', nearMiss)

    expect(code).toBe(1)
    expect(stderr).toContain("does not match the PR's head")
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('also reads `--expect-head=<sha>` and is case-insensitive about the hex', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    expect((await w.run(`--expect-head=${H1.toUpperCase()}`)).code).toBe(0)
    expect(matchedHead(w)).toBe(H1)
  })

  it('REFUSES when the head is not the one that was reviewed — before marking ready or waiting on anything', async () => {
    const w = new FakeGitHub()
    w.isDraft = true // a mismatch must not even cost a `gh pr ready` (which starts CI)
    w.runs(H1, M2, 11)
    const { code, stderr } = await w.run('--no-update', '--expect-head', 'f'.repeat(40))

    expect(code).toBe(1)
    expect(stderr).toContain('MERGE BLOCKED')
    expect(stderr).toContain('does not match the PR\'s head')
    expect(stderr).toContain('re-run with its sha')
    expect(w.called('ready')).toHaveLength(0)
    expect(READ_CHECKS(w)).toBe(false)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('REFUSES when a push lands while the checks are running — and the UNPINNED run merges the new head (the control)', async () => {
    const pushWhileWaiting = () => {
      const w = new FakeGitHub()
      w.runs(H1, M2, 11, 'pending')
      w.at(30_000, () => {
        w.head = H2
        w.headContains(H2, M2)
        w.runs(H2, M2, 21, 'pass')
      })
      return w
    }

    const pinned = pushWhileWaiting()
    const r = await pinned.run('--no-update', '--expect-head', H1)
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('pinned')
    expect(r.stderr).toContain(H1)
    expect(mergeCalls(pinned)).toHaveLength(0)

    // Same world without the pin: the gate follows the head, as it always has.
    const free = pushWhileWaiting()
    expect((await free.run('--no-update')).code).toBe(0)
    expect(matchedHead(free)).toBe(H2)
  })

  it('REFUSES when the head moves between the verdict and the merge call', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    // The gate's last look (headRefOid,labels) is the moment a late push shows up.
    w.onLabelsRead = (world) => {
      world.head = H2
    }
    const { code, stderr } = await w.run('--no-update', '--expect-head', H1)

    expect(code).toBe(1)
    expect(stderr).toContain('pushed to after the verdict')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('never updates the branch when the head is pinned, even without --no-update — an update IS a new head', async () => {
    const w = staleWorld() // H1 green against an older main
    updateLandsAsH2(w)
    const { code, stderr } = await w.run('--expect-head', H1)

    expect(code).toBe(1)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(stderr).toContain('--expect-head pins the head')
    expect(mergeCalls(w)).toHaveLength(0)
  })
})

describe('merge gate — --expect-head argument parsing', () => {
  it.each([
    ['sha before the PR number', ['--expect-head', H1, String(PR)]],
    ['sha after the PR number', [String(PR), '--expect-head', H1]],
    ['the = form before the PR number', [`--expect-head=${H1}`, String(PR)]],
    ['flags on both sides', ['--no-update', '--expect-head', H1, String(PR), '--dry-run']],
  ])('%s: the sha is the flag\'s value, the number is the PR', async (_n, argv) => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const { code } = await w.runArgv(argv)

    expect(code).toBe(0)
    // The PR lookup asked for #1300 — not for "abc…" (the old filter read the sha as the PR).
    expect(lookup(w)[2]).toBe(String(PR))
  })

  it.each([
    ['too short (6)', ['--expect-head', 'abc123']],
    ['abbreviated (7)', ['--expect-head', SHORT]],
    ['abbreviated (39)', ['--expect-head', H1.slice(0, 39)]],
    ['too long (41)', ['--expect-head', 'a'.repeat(41)]],
    ['not hex', ['--expect-head', 'zzzzzzzz']],
    ['missing', ['--expect-head']],
    ['swallowed by the next flag', ['--expect-head', '--dry-run']],
    ['empty after =', ['--expect-head=']],
    ['given twice', ['--expect-head', H1, '--expect-head', H1]],
  ])('a bad sha is a usage error (exit 2) before anything is read from GitHub: %s', async (_n, rest) => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const { code, stderr } = await w.runArgv([String(PR), ...rest])

    expect(code).toBe(2)
    expect(stderr).toMatch(/--expect-head/)
    expect(w.calls.filter((a) => a[0] === 'pr')).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('an UNKNOWN option is a usage error, not silently dropped (a typo\'d --expect-hed would merge unpinned)', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const { code, stderr } = await w.runArgv([String(PR), '--expect-hed', H1])

    expect(code).toBe(2)
    expect(stderr).toContain('unknown option --expect-hed')
    expect(mergeCalls(w)).toHaveLength(0)
  })
})

describe('merge gate — pipeline labels', () => {
  it.each([
    ['awaiting-review', ['awaiting-review'], '--remove-label awaiting-review'],
    ['pipeline-blocked', ['pipeline-blocked'], '--remove-label pipeline-blocked'],
    ['needs-human', ['needs-human'], '--add-label human-approved'],
    ['needs-human with the wrong approval', ['needs-human', 'human-approvedd'], '--add-label human-approved'],
    ['a label spelled with different case', ['Needs-Human'], '--add-label human-approved'],
    ['awaiting-review even WITH human-approved', ['awaiting-review', 'human-approved'], '--remove-label awaiting-review'],
    ['pipeline-blocked even WITH human-approved', ['pipeline-blocked', 'human-approved'], '--remove-label pipeline-blocked'],
  ])('%s refuses, says what to do, and never reads a check or merges', async (_n, labels, hint) => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.labels = labels
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('MERGE BLOCKED')
    expect(stderr).toContain(hint)
    expect(READ_CHECKS(w)).toBe(false) // refused up front, not after a 30 minute wait
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('needs-human WITH human-approved proceeds — the owner\'s approval path', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.labels = ['needs-human', 'human-approved']
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
  })

  it('human-approved alone, and unrelated labels, do not block', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.labels = ['human-approved', 'run-e2e', 'bug']
    expect((await w.run()).code).toBe(0)
  })

  it('a label added WHILE the checks were running still stops the merge', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11, 'pending')
    w.at(30_000, () => w.setBucket('pass'))
    // Clean when the gate started; `needs-human` lands before its last look.
    w.onLabelsRead = (world) => {
      world.labels = ['needs-human']
    }
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('needs-human')
    expect(w.labelReads).toBe(1)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('approval removed while waiting is caught too (needs-human + human-approved, then human-approved is taken off)', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.labels = ['needs-human', 'human-approved']
    w.onLabelsRead = (world) => {
      world.labels = ['needs-human']
    }
    const { code } = await w.run()

    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('an unreadable label list at the last look is NOT "no labels" — exit 2, nothing merged', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const real = w.gh
    w.gh = (args: string[]) =>
      args[0] === 'pr' && args[1] === 'view' && args.includes('headRefOid,labels') ? err('HTTP 500: Server Error') : real(args)
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(stderr).toContain('could not re-read')
    expect(mergeCalls(w)).toHaveLength(0)
  })
})

describe('merge gate — the pipeline-guards statuses and the docs-only PR', () => {
  it('a PR the pipeline never judged (no statuses) is blocked, and the message says how to get them', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.pipeline = 'none'
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('expected status "Test integrity" never reported')
    expect(stderr).toContain('expected status "Hard-stop scan" never reported')
    expect(stderr).toContain('add and remove a label')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  // Follows the switch: with ci.review_check on a PR owes the status; with it off no PR does (the Cross-model review
  // obligation itself is pinned in expected-checks-always-docs-only.test.ts).
  it('a head whose two guards are green but that has NO Cross-model review status is blocked exactly when REVIEW_CHECK is on', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.pipelineContexts = ['Test integrity', 'Hard-stop scan']
    const { code, stderr } = await w.run('--no-update')

    expect(stderr).not.toContain('expected status "Test integrity" never reported')
    expect(stderr).not.toContain('expected status "Hard-stop scan" never reported')
    if (REVIEW_CHECK) {
      expect(code).toBe(1)
      expect(stderr).toContain('expected status "Cross-model review" never reported')
      expect(mergeCalls(w)).toHaveLength(0)
    } else {
      expect(code).toBe(0)
    }
  })

  it('a red pipeline status blocks; a still-pending one is waited for, then judged', async () => {
    const red = new FakeGitHub()
    red.runs(H1, M2, 11)
    red.pipeline = 'failure'
    const r = await red.run('--no-update')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('"Test integrity" failed')

    const pending = new FakeGitHub()
    pending.runs(H1, M2, 11)
    pending.pipeline = 'pending'
    pending.at(45_000, () => {
      pending.pipeline = 'pass'
    })
    const p = await pending.run('--no-update')
    expect(p.code).toBe(0)
    expect(p.text).toContain(`pending: ${PIPELINE_STATUSES.join(', ')}`)
  })

  it('statuses are not bound through a job, so they never make a green PR read "NOT THIS HEAD"', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const { code, text } = await w.run('--no-update')

    expect(code).toBe(0)
    expect(text).not.toContain('NOT THIS HEAD')
    expect(text).toContain(`Required for these changes: ${[...REQUIRED, ...PIPELINE_STATUSES].join(', ')}`)
  })

  const skipTypecheck = (w: FakeGitHub) => {
    w.rollup = w.rollup.map((c) => (c.name === 'Typecheck + Vitest' ? { ...c, bucket: 'skipping' as Bucket } : c))
  }

  it('a docs-only PR IS obliged to Typecheck + Vitest — its job skips its own steps and reports success', async () => {
    const w = new FakeGitHub()
    w.prFiles = ['docs/ship-reports/x.html', 'README.md']
    w.runs(H1, M2, 11)
    const { code, text } = await w.run('--no-update')

    expect(code).toBe(0)
    expect(text).toContain(`Required for these changes: ${[...REQUIRED, ...PIPELINE_STATUSES].join(', ')}`)
  })

  it.each([
    ['a docs-only PR', ['docs/x.md', 'README.md'], null],
    ['CLAUDE.md is code here', ['docs/x.md', 'CLAUDE.md'], null],
    ['a code file beside the docs', ['docs/x.md', 'lib/x.ts'], null],
  ])('%s: a SKIPPED Typecheck + Vitest blocks — a skip on an obliged name is a draft-era leftover', async (_n, files) => {
    const w = new FakeGitHub()
    w.prFiles = files
    w.runs(H1, M2, 11)
    skipTypecheck(w)
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toMatch(/"Typecheck \+ Vitest" ended in state 'SKIPPED'/)
    expect(mergeCalls(w)).toHaveLength(0)
  })
})

// ── Whose word counts for a pipeline status (security review, 2026-10-06) ───
//
// "Test integrity" / "Hard-stop scan" are commit statuses, and any token that can
// write the repo can post one. Three layers, each pinned from BOTH sides — the
// spoof is refused AND the genuine status still merges — because a check that
// refuses everything would pass the refusals just as well:
//   1. creator must be github-actions[bot];
//   2. the status's run must be the registered workflow, on pull_request_target,
//      from a source commit on main;
//   3. and must be ABOUT this PR, head and base, and have been running when the
//      status was posted.

const BOT_LOGIN = 'github-actions[bot]'
const spoof = (head: string, context: string, state: string, creator: string | null, id: number, extra: Partial<ApiStatus> = {}) => ({
  head,
  status: {
    id,
    context,
    state,
    // later than the genuine ones (BASE_TIME), so "latest wins" would pick it
    created_at: new Date(BASE_TIME + 30_000).toISOString().replace('.000Z', 'Z'),
    target_url: 'https://github.com/ianjamila/eaglewatch/actions/runs/1',
    ...(creator ? { creator: { login: creator } } : {}),
    ...extra,
  } as ApiStatus,
})
const runReads = (w: FakeGitHub) => w.calls.filter((a) => a.some((x) => /\/actions\/runs\/\d+$/.test(x)))

describe('merge gate — a status counts only if the Actions bot posted it', () => {
  it('a spoofed SUCCESS from the owner does not satisfy a guard that never reported', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.pipeline = 'none'
    w.statuses.push(spoof(H1, 'Hard-stop scan', 'success', 'ianjamila', 1), spoof(H1, 'Test integrity', 'success', 'ianjamila', 2))
    const { code, stderr, warned } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('expected status "Hard-stop scan" never reported')
    expect(warned).toContain('"ianjamila"')
    expect(warned).toContain('not github-actions[bot]')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a LATER spoofed success cannot shadow the real failure underneath it', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.pipeline = 'failure'
    w.statuses.push(spoof(H1, 'Hard-stop scan', 'success', 'ianjamila', 1))
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('"Hard-stop scan" failed')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a status with NO creator at all is untrusted too', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.pipeline = 'none'
    w.statuses.push(spoof(H1, 'Test integrity', 'success', null, 1), spoof(H1, 'Hard-stop scan', 'success', null, 2))
    expect((await w.run('--no-update')).code).toBe(1)
  })

  it('a spoofed FAILURE is ignored (and named) — the real green stands; it carries no verdict, only noise', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.statuses.push(spoof(H1, 'Hard-stop scan', 'failure', 'someone-else', 1))
    const { code, warned } = await w.run('--no-update')

    expect(code).toBe(0)
    expect(warned).toContain('"someone-else"')
  })

  it('statuses on OTHER contexts (Vercel) are not subject to the rule', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.statuses.push(spoof(H1, 'Vercel', 'failure', 'vercel[bot]', 1))
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1) // a red Vercel status still blocks, as it always did
    expect(stderr).toContain('"Vercel" failed')
  })

  it('the genuine bot statuses merge, naming no warning (the control)', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const { code, warned } = await w.run('--no-update')
    expect(code).toBe(0)
    expect(warned).toBe('')
  })
})

describe('merge gate — a bot status must come from the main-reachable pipeline-guards run, about THIS PR', () => {
  const blockedWith = async (setup: (w: FakeGitHub) => void, needle: RegExp | string) => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    setup(w)
    const r = await w.run('--no-update')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('never reported')
    expect(r.warned).toMatch(needle)
    expect(mergeCalls(w)).toHaveLength(0)
  }

  it('REFUSES a run of another workflow', () => blockedWith((w) => (w.runPatch = { path: '.github/workflows/evil.yml' }), /workflow \.github\/workflows\/evil\.yml, not \.github\/workflows\/pipeline-guards\.yml/))
  it('strips a trailing @ref off the run path (the control: it is still accepted)', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.runPatch = { path: '.github/workflows/pipeline-guards.yml@refs/heads/main' }
    expect((await w.run('--no-update')).code).toBe(0)
  })
  it('REFUSES a run that is not pull_request_target', () => blockedWith((w) => (w.runPatch = { event: 'push' }), /triggered by push, not pull_request_target/))
  it.each([['diverged'], ['behind'], ['garbage'], ['']])(
    'REFUSES a workflow source commit that is not an ancestor of main (compare says %j)',
    (status) => blockedWith((w) => (w.pipelineSourceStatus = status), /not on the default branch/),
  )
  it.each([['identical'], ['ahead']])('accepts a source commit that is main (%s) or behind main', async (status) => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.pipelineSourceStatus = status
    expect((await w.run('--no-update')).code).toBe(0)
  })
  it('REFUSES (fail closed) when the run cannot be read', () => blockedWith((w) => (w.runPatch = 'unreadable'), /could not be verified \(HTTP 404/))
  it('REFUSES (fail closed) when the compare against main cannot be read', () => blockedWith((w) => (w.pipelineSourceStatus = 'unreadable'), /could not be verified \(HTTP 502/))
  it('REFUSES a target_url that is not an Actions run URL', () => blockedWith((w) => (w.pipelineTargetUrl = 'https://example.com/run/1'), /not an Actions run URL/))

  // target_url is chosen by whoever posts: a spoof can point at ANY genuine run.
  it("REFUSES another PR's genuine run", () =>
    blockedWith((w) => (w.runPatch = { pull_requests: [{ number: 4, head: { sha: H1 }, base: { ref: 'main', sha: PIPELINE_SRC } }] }), /not about PR #1300/))
  it("REFUSES a genuine run for another HEAD of this PR", () =>
    blockedWith((w) => (w.runPatch = { pull_requests: [{ number: PR, head: { sha: H3 }, base: { ref: 'main', sha: PIPELINE_SRC } }] }), /not about PR #1300/))
  it('REFUSES a run whose PR was not into main', () =>
    blockedWith((w) => (w.runPatch = { pull_requests: [{ number: PR, head: { sha: H1 }, base: { ref: 'x', sha: PIPELINE_SRC } }] }), /not about PR #1300/))
  it('REFUSES a run that lists no pull request (a fork PR) — fail closed', () => blockedWith((w) => (w.runPatch = { pull_requests: [] }), /lists no pull request/))
  it('REFUSES (fail closed) a run whose PR entry carries no base sha', () =>
    blockedWith((w) => (w.runPatch = { pull_requests: [{ number: PR, head: { sha: H1 }, base: { ref: 'main' } }] }), /entry has no base sha/))
  it("judges the source by the PR entry's base.sha, never the run's head_sha (the PR head, not on main)", async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    expect((await w.run('--no-update')).code).toBe(0)
    const sources = w.calls.flat().filter((x) => /\/compare\/[0-9a-f]{40}\.\.\.main$/.test(x))
    expect(sources.length).toBeGreaterThan(0)
    expect(sources.every((x) => x.includes(`compare/${PIPELINE_SRC}...main`))).toBe(true)
  })
  it('REFUSES a run that judged another head (pull_request_target records the PR head as head_sha)', () =>
    blockedWith((w) => (w.runPatch = { head_sha: H3 }), /the run judged 3333333, not 1111111/))
  it('REFUSES a run that also lists a PR into another branch with the same head (it may have run that branch\'s workflow file)', () =>
    blockedWith((w) => (w.runPatch = { pull_requests: [{ number: PR, head: { sha: H1 }, base: { ref: 'main', sha: PIPELINE_SRC } }, { number: 4, head: { sha: H1 }, base: { ref: 'x', sha: PIPELINE_SRC } }] }), /also about PR #4 into x/))
  it('REFUSES a status posted AFTER its run had ended', () =>
    blockedWith((w) => (w.runPatch = { updated_at: new Date(BASE_TIME - 60_000).toISOString().replace('.000Z', 'Z') }), /outside the run's window/))
  it('REFUSES a status posted BEFORE its run started', () =>
    blockedWith((w) => (w.runPatch = { created_at: new Date(BASE_TIME + 120_000).toISOString().replace('.000Z', 'Z'), updated_at: new Date(BASE_TIME + 180_000).toISOString().replace('.000Z', 'Z') }), /outside the run's window/))
  it('accepts a status a few seconds past the run\'s update (the slack), refuses well past it', async () => {
    const near = new FakeGitHub()
    near.runs(H1, M2, 11)
    near.runPatch = { updated_at: new Date(BASE_TIME - 5_000).toISOString().replace('.000Z', 'Z') }
    expect((await near.run('--no-update')).code).toBe(0)
  })
  it('REFUSES a run with no readable timestamps', () => blockedWith((w) => (w.runPatch = { created_at: null }), /outside the run's window/))

  // Task item: the vendored rules beyond the old ones — attempt 1, and the run's own VERDICT ARTIFACT.
  it('REFUSES a re-run (attempt 2): a re-run can execute an older guard revision', () =>
    blockedWith((w) => (w.runPatch = { run_attempt: 2 }), /attempt 2: re-runs never count/))
  it('REFUSES a run whose attempt is unreadable', () => blockedWith((w) => (w.runPatch = { run_attempt: null }), /attempt \(unknown\)/))
  it('REFUSES a success whose run carries NO verdict artifact (still running, cancelled, deleted, or a spoofing run)', () =>
    blockedWith((w) => (w.artifacts = 'none'), /carries no verdict artifact for 1111111/))
  it('REFUSES (fail closed) when the run\'s artifacts cannot be read', () =>
    blockedWith((w) => (w.artifacts = 'unreadable'), /artifacts could not be read \(HTTP 502/))
  it('REFUSES a success whose only artifact belongs to ANOTHER head', () =>
    blockedWith((w) => (w.artifacts = [`pipeline-verdict_v1_${H3}_success_success`]), /carries no verdict artifact for 1111111/))
  it('REFUSES an artifact name it does not recognise', () =>
    blockedWith((w) => (w.artifacts = ['pipeline-verdict_v2_whatever', 'coverage']), /carries no verdict artifact/))
  it('REFUSES a "Test integrity" success whose artifact says integrity FAILED — the other context, still backed, stays trusted', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.artifactStates = ['failure', 'success']
    const r = await w.run('--no-update')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('expected status "Test integrity" never reported')
    expect(r.stderr).not.toContain('expected status "Hard-stop scan" never reported')
    expect(r.warned).toMatch(/"Test integrity" status \(success\).*verdict for integrity is failure, not success/)
    expect(mergeCalls(w)).toHaveLength(0)
  })
  it('REFUSES a "Hard-stop scan" success whose artifact says hardstops ERRORED', () =>
    blockedWith((w) => (w.artifactStates = ['success', 'error']), /verdict for hardstops is error, not success/))
  it('a failure status needs no artifact to BLOCK (only a success is backed by one) — and its provenance is still checked', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.pipeline = 'failure'
    w.artifacts = 'none'
    const r = await w.run('--no-update')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('"Hard-stop scan" failed')
    const spoof = new FakeGitHub()
    spoof.runs(H1, M2, 11)
    spoof.pipeline = 'failure'
    spoof.runPatch = { path: '.github/workflows/evil.yml' }
    const r2 = await spoof.run('--no-update')
    expect(r2.stderr).toContain('never reported') // the unverified failure is ignored (named in a warning), the guard is absent
    expect(r2.warned).toMatch(/evil\.yml/)
  })

  it('re-reads the (mutable) run on every poll, but asks about main ONLY ONCE — ancestry is immutable', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11, 'pending')
    w.at(60_000, () => w.setBucket('pass'))
    const { code } = await w.run('--no-update')

    expect(code).toBe(0)
    expect(runReads(w).length).toBeGreaterThan(2) // one per poll, never a stale first read
    expect(w.calls.filter((a) => a.some((x) => /\/compare\/[0-9a-f]{40}\.\.\.main$/.test(x)))).toHaveLength(1)
  })
})

// ── `needs-human` is waived only by an APPROVER's human-approved, not by the label's presence ──

describe('merge gate — human-approved must have been applied by an approver, and recorded as a verified receipt on this head', () => {
  const labelled = (w: FakeGitHub) => {
    w.runs(H1, M2, 11)
    w.labels = ['needs-human', 'human-approved']
  }
  const ev = (actor: string | null, id = 1, created_at = '2026-10-06T09:00:00Z') => ({ id, created_at, label: 'human-approved', actor })

  it('approved by the OWNER proceeds (case-insensitively)', async () => {
    const w = new FakeGitHub()
    labelled(w)
    w.labelEvents = [ev('IanJamila')]
    expect((await w.run('--no-update')).code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
  })

  it('approved by a NON-approver is blocked, naming who and who may', async () => {
    const w = new FakeGitHub()
    labelled(w)
    w.labelEvents = [ev('agent-bot')]
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('"agent-bot", who is not an approver (ianjamila)')
    expect(READ_CHECKS(w)).toBe(false)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('the LATEST labeled event decides: owner then a stranger is blocked; a stranger then the owner proceeds', async () => {
    const stranger = new FakeGitHub()
    labelled(stranger)
    stranger.labelEvents = [ev('ianjamila', 1, '2026-10-06T09:00:00Z'), ev('agent-bot', 2, '2026-10-06T10:00:00Z')]
    expect((await stranger.run('--no-update')).code).toBe(1)

    const owner = new FakeGitHub()
    labelled(owner)
    owner.labelEvents = [ev('agent-bot', 1, '2026-10-06T09:00:00Z'), ev('ianjamila', 2, '2026-10-06T10:00:00Z')]
    expect((await owner.run('--no-update')).code).toBe(0)
  })

  it.each([
    ['events unreadable', (w: FakeGitHub) => (w.labelEvents = 'unreadable'), /could not read the PR's label events/],
    ['no labeled event for the label', (w: FakeGitHub) => (w.labelEvents = []), /no `human-approved` labeled event/],
    ['an actor GitHub no longer knows', (w: FakeGitHub) => (w.labelEvents = [ev(null)]), /unknown actor/],
    ['the repository owner cannot be read', (w: FakeGitHub) => (w.owner = 'unreadable'), /could not read the repository owner/],
    ['an org-owned repo with no configured approvers', (w: FakeGitHub) => (w.owner = { login: 'acme', type: 'Organization' }), /ci\.approvers lists nobody/],
  ])('FAILS CLOSED: %s', async (_n, setup, why) => {
    const w = new FakeGitHub()
    labelled(w)
    setup(w)
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toMatch(why)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  // ── A configured list (ci.approvers) decides on its own: the repo owner is not consulted ─────
  // The owner lookup itself (checks-read.mjs also reads repos/{owner}/{repo}, for `.full_name`, which is not this).
  const readsOwner = (w: FakeGitHub) => w.calls.some((a) => a.includes('repos/{owner}/{repo}') && a.some((x) => x.includes('.owner.')))
  const org = { login: 'eaglewatch-ph', type: 'Organization' }

  it('a LISTED approver proceeds on an org-owned repo (case-insensitively), without reading the owner', async () => {
    const w = new FakeGitHub()
    labelled(w)
    w.owner = org
    w.approvers = ['IanJamila']
    w.labelEvents = [ev('ianjamila')]

    expect((await w.run('--no-update')).code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(readsOwner(w)).toBe(false)
  })

  it('a configured list refuses anyone not on it, the repo owner included, naming who may', async () => {
    const w = new FakeGitHub()
    labelled(w)
    w.approvers = ['someone-else']
    w.labelEvents = [ev('ianjamila')]
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('"ianjamila", who is not an approver (someone-else)')
    expect(mergeCalls(w)).toHaveLength(0)
    expect(readsOwner(w)).toBe(false)
  })

  it('without an explicit list the gate uses CONFIGURED_APPROVERS, as the CLI does: the owner is approved on the org-owned repo', async () => {
    const approved = new FakeGitHub()
    labelled(approved)
    approved.owner = org
    approved.approvers = undefined
    approved.labelEvents = [ev('ianjamila')]
    expect((await approved.run('--no-update')).code).toBe(0)
    expect(mergeCalls(approved)).toHaveLength(1)

    const stranger = new FakeGitHub()
    labelled(stranger)
    stranger.owner = org
    stranger.approvers = undefined
    stranger.labelEvents = [ev('agent-bot')]
    const { code, stderr } = await stranger.run('--no-update')
    expect(code).toBe(1)
    expect(stderr).toContain('"agent-bot", who is not an approver (ianjamila)')
    expect(mergeCalls(stranger)).toHaveLength(0)
  })

  // ── The receipt: the labeled event's actor alone is no longer enough ──────────────────────────
  const blockedByReceipt = async (setup: (w: FakeGitHub) => void, why: RegExp) => {
    const w = new FakeGitHub()
    labelled(w)
    w.labelEvents = [ev('ianjamila')]
    setup(w)
    const { code, stderr } = await w.run('--no-update')
    expect(code).toBe(1)
    expect(stderr).toContain('the approval does not count')
    expect(stderr).toMatch(why)
    expect(mergeCalls(w)).toHaveLength(0)
  }

  it('an approver\'s label WITH a verified receipt on this head waives needs-human (the receipt is actually read)', async () => {
    const w = new FakeGitHub()
    labelled(w)
    w.labelEvents = [ev('ianjamila')]
    const { code } = await w.run('--no-update')
    expect(code).toBe(0)
    expect(w.calls.some((a) => a.some((x) => new RegExp(`/actions/runs/${receiptRunIdFor(H1)}/artifacts`).test(x)))).toBe(true)
    expect(matchedHead(w)).toBe(H1)
  })

  it('an approver\'s label with NO receipt anywhere is blocked, naming the missing receipt and what to do', async () => {
    await blockedByReceipt((w) => (w.receipt = 'none'), /no verified `pipeline-approval: human-approved` receipt is recorded on head 111111111111.* re-apply the label/)
  })

  it('a receipt on an OLDER head does not cover this one (receipts are per sha)', async () => {
    await blockedByReceipt((w) => (w.receipt = { forHead: H2 }), /no verified `pipeline-approval: human-approved` receipt is recorded on head 111111111111/)
  })

  it('a receipt whose verdict artifact names ANOTHER login is blocked', async () => {
    await blockedByReceipt((w) => (w.receipt = { artifactLogin: 'agent-bot' }), /does not record human-approved approved by ianjamila/)
  })

  it('a receipt whose verdict artifact names ANOTHER label is blocked', async () => {
    await blockedByReceipt((w) => (w.receipt = { artifactLabel: 'test-change-approved' }), /does not record human-approved approved by ianjamila/)
  })

  it('a receipt whose run carries NO verdict artifact is blocked', async () => {
    await blockedByReceipt((w) => (w.receipt = { artifacts: 'none' }), /carries no verdict artifact/)
  })

  it('a receipt pointing at a GENUINE guard run (posted at another time, no receipt in its artifact) is blocked', async () => {
    // the run is genuine, about this PR and head, attempt 1 — but it ran on 09-30, not when the label was applied
    await blockedByReceipt((w) => (w.receipt = { targetUrl: runUrlFor(H1) }), /outside the run's window|does not record human-approved/)
  })

  it.each([
    ['a re-run (attempt 2)', { run_attempt: 2 }, /attempt 2: re-runs never count/],
    ['another workflow', { path: '.github/workflows/evil.yml' }, /workflow \.github\/workflows\/evil\.yml/],
    ['a push-triggered run', { event: 'push' }, /triggered by push/],
    ['a run about another PR', { pull_requests: [{ number: 4, head: { sha: H1 }, base: { ref: 'main', sha: PIPELINE_SRC } }] }, /not about PR #1300/],
    ['a run into a side branch', { pull_requests: [{ number: PR, head: { sha: H1 }, base: { ref: 'x', sha: PIPELINE_SRC } }] }, /not about PR #1300/],
    ['a run that ended long before the receipt', { updated_at: '2026-10-06T08:00:00Z', created_at: '2026-10-06T07:59:00Z' }, /outside the run's window/],
    ['a run that cannot be read', 'unreadable', /could not be verified/],
  ] as [string, Record<string, unknown> | 'unreadable', RegExp][])('a SPOOFED receipt run is ignored: %s', async (_n, runPatch, why) => {
    await blockedByReceipt((w) => (w.receipt = { runPatch }), why)
  })

  it('a receipt posted by a PERSON\'s token (not github-actions[bot]) is ignored', async () => {
    await blockedByReceipt((w) => (w.receipt = { creator: 'ianjamila' }), /posted by "ianjamila", not github-actions\[bot\]/)
  })

  it('a receipt older than the latest labeling answers an earlier event and is ignored', async () => {
    await blockedByReceipt((w) => (w.receipt = { createdAt: Date.parse('2026-10-06T08:59:00Z') }), /older than the latest labeling/)
  })

  it('a receipt whose description names someone else is ignored', async () => {
    await blockedByReceipt((w) => (w.receipt = { description: 'human-approved approved by agent-bot' }), /description does not name this label and the approver/)
  })

  it('a receipt that is not a SUCCESS is not a receipt', async () => {
    await blockedByReceipt((w) => (w.receipt = { state: 'pending' }), /no verified `pipeline-approval: human-approved` receipt is recorded/)
  })

  it('the receipt must be for the latest labeler: owner then stranger re-label is blocked on the actor first; owner re-label gets a fresh receipt', async () => {
    const w = new FakeGitHub()
    labelled(w)
    // the owner labeled twice (the label was removed and re-added); the receipt answers the LATEST one
    w.labelEvents = [ev('ianjamila', 1, '2026-10-06T09:00:00Z'), ev('ianjamila', 2, '2026-10-06T12:00:00Z')]
    expect((await w.run('--no-update')).code).toBe(0)

    const stale = new FakeGitHub()
    labelled(stale)
    stale.labelEvents = [ev('ianjamila', 1, '2026-10-06T09:00:00Z'), ev('ianjamila', 2, '2026-10-06T12:00:00Z')]
    stale.receipt = { createdAt: Date.parse('2026-10-06T09:00:02Z') } // only the FIRST labeling was recorded
    const r = await stale.run('--no-update')
    expect(r.code).toBe(1)
    expect(r.stderr).toMatch(/older than the latest labeling/)
  })

  it('a receipt is re-checked at the last look: a forged one added after the first look does not matter, a vanished one blocks', async () => {
    const w = new FakeGitHub()
    labelled(w)
    w.labelEvents = [ev('ianjamila')]
    w.onLabelsRead = (world) => {
      world.receipt = 'none'
    }
    const { code } = await w.run('--no-update')
    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('reads no receipt at all when the PR is not needs-human', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.labels = ['human-approved']
    await w.run('--no-update')
    expect(w.calls.some((a) => a.some((x) => new RegExp(`/actions/runs/${receiptRunIdFor(H1)}\\b`).test(x)))).toBe(false)
  })

  it('is re-checked at the last look: an approval swapped for a stranger\'s while the checks ran blocks', async () => {
    const w = new FakeGitHub()
    labelled(w)
    w.labelEvents = [ev('ianjamila', 1)]
    w.onLabelsRead = (world) => {
      world.labelEvents = [ev('ianjamila', 1), ev('agent-bot', 2, '2026-10-06T11:00:00Z')]
    }
    const { code } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('an approved needs-human PR still needs the Hard-stop scan green for THIS head (the timing half)', async () => {
    const w = new FakeGitHub()
    labelled(w)
    w.labelEvents = [ev('ianjamila')]
    w.pipeline = 'failure'
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('"Hard-stop scan" failed')
  })

  it('reads no events at all when the PR is not needs-human (no needless API calls)', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.labels = ['human-approved']
    await w.run('--no-update')
    expect(w.calls.some((a) => a.some((x) => /\/events/.test(x)))).toBe(false)
  })

  it('CONFIGURED_APPROVERS mirrors .claude/pipeline.yml ci.approvers (empty = the repo owner)', async () => {
    const { CONFIGURED_APPROVERS } = await import('../lib/merge-gate.mjs')
    const yml = (await import('node:fs')).readFileSync('.claude/pipeline.yml', 'utf8')
    const m = /^\s*approvers:\s*\[([^\]]*)\]/m.exec(yml)
    expect(m, 'ci.approvers not found in .claude/pipeline.yml').not.toBeNull()
    const listed = m![1].split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
    expect([...CONFIGURED_APPROVERS]).toEqual(listed)
  })
})

// ── A pipeline verdict comes from verified STATUSES only (Codex review, 2026-10-06) ──
//
// The gate merges check runs and statuses into one list by name and collapseByName
// keeps the later row — the check run. So a JOB named "Hard-stop scan" used to replace
// the genuine status. Decision (documented in expected-checks.mjs): for a
// reportedBy:'status' name, a check run is IGNORED (with a warning) and can never
// satisfy or shadow the verdict; a FAILED or CANCELLED one is kept and blocks — a red
// job of that name can stop a merge, never allow one.

const sameNameRun = (head: string, name: string, conclusion: string, id = 900): ApiRun => ({
  id,
  name,
  head_sha: head,
  status: 'completed',
  conclusion,
  started_at: new Date(BASE_TIME).toISOString().replace('.000Z', 'Z'),
  completed_at: new Date(BASE_TIME + 1000).toISOString().replace('.000Z', 'Z'),
  details_url: `https://github.com/ianjamila/eaglewatch/actions/runs/9${id}/job/${id}`,
})

describe('merge gate — a same-name check run never stands in for a pipeline status', () => {
  it('a genuine FAILING status + a same-name SUCCESSFUL check run is blocked', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.pipeline = 'failure'
    w.extraRuns = [sameNameRun(H1, 'Hard-stop scan', 'success')]
    const { code, stderr, warned } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('"Hard-stop scan" failed')
    expect(warned).toContain('ignored a check run named "Hard-stop scan"')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a MISSING status + same-name successful check runs is "never reported"', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.pipeline = 'none'
    w.extraRuns = [sameNameRun(H1, 'Hard-stop scan', 'success', 901), sameNameRun(H1, 'Test integrity', 'success', 902)]
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('expected status "Hard-stop scan" never reported')
    expect(stderr).toContain('expected status "Test integrity" never reported')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a genuine success + a same-name FAILING check run is BLOCKED — the fail-safe direction', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.extraRuns = [sameNameRun(H1, 'Test integrity', 'failure')]
    const { code, stderr, warned } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('"Test integrity" failed')
    expect(warned).toContain('kept as a blocker')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a genuine success + a same-name SUCCESSFUL check run still merges, naming the ignored run (the control)', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.extraRuns = [sameNameRun(H1, 'Test integrity', 'success')]
    const { code, warned } = await w.run('--no-update')

    expect(code).toBe(0)
    expect(warned).toContain('ignored a check run named "Test integrity"')
  })
})

// ── The run is MUTABLE: judge the latest status against a fresh read of it ──────

describe('merge gate — provenance follows the run as it changes', () => {
  const at = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z')
  const botStatus = (head: string, state: string, createdAtMs: number, id: number, runUrl = runUrlFor(head)) => ({
    head,
    status: {
      id,
      context: 'Hard-stop scan',
      state,
      created_at: at(createdAtMs),
      target_url: runUrl,
      creator: { login: BOT_LOGIN },
    } as ApiStatus,
  })

  it('a status posted AFTER the first read of a still-running run is accepted once the run is re-read', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11, 'pending')
    w.pipeline = 'pending' // the pipeline is still evaluating at the first poll (posted at BASE_TIME)
    w.at(30_000, () => {
      w.pipeline = 'pass'
      w.pipelineStatusAt = BASE_TIME + 200_000 // well past the window the FIRST read of the run showed
      w.runPatch = { updated_at: at(BASE_TIME + 210_000) }
      w.setBucket('pass')
    })
    const { code, stderr } = await w.run('--no-update')

    expect(stderr).not.toContain('never reported')
    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
  })

  it('the run\'s artifact list is re-read on every poll (a run in progress has none YET), not cached from the first look', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11, 'pending')
    w.artifacts = 'none' // the guard job has posted its statuses but the upload is not visible yet
    w.at(30_000, () => {
      w.artifacts = 'default'
      w.setBucket('pass')
    })
    const { code, stderr } = await w.run('--no-update')

    expect(stderr).not.toContain('never reported')
    expect(code).toBe(0)
    expect(w.calls.filter((a) => a.some((x) => /\/artifacts\?/.test(x))).length).toBeGreaterThan(2)
  })

  it('a RERUN under the same run id (attempt 2) never counts: its newer failure and the older success are both gone', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11, 'pending')
    w.at(30_000, () => {
      // run_attempt 2: the run restarts (new start time, later update) and posts a failure.
      w.runPatch = { run_attempt: 2, created_at: at(BASE_TIME + 100_000), updated_at: at(BASE_TIME + 150_000) }
      w.statuses.push(botStatus(H1, 'failure', BASE_TIME + 120_000, 51))
      w.setBucket('pass')
    })
    const { code, stderr, warned } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('expected status "Hard-stop scan" never reported')
    expect(warned).toMatch(/attempt 2: re-runs never count/)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a NEWER status that fails provenance is untrusted — it never falls back to the older verified success', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    // Newest, bot-authored, but its run (9999) does not exist: unverifiable.
    w.statuses.push(botStatus(H1, 'success', BASE_TIME + 30_000, 52, 'https://github.com/ianjamila/eaglewatch/actions/runs/9999'))
    const { code, stderr, warned } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain('expected status "Hard-stop scan" never reported')
    expect(warned).toContain('and so every older one')
    expect(mergeCalls(w)).toHaveLength(0)
  })

})

// ── GitHub's rate limit is shared by every session — wait it out, never read it as a logout ──
// 2026-10-06: several gates ran at once on one account, GitHub answered `HTTP 403 …
// secondary rate limit`, the gate treated every 4xx as final, and `gh auth status`
// (which also fails during a rate limit, with "The token in keyring is invalid")
// looked like a logout. A rate limit is GitHub being busy, not GitHub refusing the PR.
import {
  isRateLimitedGhFailure,
  RATE_LIMIT_BACKOFF_MS,
} from '../lib/gh-transient.mjs'
import { pollIntervalMs, POLL_TIMEOUT_MS } from '../lib/merge-gate.mjs'

const SECONDARY = 'HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.'
const RL_ATTEMPTS = RATE_LIMIT_BACKOFF_MS.length + 1
const KEYRING = 'X Failed to log in to github.com account ianjamila (keyring)\n- The token in keyring is invalid.\n  To re-authenticate, run: gh auth login'

describe('isRateLimitedGhFailure — rate limits are retried even though they are 4xx', () => {
  it.each([
    SECONDARY,
    'HTTP 403: API rate limit exceeded for user ID 1234.',
    'HTTP 429: Too Many Requests',
    'HTTP 403: You have triggered an abuse detection mechanism and have been temporarily blocked',
    'gh: API rate limit already exceeded for user',
    'GraphQL: API rate limit exceeded (graphql)',
  ])('rate limited: %s', (err) => {
    expect(isRateLimitedGhFailure({ ok: false, code: 1, out: '', err })).toBe(true)
  })

  it.each([
    'HTTP 403: Resource not accessible by integration',
    'HTTP 404: Not Found',
    'HTTP 422: Validation Failed',
    'HTTP 401: Bad credentials',
    'HTTP 502: Bad Gateway',
    'GraphQL: Pull Request is not mergeable (mergePullRequest)',
    '',
  ])('not rate limited: %s', (err) => {
    expect(isRateLimitedGhFailure({ ok: false, code: 1, out: '', err })).toBe(false)
  })

  it('a success is never rate limited, and an empty stderr falls back to the spawn message', () => {
    expect(isRateLimitedGhFailure({ ok: true, code: 0, out: 'rate limit' })).toBe(false)
    expect(isRateLimitedGhFailure({ ok: false, code: 1, out: '', err: '', message: 'HTTP 429' })).toBe(true)
  })

  it('a rate-limited 403 is not "transient": the two schedules stay separate', () => {
    expect(isTransientGhFailure({ ok: false, code: 1, out: '', err: SECONDARY })).toBe(false)
  })

  it('backs off 1 min, 2 min, 4 min', () => {
    expect(RATE_LIMIT_BACKOFF_MS).toEqual([60_000, 120_000, 240_000])
  })
})

describe('pollIntervalMs — gentler on the shared budget the longer CI takes', () => {
  it.each([
    [0, 15_000],
    [119_999, 15_000],
    [120_000, 30_000],
    [599_999, 30_000],
    [600_000, 60_000],
    [POLL_TIMEOUT_MS, 60_000],
  ])('after %i ms: every %i ms', (elapsed, expected) => {
    expect(pollIntervalMs(elapsed)).toBe(expected)
  })

  it('the gate sleeps 15 s, then 30 s, then 60 s while checks stay pending, and still ends at the 30-min timeout', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11, 'pending')
    const sleeps: [number, number][] = []
    const start = w.t
    const inner = w.clock.sleep
    w.clock.sleep = async (ms: number) => {
      sleeps.push([w.t - start, ms])
      await inner(ms)
    }
    const { code, stderr } = await w.run()

    expect(code).toBe(1) // still pending past the deadline — a block, as before
    expect(stderr).toContain('still pending after 30 min')
    for (const [elapsed, ms] of sleeps) expect(ms).toBe(pollIntervalMs(elapsed))
    expect(new Set(sleeps.map(([, ms]) => ms))).toEqual(new Set([15_000, 30_000, 60_000]))
    expect(w.t - start).toBeGreaterThan(POLL_TIMEOUT_MS)
    expect(w.t - start).toBeLessThan(POLL_TIMEOUT_MS + 60_001)
  })
})

describe('merge gate loop — a rate-limited call waits and asks again', () => {
  it('a secondary rate limit on a required call: waits 60 s, says why, then proceeds and merges', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    failFirst(w, isPrView, 1, err(SECONDARY))
    const before = w.t
    const { code, warned } = await w.run()

    expect(code).toBe(0)
    expect(callsTo(w, isPrView)).toBe(2)
    expect(w.t - before).toBeGreaterThanOrEqual(60_000)
    expect(warned).toContain('GitHub rate limit (shared by every session) — waiting 60s')
    expect(mergeCalls(w)).toHaveLength(1)
  })

  it('backs off 60 s, 120 s, 240 s across consecutive rate limits', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    failFirst(w, isPrView, 3, err('HTTP 429: Too Many Requests'))
    const before = w.t
    const { code, warned } = await w.run()

    expect(code).toBe(0)
    expect(w.t - before).toBeGreaterThanOrEqual(420_000)
    expect(warned).toContain('waiting 60s')
    expect(warned).toContain('waiting 120s')
    expect(warned).toContain('waiting 240s')
  })

  it('a persistent rate limit stops after the bounded attempts and says it is a rate limit, not a logout', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    failFirst(w, isPrView, 99, err(SECONDARY))
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(callsTo(w, isPrView)).toBe(RL_ATTEMPTS)
    expect(stderr).toContain('rate limit')
    expect(stderr).toContain('not a logout')
    expect(stderr).toContain('Nothing was merged')
    expect(stderr).toContain('wait a few minutes and re-run')
    expect(stderr).not.toContain('no PR #')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a 403 that is not a rate limit is still asked once', async () => {
    const w = new FakeGitHub()
    failFirst(w, isPrView, 99, err('HTTP 403: Resource not accessible by integration'))
    const { code } = await w.run()

    expect(code).toBe(2)
    expect(callsTo(w, isPrView)).toBe(1)
  })

  it('a rate limit on the merge itself, PR still OPEN: re-merges (head still pinned) after the rate-limit wait', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    let n = 0
    w.onMerge = () => {
      n++
      if (n === 1) {
        w.mergeState = OPEN
        return err(SECONDARY)
      }
      return ok(`✓ Squashed and merged pull request #${PR}`)
    }
    const before = w.t
    const { code, warned } = await w.run()

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(2)
    for (const args of mergeCalls(w)) expect(args[args.indexOf('--match-head-commit') + 1]).toBe(H1)
    expect(w.t - before).toBeGreaterThanOrEqual(60_000)
    expect(warned).toContain('rate limit')
  })

  it('a rate limit on the merge but the PR is MERGED: reports merged, ONE merge call', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err(SECONDARY)
    w.mergeState = MERGED
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(text).toContain(`Merged PR #${PR}`)
  })

  it('a rate limit on the merge and an unreadable PR state: NO second merge call', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err(SECONDARY)
    w.mergeState = err(SECONDARY)
    const { code, text } = await w.run()

    expect(code).toBe(2)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(text).toContain('do NOT just re-run this')
  })

  it('the merge stays rate limited while the PR is OPEN: stops after the bounded attempts, says so', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err(SECONDARY)
    w.mergeState = OPEN
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(mergeCalls(w)).toHaveLength(RL_ATTEMPTS)
    expect(stderr).toContain('rate limit')
    expect(stderr).toContain('still OPEN')
    expect(stderr).toContain('Nothing was merged')
    expect(stderr).toContain('wait a few minutes and re-run')
  })
})

// `gh auth status` fails during a rate limit with a message that reads like a logout.
// `gh api rate_limit` is free (it does not count against the limit), so ask it.
describe('merge gate loop — the auth preflight tells a rate limit from a logout', () => {
  const isProbe = (a: string[]) => a[0] === 'api' && a[1] === 'rate_limit'
  const bucket = (remaining: number, reset: number) => ({ limit: 5000, remaining, reset })
  const rateLimitBody = (core: ReturnType<typeof bucket>, graphql = bucket(4000, 0)) =>
    ok(JSON.stringify({ resources: { core, graphql } }))

  /** `gh auth status` fails with `authErr` while the fake clock is before `until` (at most `times` calls); the probe answers `probe`. */
  function authBlip(w: FakeGitHub, authErr: string, probe: Res, until = Infinity, times = Infinity) {
    const inner = w.gh
    let failed = 0
    w.gh = (args) => {
      if (isAuth(args) && w.t < until && failed < times) {
        failed++
        w.calls.push(args)
        return err(authErr)
      }
      if (isProbe(args)) {
        w.calls.push(args)
        return probe
      }
      return inner(args)
    }
  }

  it('a keyring/login failure with budget left (remaining > 0) was a blip: carries on and merges', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    authBlip(w, KEYRING, rateLimitBody(bucket(4800, 0)), Infinity, 1) // only the first auth call fails
    const res = await w.run()

    expect(callsTo(w, isProbe)).toBe(1)
    expect(res.code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(res.stderr).toBe('')
  })

  it('core exhausted and the reset is > 10 min away: exits 2 with the PHT reset time and "not a logout"', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const reset = Date.UTC(2026, 9, 7, 2, 30) / 1000 // 10:30 in Manila; the fake clock is at 1970
    authBlip(w, KEYRING, rateLimitBody(bucket(0, reset)))
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(stderr).toContain('rate limited until 10:30 PHT')
    expect(stderr).toContain('not a logout')
    expect(stderr).toContain('Nothing was merged')
    expect(callsTo(w, isPrView)).toBe(0)
  })

  it('graphql exhausted (core fine) counts too, and the LATER reset is reported', async () => {
    const w = new FakeGitHub()
    const early = Date.UTC(2026, 9, 7, 2, 30) / 1000
    const late = Date.UTC(2026, 9, 7, 3, 45) / 1000 // 11:45 PHT
    authBlip(w, KEYRING, rateLimitBody(bucket(0, early), bucket(0, late)))
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(stderr).toContain('rate limited until 11:45 PHT')
  })

  it('reset ≤ 10 min away: one announced sleep until the reset, then carries on and merges', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const resetAtMs = 5 * 60_000
    authBlip(w, KEYRING, rateLimitBody(bucket(0, resetAtMs / 1000)), resetAtMs)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(w.t).toBeGreaterThanOrEqual(resetAtMs)
    expect(text).toMatch(/rate limited until \d\d:\d\d PHT — waiting/)
    expect(callsTo(w, (a) => a[0] === 'api' && a[1] === 'rate_limit')).toBe(1)
    expect(mergeCalls(w)).toHaveLength(1)
  })

  it('an "API rate limit exceeded" auth failure is probed at once — no 60 s backoff first', async () => {
    const w = new FakeGitHub()
    const reset = Date.UTC(2026, 9, 7, 2, 30) / 1000
    authBlip(w, 'HTTP 403: API rate limit exceeded for user ID 1', rateLimitBody(bucket(0, reset)))
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(w.t).toBe(0)
    expect(callsTo(w, isAuth)).toBe(1)
    expect(stderr).toContain('not a logout')
  })

  it('the probe is rejected too (401 / bad credentials): the existing auth failure stands', async () => {
    const w = new FakeGitHub()
    authBlip(w, KEYRING, err('HTTP 401: Bad credentials'))
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(stderr).toContain('The token in keyring is invalid')
    expect(stderr).not.toContain('not a logout')
    expect(callsTo(w, isPrView)).toBe(0)
  })

  it('a plain "not logged in" never reaches the probe', async () => {
    const w = new FakeGitHub()
    failFirst(w, isAuth, 99, err('You are not logged into any GitHub hosts. To log in, run: gh auth login'))
    const { code } = await w.run()

    expect(code).toBe(2)
    expect(callsTo(w, (a) => a[0] === 'api' && a[1] === 'rate_limit')).toBe(0)
  })
})

// ── Fix round 1: one shared wait budget, freshness re-checked after a rate-limited merge, tighter matching ──
import { RATE_LIMIT_BUDGET_MS } from '../lib/merge-gate.mjs'

describe('isRateLimitedGhFailure — only a 403/429 (or no status) can be a rate limit', () => {
  it.each([
    'HTTP 422: Validation Failed: the body mentions a rate limit',
    'HTTP 404: Not Found (rate limit docs moved)',
    'HTTP 401: Bad credentials, rate limit not reached',
    'HTTP 400: file size limit exceeded',
    'HTTP 403: file size limit exceeded',
    'The corporate limit for this plan was reached',
    'HTTP 409: Head branch was modified. Review and try the merge again. (rate limit)',
  ])('not a rate limit: %s', (e) => {
    expect(isRateLimitedGhFailure({ ok: false, code: 1, out: '', err: e })).toBe(false)
  })

  it.each([
    'HTTP 403: API rate limit exceeded for user ID 1.',
    'HTTP 429: Too Many Requests',
    'gh: You have exceeded a secondary rate limit',
  ])('still a rate limit: %s', (e) => {
    expect(isRateLimitedGhFailure({ ok: false, code: 1, out: '', err: e })).toBe(true)
  })
})

describe('merge gate loop — rate-limit waits share ONE budget', () => {
  const sustained = (w: FakeGitHub, match: (a: string[]) => boolean) => {
    const inner = w.gh
    w.gh = (args) => {
      if (match(args)) {
        w.calls.push(args)
        return err(SECONDARY)
      }
      return inner(args)
    }
  }
  // Not the guard-provenance read `compare/<run source>...main` (is the run's workflow from main?):
  // that one belongs to the guard statuses, and starving it blocks on them instead.
  const isFreshnessRead = (a: string[]) =>
    a[0] === 'api' &&
    a.some((x) => /git\/ref\/heads\/main$|compare\/(?![0-9a-f]{40}\.\.\.main$)|actions\/jobs\//.test(x))
  const isBranchRead = (a: string[]) => a[0] === 'api' && a.some((x) => /matching-refs/.test(x))

  it('the budget is 10 minutes', () => {
    expect(RATE_LIMIT_BUDGET_MS).toBe(10 * 60_000)
  })

  it('freshness reads under a sustained limit: total waiting stays within the budget, and the message says so', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M1, 11) // stale-looking, so the log reads are needed too
    sustained(w, isFreshnessRead)
    const before = w.t
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1) // unverifiable freshness is a block, never a merge
    expect(w.t - before).toBeLessThanOrEqual(RATE_LIMIT_BUDGET_MS + 10_000)
    expect(stderr).toContain('rate limit outlasted the 10-min budget')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('post-merge cleanup under a sustained limit never waits: it warns and exits 0', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    sustained(w, isBranchRead)
    w.remoteBranchAfterMerge = true
    const before = w.t
    const { code, warned } = await w.run()

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(w.t - before).toBeLessThan(5_000)
    expect(warned).toContain("could not confirm the remote branch 'test/branch' was deleted")
    expect(callsTo(w, isBranchRead)).toBeLessThanOrEqual(2)
  })

  it('a read-back that is rate limited is not asked twice (no second long backoff)', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => err('HTTP 504: Gateway Timeout')
    w.mergeState = err(SECONDARY)
    const isState = (a: string[]) => a[0] === 'pr' && a[1] === 'view' && a.includes('state,mergeCommit')
    const before = w.t
    const { code } = await w.run()

    expect(code).toBe(2)
    expect(callsTo(w, isState)).toBe(RL_ATTEMPTS) // one gh() = 1 + 3 retries, not two of them
    expect(w.t - before).toBeLessThanOrEqual(RATE_LIMIT_BUDGET_MS + 10_000)
  })

  it('a JSON read (head sha) that is rate limited is asked 1 + 3 times, not twice over', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    const isHeadRead = (a: string[]) => a[0] === 'pr' && a[1] === 'view' && a.includes('headRefOid') && !isPrView(a)
    failFirst(w, isHeadRead, 99, err(SECONDARY))
    const before = w.t
    const { code } = await w.run()

    expect(code).toBe(2)
    expect(callsTo(w, isHeadRead)).toBe(RL_ATTEMPTS)
    expect(w.t - before).toBeLessThanOrEqual(RATE_LIMIT_BUDGET_MS)
  })
})

describe('merge gate loop — a rate-limited merge is re-judged before it is repeated', () => {
  it('main moves during the rate-limit wait: the old head is NOT merged on the old base', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11) // fresh against M2 now
    let n = 0
    w.onMerge = () => {
      n++
      if (n === 1) {
        w.mergeState = OPEN
        w.at(30_000, () => {
          w.tip = M3 // main moves while the gate sits out the rate limit
        })
        return err(SECONDARY)
      }
      return ok(`✓ Squashed and merged pull request #${PR}`)
    }
    w.onUpdate = (world) => {
      world.head = H2
      world.headContains(H2, M3)
      world.at(0, () => world.runs(H2, M3, 21, 'pending'))
      world.at(60_000, () => world.setBucket('pass'))
      return ok()
    }
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(1)
    expect(text).toContain('STALE')
    const merges = mergeCalls(w)
    expect(merges).toHaveLength(2)
    expect(merges[0][merges[0].indexOf('--match-head-commit') + 1]).toBe(H1)
    expect(merges[1][merges[1].indexOf('--match-head-commit') + 1]).toBe(H2)
  })

  // The re-judge after a rate-limited merge reaches the same update-branch call site
  // as any other stale verdict, so the update budget and the settle delay apply to it.
  function rateLimitedMergeThenMainMoves(w: FakeGitHub) {
    let merges = 0
    w.onMerge = () => {
      merges++
      if (merges === 1) {
        w.mergeState = OPEN
        w.at(30_000, () => {
          w.tip = M3 // main moves while the gate sits out the rate limit
        })
        return err(SECONDARY)
      }
      return ok(`✓ Squashed and merged pull request #${PR}`)
    }
    w.onUpdate = (world) => {
      const n = world.called('update-branch').length
      const [head, base] = n === 1 ? [H2, M2] : [H3, M3]
      world.head = head
      world.headContains(head, base)
      world.at(0, () => world.runs(head, base, 20 * n + 1, 'pending'))
      world.at(60_000, () => world.setBucket('pass'))
      return ok()
    }
  }

  it('an update made after a rate-limited merge counts against the budget and waits to settle first', async () => {
    const w = staleWorld() // H1 stale → update 1 (no settle) → H2 green → merge rate limited → main moves
    rateLimitedMergeThenMainMoves(w)
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(2)
    expect(w.sleeps.filter(([kind, ms]) => kind === 'async' && ms === UPDATE_SETTLE_MS)).toHaveLength(1)
    const merges = mergeCalls(w)
    expect(merges).toHaveLength(2)
    expect(merges[1][merges[1].indexOf('--match-head-commit') + 1]).toBe(H3)
  })

  it('--max-updates=1: a rate-limited merge whose base moved after the one update is refused, not updated again', async () => {
    const w = staleWorld()
    rateLimitedMergeThenMainMoves(w)
    const { code, stderr } = await w.run('--max-updates=1')

    expect(code).toBe(1)
    expect(w.called('update-branch')).toHaveLength(1)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(stderr).toContain('main moved again after 1 branch update(s) (the budget is 1')
  })

  it('--no-update: a rate-limited merge whose base moved while waiting is BLOCKED, never repeated', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.onMerge = () => {
      w.mergeState = OPEN
      w.at(30_000, () => {
        w.tip = M3
      })
      return err(SECONDARY)
    }
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(stderr).toContain('older main')
  })

  it('main unchanged during the wait: the merge is repeated as before', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    let n = 0
    w.onMerge = () => {
      n++
      if (n === 1) {
        w.mergeState = OPEN
        return err(SECONDARY)
      }
      return ok(`✓ Squashed and merged pull request #${PR}`)
    }
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(2)
  })
})

describe('merge gate loop — the auth preflight, hardened', () => {
  const isProbe2 = (a: string[]) => a[0] === 'api' && a[1] === 'rate_limit'
  function blip(w: FakeGitHub, authErr: string, probes: Res[]) {
    const inner = w.gh
    let i = 0
    w.gh = (args) => {
      if (isAuth(args)) {
        w.calls.push(args)
        return err(authErr)
      }
      if (isProbe2(args)) {
        w.calls.push(args)
        return probes[Math.min(i++, probes.length - 1)]
      }
      return inner(args)
    }
  }
  const body = (resources: unknown) => ok(JSON.stringify({ resources }))

  it('the probe is rejected after a "rate limit"-worded auth failure: it IS an auth failure, never "not a logout"', async () => {
    const w = new FakeGitHub()
    blip(w, 'HTTP 403: API rate limit exceeded for user ID 1', [err('HTTP 401: Bad credentials')])
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(stderr).toContain('auth failure')
    expect(stderr).not.toContain('not a logout')
    expect(stderr).toContain('Bad credentials')
  })

  it('the probe itself hits a secondary limit: one bounded wait, then a clear "rate limited — not a logout" exit', async () => {
    const w = new FakeGitHub()
    blip(w, KEYRING, [err(SECONDARY)])
    const before = w.t
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(callsTo(w, isProbe2)).toBe(2)
    expect(w.t - before).toBeGreaterThanOrEqual(60_000)
    expect(w.t - before).toBeLessThanOrEqual(RATE_LIMIT_BUDGET_MS)
    expect(stderr).toContain('rate limited')
    expect(stderr).toContain('not a logout')
  })

  it('the probe is limited once, then answers with budget left: carries on and merges', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    blip(w, KEYRING, [err(SECONDARY), body({ core: { remaining: 4000, reset: 0 }, graphql: { remaining: 4000, reset: 0 } })])
    const inner = w.gh
    let authCalls = 0
    w.gh = (args) => (isAuth(args) && ++authCalls > 1 ? ok('Logged in') : inner(args))
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
  })

  it('a probe body that is not JSON: the token is fine, carries on', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    blip(w, KEYRING, [ok('<html>not json</html>')])
    const inner = w.gh
    let authCalls = 0
    w.gh = (args) => (isAuth(args) && ++authCalls > 1 ? ok('Logged in') : inner(args))
    const { code } = await w.run()

    expect(code).toBe(0)
  })

  it('a probe that has no graphql block is judged on core alone', async () => {
    const w = new FakeGitHub()
    const reset = Date.UTC(2026, 9, 7, 2, 30) / 1000
    blip(w, KEYRING, [body({ core: { remaining: 0, reset } })])
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(stderr).toContain('rate limited until 10:30 PHT')
  })

  it('a probe with budget in every block (graphql absent) carries on', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    blip(w, KEYRING, [body({ core: { remaining: 100, reset: 0 } })])
    const inner = w.gh
    let authCalls = 0
    w.gh = (args) => (isAuth(args) && ++authCalls > 1 ? ok('Logged in') : inner(args))
    const { code } = await w.run()

    expect(code).toBe(0)
  })

  it('a reset time already in the past: waits only the 2 s margin, then proceeds', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.t = 10 * 60_000
    blip(w, KEYRING, [body({ core: { remaining: 0, reset: 60 }, graphql: { remaining: 5, reset: 0 } })])
    const inner = w.gh
    let authCalls = 0
    w.gh = (args) => (isAuth(args) && ++authCalls > 1 ? ok('Logged in') : inner(args))
    const before = w.t
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(w.t - before).toBeLessThan(10_000)
  })
})

describe('merge gate loop — a stale check that main cannot have changed the answer of is not worth an update', () => {
  const MIGRATION = 'supabase/migrations/20261008120000_add_thing.sql'
  // supabase/migrations/** obliges all four guards.
  const DB_REQUIRED = ['Static guards', 'Typecheck + Vitest', 'Replay from zero', 'SQL arms', 'Embed probe']
  const files = (...names: string[]) => names.map((filename) => ({ filename }))
  const compareCalls = (w: FakeGitHub) => w.calls.filter((a) => a.some((s) => s.includes(`compare/${M1}...${M2}`)))

  /** A migration-only PR whose green runs tested M1; main is M2 and moved by `mainFiles`. */
  function dbPrWorld(mainFiles: string[], status = 'ahead') {
    const w = staleWorld()
    w.prFiles = [MIGRATION]
    w.required = DB_REQUIRED
    w.runs(H1, M1, 11)
    w.mainCompare[M1] = { status, files: files(...mainFiles) }
    updateLandsAsH2(w)
    return w
  }
  // Not app/ or lib/: 'Embed probe' (registered on app/**, lib/**) declares those as inputs, so main moving them leaves it stale (own test below)
  const APP_ONLY = ['components/Foo.tsx', 'components/Bar.tsx', 'hooks/useThing.ts']

  it('database-only PR, main moved by app code only → merges the judged head, no update-branch', async () => {
    const w = dbPrWorld(APP_ONLY)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(matchedHead(w)).toBe(H1)
    expect(text).toContain('FRESH ENOUGH  "Typecheck + Vitest"')
    expect(text).toContain('database-only PR')
    expect(text).toContain('FRESH ENOUGH  "SQL arms": main\'s 3 new file(s) since aaaaaaaa touch nothing it watches')
    expect(text).toContain('no branch update needed')
    expect(text).not.toContain('Bringing the branch up to date')
    // One compare per distinct base, however many checks tested it.
    expect(compareCalls(w)).toHaveLength(1)
  })

  it('main moving app/ or lib/ code leaves "Embed probe" stale (it declares them as inputs): a database-only PR is updated', async () => {
    const w = dbPrWorld(['app/dashboard/page.tsx', 'lib/dtr-actions.ts'])
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('Bringing the branch up to date')
    expect(w.called('update-branch')).toHaveLength(1)
  })

  it('--strict-fresh switches the skip off: the same PR is updated', async () => {
    const w = dbPrWorld(APP_ONLY)
    const { code, text } = await w.run('--strict-fresh')

    expect(code).toBe(0)
    expect(text).toContain('STALE')
    expect(text).not.toContain('FRESH ENOUGH')
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
    expect(compareCalls(w)).toHaveLength(0)
  })

  it('a failed compare → stale as before: the branch is updated', async () => {
    const w = dbPrWorld(APP_ONLY)
    w.compareFails = true
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('STALE')
    expect(text).not.toContain('FRESH ENOUGH')
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
  })

  it.each([
    ['a diverged compare', { status: 'diverged', files: files('docs/a.md') }],
    ['a compare with no file list', { status: 'ahead' }],
    ['a compare cut off at 300 files', { status: 'ahead', files: files(...Array.from({ length: 300 }, (_, i) => `docs/n${i}.md`)) }],
  ])('%s → stale as before: the branch is updated', async (_label, cmp) => {
    const w = dbPrWorld([])
    w.mainCompare[M1] = cmp
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
  })

  it('main touched a script (where migration-text tests live) → the branch is updated', async () => {
    const w = dbPrWorld([...APP_ONLY, 'scripts/check-migration-replay-guard.mjs'])
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
  })

  it('a PR that also changes app code gets no carve-out → the branch is updated', async () => {
    const w = dbPrWorld(APP_ONLY)
    w.prFiles = [MIGRATION, 'lib/helper.ts']
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(1)
  })

  it('mixed: one check still stands, another does not → the branch is updated', async () => {
    // supabase/config.toml is watched by the replay guards, not by Typecheck + Vitest.
    const w = dbPrWorld(['supabase/config.toml'])
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).not.toContain('no branch update needed')
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
  })

  it('docs-only main commits clear a scripts PR on the narrow rule alone', async () => {
    const w = staleWorld() // PR changes scripts/some-script.mjs; Static guards + Vitest, both tested M1
    w.mainCompare[M1] = { status: 'ahead', files: files('docs/brainstorms/x.html', '.claude/skills/y/SKILL.md') }
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(text).toContain('touch nothing it watches')
    expect(matchedHead(w)).toBe(H1)
  })

  it('app-code main commits do NOT clear a scripts PR (no carve-out for it) → updated', async () => {
    const w = staleWorld()
    w.mainCompare[M1] = { status: 'ahead', files: files('app/page.tsx') }
    updateLandsAsH2(w)
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(1)
  })

  it('checks are still judged first: a red check blocks even when main\'s changes are irrelevant', async () => {
    const w = dbPrWorld(APP_ONLY)
    w.setBucket('fail')
    const { code } = await w.run()

    expect(code).toBe(1)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('--no-update merges too: nothing was stale enough to need an update', async () => {
    const w = dbPrWorld(APP_ONLY)
    const { code } = await w.run('--no-update')

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(w.called('update-branch')).toHaveLength(0)
  })

  it('--dry-run reports clean without merging', async () => {
    const w = dbPrWorld(APP_ONLY)
    const { code, text } = await w.run('--dry-run')

    expect(code).toBe(0)
    expect(text).toContain('--dry-run: not merging.')
    expect(mergeCalls(w)).toHaveLength(0)
    expect(w.called('update-branch')).toHaveLength(0)
  })

  it('--strict-fresh is a known flag, and a typo of it is not silently ignored', async () => {
    const w = dbPrWorld(APP_ONLY)
    const { code, stderr } = await w.run('--strict-fresh=yes')

    expect(code).toBe(2)
    expect(stderr).toContain('--strict-fresh')
    expect(w.calls).toHaveLength(0)
  })
})

describe('merge gate loop — the skip is judged for the head and the main it is about to merge', () => {
  const MIGRATION = 'supabase/migrations/20261008120000_add_thing.sql'
  const DB_REQUIRED = ['Static guards', 'Typecheck + Vitest', 'Replay from zero', 'SQL arms', 'Embed probe']
  const APP_ONLY = ['app/dashboard/page.tsx', 'lib/dtr-actions.ts']
  const files = (...names: string[]) => names.map((filename) => ({ filename }))
  const isCompareToTip = (a: string[]) => a.some((s) => s.includes(`compare/${M1}...${M2}`))

  function dbPrWorld() {
    const w = new FakeGitHub()
    w.prFiles = [MIGRATION]
    w.required = DB_REQUIRED
    w.runs(H1, M1, 11)
    w.mainCompare[M1] = { status: 'ahead', files: files(...APP_ONLY) }
    return w
  }

  it('a migration-only PR that gains an app-code commit while the gate waits is no longer database-only', async () => {
    const w = dbPrWorld()
    updateLandsAsH2(w)
    // A push lands right after the gate first reads H1's checks: H2 adds app code, and its
    // (green) runs also tested M1.
    const orig = w.gh
    let pushed = false
    w.gh = (args: string[]) => {
      const r = orig(args)
      if (!pushed && args[0] === 'api' && args.some((x) => /check-runs\?/.test(x))) {
        pushed = true
        w.head = H2
        w.prFiles = [MIGRATION, 'lib/helper.ts']
        w.runs(H2, M1, 21, 'pass')
      }
      return r
    }
    // After the update, H3 would be judged; make the update land as a fresh head.
    w.onUpdate = (world) => {
      world.head = H3
      world.headContains(H3, M2)
      world.runs(H3, M2, 31, 'pass')
      return ok()
    }
    const { code, text } = await w.run()

    expect(text).toContain('HEAD MOVED')
    expect(code).toBe(0)
    expect(text).not.toContain('FRESH ENOUGH  "Typecheck + Vitest"')
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H3)
  })

  it('main advancing while the compare was running → no skip: the branch is updated', async () => {
    const w = dbPrWorld()
    w.onUpdate = (world) => {
      world.head = H2
      world.headContains(H2, M3)
      world.runs(H2, M3, 21, 'pass')
      return ok()
    }
    // The compare answers for M1...M2, and then main moves on to M3 (a migration or test change).
    const orig = w.gh
    w.gh = (args: string[]) => {
      const r = orig(args)
      if (isCompareToTip(args)) w.tip = M3
      return r
    }
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).not.toContain('no branch update needed')
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
  })

  it('a compare that had to wait out a rate limit is not trusted → the branch is updated', async () => {
    const w = dbPrWorld()
    updateLandsAsH2(w)
    failFirst(w, isCompareToTip, 1, err('HTTP 403: API rate limit exceeded for user ID 1234.'))
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).not.toContain('FRESH ENOUGH')
    expect(text).not.toContain('no branch update needed')
    expect(w.sleeps.some(([kind]) => kind === 'sync')).toBe(true) // it did back off
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
  })
})

describe('merge gate loop — the obliged checks follow the PR\'s files at the head being judged', () => {
  const MIGRATION = 'supabase/migrations/20261008120000_add_thing.sql'
  const isFilesRead = (a: string[]) => a[0] === 'api' && a.some((x) => /\/pulls\/\d+\/files\?/.test(x))

  /** A scripts-only PR; a push lands right after the first check read and adds a migration. */
  function migrationArrivesMidWait(runsOnPush: string[]) {
    const w = new FakeGitHub() // starts as scripts/some-script.mjs → Static guards + Typecheck + Vitest
    w.headContains(H1, M2)
    w.headContains(H2, M2)
    w.runs(H1, M2, 11, 'pass')
    const orig = w.gh
    let pushed = false
    w.gh = (args: string[]) => {
      const r = orig(args)
      if (!pushed && args[0] === 'api' && args.some((x) => /check-runs\?/.test(x))) {
        pushed = true
        w.head = H2
        w.prFiles = ['scripts/some-script.mjs', MIGRATION]
        w.required = runsOnPush
        w.runs(H2, M2, 21, 'pass')
      }
      return r
    }
    return w
  }

  it('a migration pushed while the gate waits obliges the replay guards: their silence blocks the merge', async () => {
    const w = migrationArrivesMidWait(REQUIRED) // H2 has only the two checks the old file list owed
    const { code, stderr, text } = await w.run()

    expect(text).toContain('HEAD MOVED')
    expect(code).toBe(1)
    expect(stderr).toContain('Replay from zero')
    expect(stderr).toContain('SQL arms')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('...and merges once the head\'s own runs include them', async () => {
    const w = migrationArrivesMidWait(['Static guards', 'Typecheck + Vitest', 'Replay from zero', 'SQL arms', 'Embed probe'])
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('Required for these changes: Static guards, Typecheck + Vitest, Replay from zero, Embed probe, SQL arms')
    expect(matchedHead(w)).toBe(H2)
  })

  it('a refreshed file list that may be truncated never drops an obligation the PR already had', async () => {
    // Starts with a migration (all four guards owed). A push adds 3000 app files, so the refreshed
    // list sits at GitHub's cap (pulls/<n>/files stops at 3000) and may omit the migration — the
    // replay guards stay owed.
    const w = new FakeGitHub()
    w.prFiles = ['scripts/some-script.mjs', MIGRATION]
    w.required = ['Static guards', 'Typecheck + Vitest', 'Replay from zero', 'SQL arms', 'Embed probe']
    w.headContains(H1, M2)
    w.headContains(H2, M2)
    w.runs(H1, M2, 11, 'pass')
    const orig = w.gh
    let pushed = false
    w.gh = (args: string[]) => {
      const r = orig(args)
      if (!pushed && args[0] === 'api' && args.some((x) => /check-runs\?/.test(x))) {
        pushed = true
        w.head = H2
        w.prFiles = Array.from({ length: 3000 }, (_, i) => `scripts/gen-${i}.mjs`)
        w.required = ['Static guards', 'Typecheck + Vitest']
        w.runs(H2, M2, 21, 'pass')
      }
      return r
    }
    const { code, stderr } = await w.run()

    expect(code).toBe(1)
    expect(stderr).toContain('Replay from zero')
    expect(stderr).toContain('SQL arms')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a file list that cannot be tied to the judged head refuses instead of guessing', async () => {
    const w = migrationArrivesMidWait(REQUIRED)
    // The first list (the start head) reads fine; the one for the pushed head H2 cannot be read.
    failFirst(w, (a) => isFilesRead(a) && w.head === H2, 10, err('HTTP 404: Not Found'))
    const { code, stderr } = await w.run()

    expect(code).toBe(1)
    expect(stderr).toContain("Re-run `npm run merge")
    expect(mergeCalls(w)).toHaveLength(0)
  })
})

describe('merge gate loop — the PR\'s COMPLETE file list obliges the checks (gh pr view lists only 100)', () => {
  const MIGRATION = 'supabase/migrations/20261008120000_add_thing.sql'
  const DB_REQUIRED = ['Static guards', 'Typecheck + Vitest', 'Replay from zero', 'SQL arms', 'Embed probe']
  const isFilesRead = (a: string[]) => a[0] === 'api' && a.some((x) => /\/pulls\/\d+\/files\?/.test(x))
  const isHeadRead = (a: string[]) => a[0] === 'pr' && a[1] === 'view' && a.includes('headRefOid')
  /** n scripts files, with `extra` swapped in at 1-based position `at`. */
  const bigPr = (n: number, at: number, extra: string) =>
    Array.from({ length: n }, (_, i) => (i === at - 1 ? extra : `scripts/gen-${i}.mjs`))

  it('a 150-file PR whose migration is file #140: the replay guards are owed, and their silence blocks', async () => {
    const w = new FakeGitHub()
    w.prFiles = bigPr(150, 140, MIGRATION)
    w.required = REQUIRED // only what the first page would have owed
    w.headContains(H1, M2)
    w.runs(H1, M2, 11, 'pass')
    const { code, stderr, text } = await w.run()

    expect(text).toContain('150 file(s) changed')
    expect(code).toBe(1)
    expect(stderr).toContain('Replay from zero')
    expect(stderr).toContain('SQL arms')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('...and merges once those guards reported', async () => {
    const w = new FakeGitHub()
    w.prFiles = bigPr(150, 140, MIGRATION)
    w.required = DB_REQUIRED
    w.headContains(H1, M2)
    w.runs(H1, M2, 11, 'pass')
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('Required for these changes: Static guards, Typecheck + Vitest, Replay from zero, Embed probe, SQL arms')
    expect(w.filesReads).toBe(1)
  })

  it('a refreshed list past the first page counts too (migration pushed as file #140 of 150)', async () => {
    const w = new FakeGitHub()
    w.headContains(H1, M2)
    w.headContains(H2, M2)
    w.runs(H1, M2, 11, 'pass')
    const orig = w.gh
    let pushed = false
    w.gh = (args: string[]) => {
      const r = orig(args)
      if (!pushed && args[0] === 'api' && args.some((x) => /check-runs\?/.test(x))) {
        pushed = true
        w.head = H2
        w.prFiles = bigPr(150, 140, MIGRATION)
        w.runs(H2, M2, 21, 'pass') // only the two checks the first page would owe
      }
      return r
    }
    const { code, stderr, text } = await w.run()

    expect(text).toContain('HEAD MOVED')
    expect(code).toBe(1)
    expect(stderr).toContain('Replay from zero')
    expect(stderr).toContain('SQL arms')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('the head moving while the list was read: the list is rejected (refresh path)', async () => {
    const w = new FakeGitHub()
    w.headContains(H1, M2)
    w.headContains(H2, M2)
    w.headContains(H3, M2)
    w.runs(H1, M2, 11, 'pass')
    const orig = w.gh
    let pushed = false
    w.gh = (args: string[]) => {
      const r = orig(args)
      if (!pushed && args[0] === 'api' && args.some((x) => /check-runs\?/.test(x))) {
        pushed = true
        w.head = H2
        w.prFiles = bigPr(150, 140, MIGRATION)
        w.runs(H2, M2, 21, 'pass')
      } else if (pushed && isFilesRead(args)) {
        w.head = H3 // a second push lands during the files read
      }
      return r
    }
    const { code, stderr } = await w.run()

    expect(code).toBe(1)
    expect(stderr).toContain('its changed files could not be read')
    expect(stderr).toContain("Re-run `npm run merge")
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('the head already moved on when the list is about to be read: it is not read at all (head checked BEFORE)', async () => {
    const w = new FakeGitHub()
    w.headContains(H1, M2)
    w.headContains(H2, M2)
    w.headContains(H3, M2)
    w.runs(H1, M2, 11, 'pass')
    const orig = w.gh
    let pushed = false
    let headReadsSincePush = 0
    w.gh = (args: string[]) => {
      const r = orig(args)
      if (!pushed && args[0] === 'api' && args.some((x) => /check-runs\?/.test(x))) {
        pushed = true
        w.head = H2
        w.prFiles = bigPr(150, 140, MIGRATION)
        w.runs(H2, M2, 21, 'pass')
      } else if (pushed && isHeadRead(args) && ++headReadsSincePush === 3) {
        w.head = H3 // lands right after the loop's own head re-check, before the list is read
      }
      return r
    }
    const { code, stderr } = await w.run()

    expect(code).toBe(1)
    expect(stderr).toContain('its changed files could not be read')
    expect(w.filesReads).toBe(1) // the start head's list only; H2's was never requested
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('the head moving on every try of the first list read: refuses instead of judging a list of another head', async () => {
    const w = new FakeGitHub()
    w.prFiles = bigPr(150, 140, MIGRATION)
    w.headContains(H1, M2)
    w.runs(H1, M2, 11, 'pass')
    const orig = w.gh
    let pushes = 0
    w.gh = (args: string[]) => {
      const r = orig(args)
      if (isFilesRead(args)) w.head = String(++pushes + 3).repeat(40) // a push lands during every read
      return r
    }
    const { code, stderr } = await w.run()

    expect(code).toBe(1)
    expect(stderr).toContain('kept moving while its changed files were read')
    expect(mergeCalls(w)).toHaveLength(0)
    expect(w.filesReads).toBe(MAX_HEAD_WAITS)
  })

  it('a push right after the PR view is followed: the list is re-read for the head it belongs to', async () => {
    const w = new FakeGitHub()
    w.prFiles = bigPr(150, 140, MIGRATION)
    w.required = DB_REQUIRED
    w.head = H2 // the view said H1 (the fake's constant); the PR is at H2 by the time files are read
    w.headContains(H2, M2)
    w.runs(H2, M2, 21, 'pass')
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('Required for these changes: Static guards, Typecheck + Vitest, Replay from zero, Embed probe, SQL arms')
    expect(matchedHead(w)).toBe(H2)
  })

  it('a list of 3000 (GitHub\'s cap) warns that it may be cut off', async () => {
    const w = new FakeGitHub()
    w.prFiles = bigPr(3000, 10, MIGRATION)
    w.required = DB_REQUIRED
    w.headContains(H1, M2)
    w.runs(H1, M2, 11, 'pass')
    const { code, warned, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('3000 file(s) changed')
    expect(warned).toContain('WARN')
    expect(warned).toContain('3000')
  })

  it('a list under the cap does not warn', async () => {
    const w = new FakeGitHub()
    w.prFiles = bigPr(2999, 10, MIGRATION)
    w.required = DB_REQUIRED
    w.headContains(H1, M2)
    w.runs(H1, M2, 11, 'pass')
    const { code, warned } = await w.run()

    expect(code).toBe(0)
    expect(warned).not.toContain('WARN')
  })

  it('a database-only PR of 3000 files gets no carve-out (its list may be cut off): the branch is updated', async () => {
    const w = staleWorld()
    w.prFiles = Array.from({ length: 3000 }, (_, i) => `supabase/migrations/2026100800${String(i).padStart(4, '0')}_x.sql`)
    w.required = DB_REQUIRED
    w.runs(H1, M1, 11)
    w.mainCompare[M1] = { status: 'ahead', files: [{ filename: 'components/page.tsx' }] }
    updateLandsAsH2(w)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).not.toContain('database-only PR')
    expect(w.called('update-branch')).toHaveLength(1)
  })

  it('...but a database-only PR of 150 files (complete list) still gets it: no update', async () => {
    const w = staleWorld()
    w.prFiles = Array.from({ length: 150 }, (_, i) => `supabase/migrations/2026100800${String(i).padStart(4, '0')}_x.sql`)
    w.required = DB_REQUIRED
    w.runs(H1, M1, 11)
    w.mainCompare[M1] = { status: 'ahead', files: [{ filename: 'components/page.tsx' }] }
    updateLandsAsH2(w)
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).toContain('database-only PR')
    expect(w.called('update-branch')).toHaveLength(0)
  })

  it('a first files read that fails stops the gate before any merge', async () => {
    const w = new FakeGitHub()
    w.headContains(H1, M2)
    w.runs(H1, M2, 11, 'pass')
    failFirst(w, isFilesRead, 10, err('HTTP 404: Not Found'))
    const { code, stderr } = await w.run()

    expect(code).toBe(2)
    expect(stderr).toContain('could not read the files PR #')
    expect(mergeCalls(w)).toHaveLength(0)
  })
})

describe('merge gate loop — managed-runner fallback hint', () => {
  it('names the managed-runner fallback when the ready-for-review runs never start', async () => {
    const w = new FakeGitHub()
    w.isDraft = true
    w.headContains(H1, M2) // not behind: no pre-ready update (item 3)
    w.runs(H1, M2, 11, 'skipping')
    // onReady schedules nothing: the runs never appear (e.g. queued on a dead Ubicloud label).
    const { text } = await w.run()
    expect(text).toContain('still no run for')
    expect(text).toContain('npm run ci:runner -- hosted all --requeue')
    expect(text).toContain('ci-allowance:hold') // without the hold the watchdog undoes the move within 3 hours
  })
})

// The review obligation follows main's ci.review_check at merge time (scripts/lib/review-check-policy.mjs), not the
// local REVIEW_CHECK: the Cross-model review status is posted by pipeline-guards.yml from the BASE branch.
describe('merge gate — the Cross-model review is owed per the policy on the base branch', () => {
  const TWO = ['Test integrity', 'Hard-stop scan']
  const REVIEW = 'Cross-model review'
  /** A head whose two older guards are green and whose review status is absent (the guard run, reading main, did not post it). */
  const noReview = (policy: FakeGitHub['reviewPolicy']) => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.headContains(H1, M2)
    w.pipelineContexts = TWO
    w.reviewArtifactState = policy === 'off' ? 'off' : 'success'
    w.reviewPolicy = policy
    return w
  }

  it('the enabling PR: main has the switch OFF, no review status, everything else green -> merges, with a NOTE', async () => {
    const w = noReview('off')
    const { code, text } = await w.run('--no-update')

    expect(code).toBe(0)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(text).not.toContain(`expected status "${REVIEW}"`)
    // The NOTE is for the case the local switch is on while main's is off (this PR's own situation).
    if (REVIEW_CHECK) expect(text).toContain('has not turned ci.review_check on yet, so the Cross-model review is not owed')
  })

  it('main has the switch ON and no review status -> blocked: expected status "Cross-model review" never reported', async () => {
    const w = noReview('on')
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain(`expected status "${REVIEW}" never reported`)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('main has the switch ON and the review status green -> merges', async () => {
    const w = noReview('on')
    w.pipelineContexts = [...TWO, REVIEW]
    const { code } = await w.run('--no-update')

    expect(code).toBe(0)
  })

  it('a policy that cannot be read fails closed: the review is owed (blocked without the status) and a NOTE says so', async () => {
    const w = noReview('unreadable')
    const { code, stderr, text } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain(`expected status "${REVIEW}" never reported`)
    expect(text).toContain('NOTE:')
    expect(text).toContain('is unknown, so the Cross-model review is owed')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a policy that cannot be read still merges once the review status is green', async () => {
    const w = noReview('unreadable')
    w.pipelineContexts = [...TWO, REVIEW]
    const { code, text } = await w.run('--no-update')

    expect(code).toBe(0)
    expect(text).toContain('is unknown, so the Cross-model review is owed')
  })

  it('an ON switch written after an unindented comment inside ci is read as ON (Codex R2): no review status -> blocked', async () => {
    const w = noReview('unindented-comment')
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain(`expected status "${REVIEW}" never reported`)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a pipeline.yml with no readable ci block also fails closed', async () => {
    const w = noReview('garbage')
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain(`expected status "${REVIEW}" never reported`)
  })

  it('the policy is read at main\'s CURRENT tip', async () => {
    const w = noReview('on')
    await w.run('--no-update')

    expect(w.calls.some((c) => c.some((a) => a.includes(`/contents/.claude/pipeline.yml?ref=${M2}`)))).toBe(true)
  })

  it('main turning the switch on while the gate waits is picked up before judging', async () => {
    const w = noReview('off')
    w.runs(H1, M2, 11, 'pending')
    w.at(30_000, () => {
      w.setBucket('pass')
      w.reviewPolicy = 'on'
      w.tip = M3
      w.headContains(H1, M3)
    })
    const { code, stderr } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(stderr).toContain(`expected status "${REVIEW}" never reported`)
  })

  // The policy, not the local constant, decides - in BOTH directions.
  it('expectedFor takes the policy over the local constant in both directions', () => {
    const files = ['scripts/some-script.mjs']
    const owed = (opts?: { reviewCheck?: boolean }) => expectedFor(files, opts).some((c: { name: string }) => c.name === REVIEW)
    expect(owed({ reviewCheck: false })).toBe(false)
    expect(owed({ reviewCheck: true })).toBe(true)
    expect(owed()).toBe(REVIEW_CHECK)
  })
})

// ── merge-hold: the cooperative lock (scripts/lib/merge-hold.mjs) ───────────────────────────────────
//
// The fake serves the hold list (`gh pr list --label merge-hold --limit 100`), each PR's paginated
// `issues/N/events` and records `pr edit`, `pr comment` and `label create`; it ASSERTS the exact argv of each.
// Clock: 06:00 UTC = 14:00 PHT, so "30 minutes ago" is held since 13:30 PHT and expires 15:00 PHT (TTL 90 min).
describe('merge gate — merge-hold (cooperative lock)', () => {
  const NOW = Date.parse('2026-11-04T06:00:00Z')
  /** H1 green against current main: the gate would merge it. */
  function holdWorld() {
    const w = new FakeGitHub()
    w.t = NOW
    w.runs(H1, M2, 11)
    w.headContains(H1, M2)
    return w
  }
  /** H1 green but tested an older main: stale. */
  function staleHoldWorld() {
    const w = new FakeGitHub()
    w.t = NOW
    w.runs(H1, M1, 11)
    return w
  }
  const edits = (w: FakeGitHub) => w.called('edit').map((a) => a[3])

  describe('the check', () => {
    it("another PR's active hold refuses, naming the PR, title, held-since and expiry (PHT) and the ways on", async () => {
      const w = holdWorld()
      w.addHold(1400, { minutesAgo: 30, title: 'Add roster card' })
      const { code, stderr, stdout } = await w.run()

      expect(code).toBe(1)
      expect(stderr).toContain('MERGE BLOCKED')
      expect(stderr).toContain('PR #1400 "Add roster card" holds the merge queue — merge-hold since 13:30 PHT, expires 15:00 PHT')
      expect(stderr).toContain('Merge #1400 first, wait until 15:00 PHT for it to expire, or re-run with `--ignore-hold --reason "<why>"`')
      expect(stdout).not.toContain('MERGE BLOCKED')
      expect(mergeCalls(w)).toHaveLength(0)
      expect(w.mutations()).toHaveLength(0) // a refusal by a hold changes nothing
    })

    it('an expired hold is ignored: expiry is exactly at 90 minutes', async () => {
      for (const [minutesAgo, merged] of [[89, false], [90, true], [200, true]] as const) {
        const w = holdWorld()
        w.addHold(1400, { minutesAgo })
        const { code } = await w.run()
        expect(code, `${minutesAgo} min`).toBe(merged ? 0 : 1)
        expect(mergeCalls(w), `${minutesAgo} min`).toHaveLength(merged ? 1 : 0)
      }
    })

    it("this PR's own active hold passes (and the merge takes the label off afterwards)", async () => {
      const w = holdWorld()
      w.addHold(PR, { minutesAgo: 10 })
      const { code } = await w.run()

      expect(code).toBe(0)
      expect(mergeCalls(w)).toHaveLength(1)
      expect(edits(w)).toEqual(['--remove-label'])
      expect(w.labels).not.toContain('merge-hold')
    })

    it('two holds: the OLDER one passes, the younger is refused; a tie goes to the lower PR number', async () => {
      const cases: { own: number; other: number; ownMin: number; otherMin: number; merges: boolean; why: string }[] = [
        { own: PR, other: 1400, ownMin: 20, otherMin: 30, merges: false, why: 'other is older' },
        { own: PR, other: 1400, ownMin: 30, otherMin: 20, merges: true, why: 'other is younger' },
        { own: PR, other: 1200, ownMin: 20, otherMin: 20, merges: false, why: 'tie: other has the lower number' },
        { own: PR, other: 1400, ownMin: 20, otherMin: 20, merges: true, why: 'tie: other has the higher number' },
      ]
      for (const c of cases) {
        const w = holdWorld()
        w.addHold(c.own, { minutesAgo: c.ownMin })
        w.addHold(c.other, { minutesAgo: c.otherMin })
        const { code, stderr } = await w.run()
        expect(code, c.why).toBe(c.merges ? 0 : 1)
        if (!c.merges) expect(stderr, c.why).toContain(`PR #${c.other} `)
      }
    })

    it('an active hold with an UNKNOWN timestamp is the oldest: it blocks a known hold and is never blocked by one', async () => {
      const blocking = holdWorld()
      blocking.addHold(PR, { minutesAgo: 80 }) // our hold is the oldest KNOWN one
      blocking.addHold(1400, { createdAt: 'not-a-date' })
      const a = await blocking.run()
      expect(a.code).toBe(1)
      expect(a.stderr).toContain('PR #1400 "other PR 1400" holds the merge queue — merge-hold with an unreadable held-since time')

      const unknownOwn = holdWorld()
      unknownOwn.addHold(PR, { createdAt: null })
      unknownOwn.addHold(1400, { minutesAgo: 85 })
      expect((await unknownOwn.run()).code).toBe(0)

      const bothUnknown = holdWorld()
      bothUnknown.addHold(PR, { createdAt: 'x' })
      bothUnknown.addHold(1200, { createdAt: 'y' })
      expect((await bothUnknown.run()).code).toBe(1) // tie by number: #1200 first
      const ours = holdWorld()
      ours.addHold(PR, { createdAt: 'x' })
      ours.addHold(1400, { createdAt: 'y' })
      expect((await ours.run()).code).toBe(0)
    })

    it("a hold's age is its PR's LATEST merge-hold event, whichever order GitHub lists them in", async () => {
      // Re-labelled 10 min ago, after an old event 200 min ago: active (listed old-first and new-first).
      for (const order of [[200, 10], [10, 200]]) {
        const w = holdWorld()
        for (const m of order) w.addHold(1400, { minutesAgo: m })
        expect((await w.run()).code, order.join(',')).toBe(1)
      }
      // Only old events: expired.
      const w = holdWorld()
      for (const m of [200, 100]) w.addHold(1400, { minutesAgo: m })
      expect((await w.run()).code).toBe(0)
    })

    it('draft and pipeline-blocked holders are ignored', async () => {
      const w = holdWorld()
      w.addHold(1400, { minutesAgo: 5, isDraft: true })
      w.addHold(1500, { minutesAgo: 5, labels: ['merge-hold', 'pipeline-blocked'] })
      expect((await w.run()).code).toBe(0)
    })

    it('malformed and future timestamps: an unreadable one is active, a future one is age 0', async () => {
      for (const createdAt of ['garbage', null, '']) {
        const w = holdWorld()
        w.addHold(1400, { createdAt })
        const { code, stderr } = await w.run()
        expect(code, String(createdAt)).toBe(1)
        expect(stderr).toContain('unreadable held-since time')
        expect(stderr).toContain('--ignore-hold')
      }
      const future = holdWorld()
      future.addHold(1400, { createdAt: isoAt(NOW + 60 * 60_000) }) // an hour ahead of our clock
      const { code, stderr } = await future.run()
      expect(code).toBe(1)
      expect(stderr).toContain('merge-hold since 14:00 PHT, expires 15:30 PHT') // age 0 = now
    })

    it('an unreadable list refuses (nothing merges on a guess): the list, or any holder\'s events', async () => {
      const list = holdWorld()
      list.prListFails = true
      const a = await list.run()
      expect(a.code).toBe(1)
      expect(a.stderr).toContain('could not read the merge-hold list')
      expect(a.stderr).toContain('--ignore-hold')
      expect(mergeCalls(list)).toHaveLength(0)

      const events = holdWorld()
      events.addHold(1400, { minutesAgo: 400, eventsUnreadable: true })
      const b = await events.run()
      expect(b.code).toBe(1)
      expect(b.stderr).toContain("could not read PR #1400's label events")
      expect(mergeCalls(events)).toHaveLength(0)
    })

    it('a list of exactly 100 is refused as possibly truncated; 99 is read in full', async () => {
      for (const [count, ok] of [[99, true], [100, false]] as const) {
        const w = holdWorld()
        for (let i = 0; i < count; i++) w.addHold(2000 + i, { minutesAgo: 5, isDraft: true })
        const { code, stderr } = await w.run()
        expect(code, String(count)).toBe(ok ? 0 : 1)
        if (!ok) expect(stderr).toContain('the most it returns at once, so the list may be cut off')
      }
    })

    it('the hold list is read after the checks and freshness are judged: a red check is reported, not hidden by a hold', async () => {
      const w = holdWorld()
      w.setBucket('fail')
      w.addHold(1400, { minutesAgo: 5 })
      const { code, stderr } = await w.run()
      expect(code).toBe(1)
      expect(stderr).not.toContain('holds the merge queue')
      expect(w.prListCalls).toBe(0)
    })
  })

  describe('the pre-merge re-read', () => {
    it('a hold placed while the gate was busy is caught by the re-read right before the merge', async () => {
      const w = holdWorld()
      // The first hold read finds nothing; the hold lands between it and the last look at the PR.
      w.onLabelsRead = (world) => world.addHold(1400, { minutesAgo: 0, title: 'Late arrival' })
      const { code, stderr } = await w.run()

      expect(code).toBe(1)
      expect(stderr).toContain('PR #1400 "Late arrival" holds the merge queue')
      expect(mergeCalls(w)).toHaveLength(0)
      expect(w.prListCalls).toBe(2) // once at the first judgement, once in the re-read
    })

    it('a hold placed after the final snapshot does NOT stop that merge (documented limit: cooperative, not exclusion)', async () => {
      const w = holdWorld()
      w.onMerge = (world) => {
        world.addHold(1400, { minutesAgo: 0 })
        return ok(`✓ Squashed and merged pull request #${PR}`)
      }
      const { code } = await w.run()
      expect(code).toBe(0)
      expect(mergeCalls(w)).toHaveLength(1)
      expect(w.prListCalls).toBe(2)
    })
  })

  describe('--ignore-hold', () => {
    it('needs --reason, and --reason needs --ignore-hold (usage errors, nothing read)', async () => {
      const a = holdWorld()
      const x = await a.run('--ignore-hold')
      expect(x.code).toBe(2)
      expect(x.stderr).toContain('--ignore-hold needs --reason')
      expect(a.calls.filter((c) => c[0] !== 'auth')).toHaveLength(0)

      const b = holdWorld()
      const y = await b.run('--reason', 'because')
      expect(y.code).toBe(2)
      expect(y.stderr).toContain('--reason only goes with --ignore-hold')
    })

    it('merges past another PR\'s hold, logs it, and leaves the reason on the PR', async () => {
      const w = holdWorld()
      w.addHold(1400, { minutesAgo: 5 })
      const { code, stdout } = await w.run('--ignore-hold', '--reason', 'hold abandoned, session closed')

      expect(code).toBe(0)
      expect(mergeCalls(w)).toHaveLength(1)
      expect(stdout).toContain('--ignore-hold: merge-hold NOT checked — reason: hold abandoned, session closed')
      expect(w.comments).toEqual([
        { pr: PR, body: 'merge-hold ignored: `npm run merge` was run with --ignore-hold on this PR. Reason: hold abandoned, session closed' },
      ])
      expect(w.prListCalls).toBe(0) // nothing to read: the check is skipped
    })

    it('skips ONLY the hold check: red checks, safety labels, a moved head pin and stale checks still refuse', async () => {
      const args = ['--ignore-hold', '--reason=testing']
      const red = holdWorld()
      red.setBucket('fail')
      red.addHold(1400, { minutesAgo: 5 })
      expect((await red.run(...args)).code).toBe(1)
      expect(mergeCalls(red)).toHaveLength(0)

      const label = holdWorld()
      label.labels = ['awaiting-review']
      label.addHold(1400, { minutesAgo: 5 })
      const l = await label.run(...args)
      expect(l.code).toBe(1)
      expect(l.stderr).toContain('awaiting-review')

      const pin = holdWorld()
      pin.addHold(1400, { minutesAgo: 5 })
      const p = await pin.run(...args, '--expect-head', H2) // the PR is at H1
      expect(p.code).toBe(1)
      expect(p.stderr).toContain('does not match the PR\'s head')

      const stale = staleHoldWorld()
      stale.addHold(1400, { minutesAgo: 5 })
      const s = await stale.run(...args, '--no-update')
      expect(s.code).toBe(1)
      expect(s.stderr).toContain('older main')

      for (const world of [red, label, pin, stale]) {
        expect(mergeCalls(world)).toHaveLength(0)
        expect(world.comments).toHaveLength(0) // the override is only logged on a merge that happens
      }
    })

    it('under --dry-run it comments nothing', async () => {
      const w = holdWorld()
      w.addHold(1400, { minutesAgo: 5 })
      const { code } = await w.run('--dry-run', '--ignore-hold', '--reason', 'looking')
      expect(code).toBe(0)
      expect(w.mutations()).toHaveLength(0)
    })
  })

  describe('a stale refusal takes a place in the queue', () => {
    for (const [name, flags] of [
      ['--no-update', ['--no-update']],
      ['--expect-head', ['--no-update', '--expect-head', H1]],
      ['--expect-head alone', ['--expect-head', H1]],
    ] as const) {
      it(`${name}: label created (idempotent), added, CONFIRMED by a fresh event; the exit stays the stale refusal's`, async () => {
        const w = staleHoldWorld()
        const { code, stdout, stderr } = await w.run(...flags)

        expect(code).toBe(1)
        expect(stderr).toContain('older main')
        expect(w.calls.filter((a) => a[0] === 'label')).toHaveLength(1)
        expect(edits(w)).toEqual(['--add-label'])
        expect(w.labels).toContain('merge-hold')
        expect(stdout).toContain(`merge-hold acquired on PR #${PR} — confirmed. Other sessions' merges pause until 15:30 PHT (90 min), or until this PR merges.`)
        expect(stderr).not.toContain('hold:queued-behind')
        expect(w.called('update-branch')).toHaveLength(0)
      })
    }

    it('label missing -> created -> added; label already there -> the create is harmless', async () => {
      const missing = staleHoldWorld()
      await missing.run('--no-update')
      expect(missing.labelExists).toBe(true)
      expect(missing.calls.map((a) => a[0] + ' ' + a[1]).filter((c) => c === 'label create' || c === 'pr edit')).toEqual(['label create', 'pr edit'])

      const there = staleHoldWorld()
      there.labelExists = true
      const { code, stdout } = await there.run('--no-update')
      expect(code).toBe(1)
      expect(edits(there)).toEqual(['--add-label'])
      expect(stdout).toContain('confirmed')
    })

    it('with an OLDER hold on another PR it says hold:queued-behind and not to update the branch — but still takes its own place', async () => {
      const w = staleHoldWorld()
      w.addHold(1400, { minutesAgo: 30, title: 'Roster card' })
      const { code, stderr } = await w.run('--no-update')

      expect(code).toBe(1)
      expect(stderr).toContain('hold:queued-behind  queued behind #1400 — do NOT update this branch until #1400 merges')
      expect(stderr).toContain('PR #1400 "Roster card" holds the merge queue — merge-hold since 13:30 PHT, expires 15:00 PHT')
      expect(edits(w)).toEqual(['--add-label']) // its own hold is its queue slot
    })

    it('a YOUNGER hold elsewhere does not queue us behind it (we hold first)', async () => {
      const w = staleHoldWorld()
      w.addHold(1400, { minutesAgo: 0 })
      const { stderr } = await w.run('--no-update')
      expect(stderr).not.toContain('hold:queued-behind')
    })

    it('an ACTIVE hold is never renewed: no label calls, no new event', async () => {
      const w = staleHoldWorld()
      w.addHold(PR, { minutesAgo: 10 })
      const before = w.ownHoldEvents.length
      const { code, stdout } = await w.run('--no-update')
      expect(code).toBe(1)
      expect(w.mutations()).toHaveLength(0)
      expect(w.ownHoldEvents).toHaveLength(before)
      expect(stdout).toContain('merge-hold already held on PR #1300 since 13:50 PHT (expires 15:20 PHT) — kept, not extended.')
    })

    it('an EXPIRED hold is renewed: remove, then add, confirmed by a fresh event', async () => {
      const w = staleHoldWorld()
      w.addHold(PR, { minutesAgo: 100 })
      const { code, stdout } = await w.run('--no-update')
      expect(code).toBe(1)
      expect(edits(w)).toEqual(['--remove-label', '--add-label'])
      expect(w.calls.filter((a) => a[0] === 'label')).toHaveLength(0) // the label exists
      expect(stdout).toContain('merge-hold renewed on PR #1300 — confirmed')
    })

    it('a failing add warns and leaves the exit code alone', async () => {
      const w = staleHoldWorld()
      w.addLabelFails = true
      const { code, warned } = await w.run('--no-update')
      expect(code).toBe(1)
      expect(warned).toContain('merge-hold NOT taken on PR #1300: adding the label failed')
    })

    it('a failing renewal warns and leaves the exit code alone', async () => {
      const w = staleHoldWorld()
      w.addHold(PR, { minutesAgo: 100 })
      w.removeLabelFails = true
      const { code, warned } = await w.run('--no-update')
      expect(code).toBe(1)
      expect(warned).toContain('merge-hold NOT renewed on PR #1300')
      expect(edits(w)).toEqual(['--remove-label']) // never adds on top of a label it could not clear
    })

    it('"held" needs a fresh event: one re-read after ~3 s (injected clock), else "NOT confirmed"', async () => {
      const lag = staleHoldWorld()
      lag.addEventLagsMs = 2_000
      const a = await lag.run('--no-update')
      expect(a.stdout).toContain('confirmed')
      expect(lag.sleeps.filter(([k, ms]) => k === 'sync' && ms === 3_000)).toHaveLength(1)

      const never = staleHoldWorld()
      never.addWritesNoEvent = true
      const b = await never.run('--no-update')
      expect(b.code).toBe(1)
      expect(b.warned).toContain('merge-hold NOT confirmed on PR #1300')
      expect(never.sleeps.filter(([k, ms]) => k === 'sync' && ms === 3_000)).toHaveLength(1)
    })

    it('other refusals take no hold: a red check with --no-update changes nothing', async () => {
      const w = staleHoldWorld()
      w.setBucket('fail')
      const { code } = await w.run('--no-update')
      expect(code).toBe(1)
      expect(w.mutations()).toHaveLength(0)
    })

    it('without --no-update / --expect-head the gate updates the branch and takes no hold', async () => {
      const w = staleHoldWorld()
      updateLandsAsH2(w)
      const { code } = await w.run()
      expect(code).toBe(0)
      expect(w.mutations()).toHaveLength(0)
      expect(w.called('update-branch')).toHaveLength(1)
    })

    describe('a plain run reads the hold BEFORE updating a stale branch (R1-F1)', () => {
      it('stale behind another PR\'s active hold: refused as queued-behind, ZERO update-branch calls, takes its own place', async () => {
        const w = staleHoldWorld()
        updateLandsAsH2(w)
        w.addHold(1400, { minutesAgo: 30, title: 'Roster card' })
        const { code, stderr } = await w.run()

        expect(code).toBe(1)
        expect(w.called('update-branch')).toHaveLength(0)
        expect(stderr).toContain('hold:queued-behind  queued behind #1400 — do NOT update this branch until #1400 merges')
        expect(stderr).toContain('PR #1400 "Roster card" holds the merge queue')
        expect(mergeCalls(w)).toHaveLength(0)
        expect(edits(w)).toEqual(['--add-label']) // its own hold is its queue slot
      })

      // Main keeps moving so the SECOND update would sit out the settle delay (UPDATE_SETTLE_MS * updatesDone).
      const settleSleeps = (w: FakeGitHub) => w.sleeps.filter(([k, ms]) => k === 'async' && ms === UPDATE_SETTLE_MS)

      it('a hold taken after the first update refuses BEFORE the settle sleep: one update, no waiting (R2-F1)', async () => {
        const w = staleHoldWorld()
        mainKeepsMoving(w, 2)
        // Another PR takes the queue right after our first update lands.
        w.onUpdate = ((inner) => (world: FakeGitHub) => {
          const res = inner(world)
          if (world.called('update-branch').length === 1) world.addHold(1400, { minutesAgo: 1, title: 'Roster card' })
          return res
        })(w.onUpdate)
        const { code, stderr } = await w.run()

        expect(code).toBe(1)
        expect(w.called('update-branch')).toHaveLength(1)
        expect(settleSleeps(w)).toHaveLength(0) // refused before sleeping for an update it would not make
        expect(stderr).toContain('hold:queued-behind  queued behind #1400 — do NOT update this branch until #1400 merges')
        expect(mergeCalls(w)).toHaveLength(0)
      })

      it('a hold taken DURING the settle sleep is caught right before the update: no second update-branch (R2-B2)', async () => {
        const w = staleHoldWorld()
        mainKeepsMoving(w, 2)
        const inner = w.clock.sleep
        w.clock.sleep = async (ms: number) => {
          await inner(ms)
          if (ms === UPDATE_SETTLE_MS && !w.holdPrs[1400]) w.addHold(1400, { minutesAgo: 1, title: 'Roster card' })
        }
        const { code, stderr } = await w.run()

        expect(code).toBe(1)
        expect(settleSleeps(w)).toHaveLength(1) // it did sleep: nobody held the queue yet
        expect(w.called('update-branch')).toHaveLength(1) // and the wake-up check refused the second one
        expect(stderr).toContain('hold:queued-behind  queued behind #1400 — do NOT update this branch until #1400 merges')
        expect(stderr).toContain('PR #1400 "Roster card" holds the merge queue')
        expect(mergeCalls(w)).toHaveLength(0)
      })

      it('--ignore-hold is the deliberate override: the branch is updated as before', async () => {
        const w = staleHoldWorld()
        updateLandsAsH2(w)
        w.addHold(1400, { minutesAgo: 30 })
        const { code } = await w.run('--ignore-hold', '--reason', 'owner says go')
        expect(code).toBe(0)
        expect(w.called('update-branch')).toHaveLength(1)
      })

      it('an unreadable hold list refuses before any update (never a pass on a guess)', async () => {
        const w = staleHoldWorld()
        updateLandsAsH2(w)
        w.prListFails = true
        const { code, stderr } = await w.run()
        expect(code).toBe(1)
        expect(stderr).toContain('could not read the merge-hold list')
        expect(w.called('update-branch')).toHaveLength(0)
      })
    })
  })

  describe('--dry-run changes nothing', () => {
    for (const [name, flags] of [
      ['--no-update', ['--no-update']],
      ['--expect-head', ['--expect-head', H1]],
    ] as const) {
      it(`a stale ${name} dry run performs zero mutations and reports the hold verdict`, async () => {
        const w = staleHoldWorld()
        w.addHold(1400, { minutesAgo: 30 })
        const { code, stdout, stderr } = await w.run('--dry-run', ...flags)
        expect(code).toBe(1)
        expect(w.mutations()).toHaveLength(0)
        expect(stdout).toContain('--dry-run: a real run would take a merge-hold on this PR')
        expect(stderr).toContain('hold:queued-behind  queued behind #1400')
      })
    }

    it('a plain stale dry run behind a hold reports queued-behind and mutates nothing', async () => {
      const w = staleHoldWorld()
      w.addHold(1400, { minutesAgo: 30 })
      const { code, stderr, stdout } = await w.run('--dry-run')
      expect(code).toBe(1)
      expect(w.mutations()).toHaveLength(0)
      expect(w.called('update-branch')).toHaveLength(0)
      expect(stderr).toContain('hold:queued-behind  queued behind #1400')
      expect(stderr).toContain('A real run would NOT update the branch while another PR holds the merge queue.')
      expect(stdout).not.toContain('a real run would take a merge-hold')
    })

    it('a plain stale dry run with no hold still says a real run would update the branch', async () => {
      const w = staleHoldWorld()
      const { code, stderr } = await w.run('--dry-run')
      expect(code).toBe(1)
      expect(w.mutations()).toHaveLength(0)
      expect(stderr).toContain('A real run would bring the branch up to date with main')
      expect(stderr).not.toContain('hold:queued-behind')
    })

    it('a fresh dry run reports a blocking hold (exit 1) without touching anything, and a clear one passes', async () => {
      const held = holdWorld()
      held.addHold(1400, { minutesAgo: 5 })
      const a = await held.run('--dry-run')
      expect(a.code).toBe(1)
      expect(a.stderr).toContain('PR #1400')
      expect(held.mutations()).toHaveLength(0)

      const own = holdWorld()
      own.addHold(PR, { minutesAgo: 5 })
      const b = await own.run('--dry-run')
      expect(b.code).toBe(0)
      expect(b.stdout).toContain('No other PR holds the merge queue.')
      expect(own.mutations()).toHaveLength(0) // the label stays, nothing is cleaned up
      expect(own.labels).toContain('merge-hold')
    })
  })

  describe('release', () => {
    it('a successful merge removes the label; a failure to remove only warns', async () => {
      const ok1 = holdWorld()
      ok1.addHold(PR, { minutesAgo: 5 })
      expect((await ok1.run()).code).toBe(0)
      expect(ok1.labels).not.toContain('merge-hold')

      const failing = holdWorld()
      failing.addHold(PR, { minutesAgo: 5 })
      failing.removeLabelFails = true
      const r = await failing.run()
      expect(r.code).toBe(0)
      expect(r.warned).toContain('could not remove merge-hold from PR #1300')
    })

    it('a PR that never held makes no label call on merge', async () => {
      const w = holdWorld()
      expect((await w.run()).code).toBe(0)
      expect(w.mutations()).toHaveLength(0)
    })

    it('a refused merge leaves the label (the hold stays until it expires or the PR merges)', async () => {
      const w = holdWorld()
      w.addHold(PR, { minutesAgo: 5 })
      w.setBucket('fail')
      expect((await w.run()).code).toBe(1)
      expect(w.labels).toContain('merge-hold')
      expect(w.mutations()).toHaveLength(0)
    })
  })
})

describe('merge gate loop — behind main but disjoint (merge.behind_base: disjoint in main\'s pipeline config)', () => {
  // The pipeline's `P merge --owner-go` accepts a PR that lacks commits of main when main's new files are disjoint from it, then
  // runs `npm run merge -- <pr> --no-update --expect-head <sha>`. "Typecheck + Vitest" and "Static guards" watch every non-docs
  // file, so without this the gate called such a PR stale and, unable to update, refused: the owner's ruling was inert (R1-B1).
  const DISJOINT = 'merge:\n  behind_base: disjoint\n  behind_base_stale_paths: ["package.json", "supabase/**", "scripts/**", "e2e/**"]\n'
  const UPDATE = 'merge:\n  behind_base: update\n'
  const PINNED = ['--no-update', '--expect-head', H1]
  const file = (filename: string, status = 'modified', previous_filename?: string) => ({ filename, status, ...(previous_filename ? { previous_filename } : {}) })
  const contentsRefs = (w: FakeGitHub) =>
    w.calls.flatMap((a) => a.filter((s) => /\/contents\/\.claude\/pipeline\.yml\?ref=/.test(s)).map((s) => s.split('?ref=')[1]))

  /** A components-only PR whose green runs tested M1; main is M2 and moved by `mainFiles`. */
  function behindWorld(mainFiles: ReturnType<typeof file>[], policy: string | null = DISJOINT) {
    const w = staleWorld()
    w.prFiles = ['components/bar.tsx']
    w.mainCompare[M1] = { status: 'ahead', files: mainFiles }
    if (policy !== null) w.mergePolicy = policy
    updateLandsAsH2(w) // what a run that MAY update would do (must not happen in the pinned runs)
    return w
  }
  const refused = (w: FakeGitHub, code: number, text: string) => {
    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(0)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(text).toContain('STILL STALE  "Typecheck + Vitest"')
  }

  it('merges the pinned head: main changed only an unrelated app file and its tip config says disjoint', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(1)
    expect(matchedHead(w)).toBe(H1)
    expect(text).toContain(
      "BEHIND, ACCEPTED (merge.behind_base: disjoint in main's .claude/pipeline.yml): main's 1 new file(s) since aaaaaaaa touch none of this PR's files or how its checks run.",
    )
    // The policy came from main's TIP by sha, never from a branch ref.
    expect(contentsRefs(w).every((ref) => ref === M2)).toBe(true)
    expect(contentsRefs(w).length).toBeGreaterThan(0)
  })

  it('--no-update alone is enough (the gate may not update); the last look and --match-head-commit still apply', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    w.onLabelsRead = (world) => {
      world.labels.push('pipeline-blocked')
    }
    const { code, text } = await w.run('--no-update')

    expect(code).toBe(1)
    expect(text).toContain('BEHIND, ACCEPTED')
    expect(mergeCalls(w)).toHaveLength(0)
    expect(text).toContain('pipeline-blocked')
  })

  it('holds still apply to an accepted behind PR', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    w.addHold(1500, { minutesAgo: 5 })
    const { code, text } = await w.run(...PINNED)

    expect(text).toContain('BEHIND, ACCEPTED')
    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('--dry-run alongside the pin reports clean without merging', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    const { code, text } = await w.run(...PINNED, '--dry-run')

    expect(code).toBe(0)
    expect(text).toContain('BEHIND, ACCEPTED')
    expect(text).toContain('--dry-run: not merging.')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('refuses when main\'s tip config says update (the default) — as before this rule', async () => {
    const w = behindWorld([file('app/foo/page.tsx')], UPDATE)
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
    expect(text).toContain('merge.behind_base is "update"')
  })

  it('refuses when main\'s tip config has no merge section at all', async () => {
    const w = behindWorld([file('app/foo/page.tsx')], null)
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
  })

  it('refuses when main\'s tip config cannot be read', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    w.reviewPolicy = 'unreadable'
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
  })

  it('reads the policy at main\'s tip: the PR branch\'s own copy saying disjoint changes nothing', async () => {
    const w = behindWorld([file('app/foo/page.tsx')], UPDATE)
    // What the PR's head (and any branch ref) would serve: disjoint. The gate must never ask for it.
    w.ymlByRef[H1] = policyYml(false) + DISJOINT
    w.ymlByRef['agent/branch'] = policyYml(false) + DISJOINT
    w.ymlByRef.main = policyYml(false) + DISJOINT
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
    expect(contentsRefs(w).every((ref) => ref === M2)).toBe(true)
  })

  it('refuses when main changed a file the PR changes', async () => {
    const w = behindWorld([file('components/bar.tsx')])
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
    expect(text).toContain('components/bar.tsx')
  })

  it('refuses when main renamed away a file the PR changes (the old name counts)', async () => {
    const w = behindWorld([file('lib/moved.ts', 'renamed', 'components/bar.tsx')])
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('components/bar.tsx')
  })

  it.each([
    ['package.json', 'package.json'],
    ['a script', 'scripts/x.mjs'],
    ['an e2e spec', 'e2e/x.spec.ts'],
    ['a workflow', '.github/workflows/a.yml'],
    ['.nvmrc', '.nvmrc'],
  ])('refuses when main changed %s (it changes how the checks run)', async (_label, changed) => {
    const w = behindWorld([file('app/foo/page.tsx'), file(changed)])
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('changes how the checks run')
  })

  // The PR adds `added` (so it changes it too); main removed `removed`; `tip` lists the files that exist at main's tip.
  function removalWorld(removed: string[], added: string[], tip: string[] | null) {
    const w = behindWorld(removed.map((r) => file(r, 'removed')))
    w.prFiles = added
    w.prFileStatus = Object.fromEntries(added.map((p) => [p, { status: 'added' }]))
    w.tipFiles = tip
    return w
  }

  it('refuses when main emptied the directory the PR ADDS a file into (the tip tree has no components/)', async () => {
    const w = removalWorld(['components/old.tsx'], ['components/new.tsx'], ['app/page.tsx'])
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
    expect(text).toContain('components/old.tsx')
    expect(text).toContain('emptying components/')
  })

  it('accepts when the directory the PR adds into still exists at main\'s tip (main removed another file there; was refused: #1698)', async () => {
    const w = removalWorld(['components/old.tsx'], ['components/new.tsx'], ['components/keep.tsx', 'app/page.tsx'])
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(text).toContain('BEHIND, ACCEPTED')
    expect(mergeCalls(w)).toHaveLength(1)
    expect(matchedHead(w)).toBe(H1)
    expect(w.called('update-branch')).toHaveLength(0)
    // the root tree of main's TIP only
    expect(w.treeReads).toEqual([M2]) // components/ is one level deep: the root tree names it
  })

  it('refuses when main removed the last file under a child directory and the PR adds a file in the parent (git drops the empty directory; R3-B1)', async () => {
    const w = removalWorld(['components/a/sub/x.ts'], ['components/a/new.ts'], ['components/b/y.ts'])
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('components/a/sub/x.ts')
    expect(text).toContain('emptying components/a/')
    expect(w.called('update-branch')).toHaveLength(0)
  })

  it('accepts the same shape when components/a still holds other files at the tip', async () => {
    const w = removalWorld(['components/a/sub/x.ts'], ['components/a/new.ts'], ['components/a/other.ts'])
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(text).toContain('BEHIND, ACCEPTED')
  })

  it('looks the directory up case-exactly: a case-only difference at the tip reads as missing (fail closed)', async () => {
    const w = removalWorld(['components/old.tsx'], ['components/new.tsx'], ['Components/keep.tsx'])
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('emptying components/')
  })

  it('does not take a FILE named like the directory for the directory', async () => {
    const w = removalWorld(['components/old.tsx'], ['components/new.tsx'], ['components'])
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
  })

  it.each([
    ['a trees call fails', (w: FakeGitHub) => { w.treesFail = true }],
    ['a tree is truncated', (w: FakeGitHub) => { w.treesPatch = { truncated: true } }],
    ['a tree has no list of entries', (w: FakeGitHub) => { w.treesPatch = { tree: 'nope' } }],
  ])('refuses when %s (the directory\'s existence is unknown)', async (_label, bend) => {
    const w = removalWorld(['components/old.tsx'], ['components/new.tsx'], ['components/keep.tsx'])
    bend(w)
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
    expect(text).toContain('could not read whether components/ still exists')
  })

  it('reads each tree once per run: one lookup for two added files in one directory', async () => {
    const w = removalWorld(['components/a/sub/x.ts', 'components/a/sub/y.ts'], ['components/a/n1.ts', 'components/a/n2.ts'], ['components/a/keep.ts'])
    const { code, text } = await w.run(...PINNED)
    expect(text).toContain('BEHIND, ACCEPTED')
    expect(code).toBe(0)
    expect(w.treeReads).toEqual([M2, 'T:components']) // one lookup (components/a), one read per level
  })

  it('accepts when main removed a file in another top-level directory than the one the PR adds into (R3-B1)', async () => {
    const w = removalWorld(['app/a/x.ts'], ['components/y.ts'], null)
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(text).toContain('BEHIND, ACCEPTED')
    expect(w.treeReads).toEqual([])
  })

  it('accepts a modify-only PR although main removed a file elsewhere in the same top-level directory (#1698)', async () => {
    // The modified file still exists on main (else rule 3 would see the shared path), so its directory is not gone.
    const w = behindWorld([file('components/a/x.ts', 'removed')])
    w.prFiles = ['components/b/y.ts']
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(text).toContain('BEHIND, ACCEPTED')
    expect(mergeCalls(w)).toHaveLength(1)
    expect(matchedHead(w)).toBe(H1)
    expect(w.called('update-branch')).toHaveLength(0)
  })

  it('refuses when the read carries no per-file status (which paths are new is unknown)', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    w.prFilesWithStatus = false
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
    expect(text).toContain('which of the PR')
  })

  it('refuses a compare that carries no per-file status (a removal could hide in it)', async () => {
    const w = behindWorld([])
    w.mainCompare[M1] = { status: 'ahead', files: [{ filename: 'app/foo/page.tsx' }] }
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
  })

  it.each([
    ['a diverged compare', { status: 'diverged', files: [file('app/foo/page.tsx')] }],
    ['a compare cut off at 300 files', { status: 'ahead', files: Array.from({ length: 300 }, (_, i) => file(`app/n${i}.tsx`)) }],
  ])('refuses on %s', async (_label, cmp) => {
    const w = behindWorld([])
    w.mainCompare[M1] = cmp
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
  })

  it('refuses when the compare cannot be read', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    w.compareFails = true
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it.each([
    ['mergeable is UNKNOWN', { mergeable: 'UNKNOWN' }],
    ['mergeStateStatus is DIRTY', { mergeStateStatus: 'DIRTY' }],
    ['mergeStateStatus is BEHIND (strict protection: GitHub itself refuses)', { mergeStateStatus: 'BEHIND' }],
  ])('refuses when GitHub says %s', async (_label, patch) => {
    const w = behindWorld([file('app/foo/page.tsx')])
    Object.assign(w, patch)
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
  })

  it('refuses when main\'s tip moved while its new commits were being read', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    const orig = w.gh
    w.gh = (args: string[]) => {
      const r = orig(args)
      // main moves right after the gate asks GitHub about mergeability, the last read before the tip check
      if (args[0] === 'pr' && args.includes('mergeable,mergeStateStatus')) w.tip = M3
      return r
    }
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
    expect(text).toContain('main moved again')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it.each([
    ['Static guards', 11],
    ['Typecheck + Vitest', 12],
  ])('judges EVERY stale base: "%s" tested an older main whose compare is not scripted → refused', async (_name, jobId) => {
    const w = behindWorld([file('app/foo/page.tsx')])
    const M0 = '0'.repeat(40)
    w.jobs.set(jobId, { head: H1, log: checkoutLog(H1, M0) })
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(0)
    expect(text).not.toContain('BEHIND, ACCEPTED')
  })

  it.each([
    ['Static guards', 11],
    ['Typecheck + Vitest', 12],
  ])('accepts two stale bases when main is disjoint since both ("%s" tested the older one)', async (_name, jobId) => {
    const w = behindWorld([file('app/foo/page.tsx')])
    const M0 = '0'.repeat(40)
    w.jobs.set(jobId, { head: H1, log: checkoutLog(H1, M0) })
    w.mainCompare[M0] = { status: 'ahead', files: [file('app/foo/page.tsx'), file('lib/other.ts')] }
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(text).toContain('00000000')
    expect(matchedHead(w)).toBe(H1)
  })

  it('only older-main staleness is forgiven: a check that tested another HEAD is still refused', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    w.jobs.set(12, { head: H1, log: checkoutLog(H2, M1) }) // the job's own head is H1, but its log says it merged H2
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(0)
    expect(text).not.toContain('BEHIND, ACCEPTED')
  })

  it('refuses when main renamed a file away from a directory the PR changes (the old name is a removal)', async () => {
    const w = behindWorld([file('lib/moved.ts', 'renamed', 'components/old.tsx')])
    w.prFiles = ['components/new.tsx']
    w.prFileStatus = { 'components/new.tsx': { status: 'added' } }
    w.tipFiles = ['lib/moved.ts'] // components/ no longer exists at the tip
    const { code, text } = await w.run(...PINNED)

    refused(w, code, text)
    expect(text).toContain('BEHIND, NOT ACCEPTED')
    expect(text).toContain('components/old.tsx')
  })

  it('a run that MAY update the branch still takes the update path: the disjoint rule is not used', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    const { code, text } = await w.run()

    expect(code).toBe(0)
    expect(text).not.toContain('BEHIND, ACCEPTED')
    expect(text).not.toContain('BEHIND, NOT ACCEPTED')
    expect(w.called('update-branch')).toHaveLength(1)
    expect(matchedHead(w)).toBe(H2)
  })

  it('--strict-fresh turns the rule off as it does the other skips', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    const { code, text } = await w.run(...PINNED, '--strict-fresh')

    expect(code).toBe(1)
    expect(text).not.toContain('BEHIND, ACCEPTED')
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a pinned run whose checks are red is still refused', async () => {
    const w = behindWorld([file('app/foo/page.tsx')])
    w.setBucket('fail')
    const { code } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(0)
  })
})

// ── merge queue mode (Task 11): enqueue the judged head instead of merging it ─────────────────────────
describe('merge gate — merge queue mode (GitHub requires a queue on the base)', () => {
  const PINNED = ['--no-update', '--expect-head', H1] // the form the pipeline's merge command uses
  const enqueued = (w: FakeGitHub) => w.enqueues
  const holdReads = (w: FakeGitHub) => w.calls.filter((a) => a[0] === 'pr' && a[1] === 'list')
  const queueWorld = () => {
    const w = new FakeGitHub()
    w.queueEnabled = true
    return w
  }

  it('stale-but-green ⇒ the pinned head is enqueued; no merge, no update-branch, no hold read or take', async () => {
    const w = queueWorld()
    w.runs(H1, M1, 11) // tested an older main; main is at M2
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(text).toContain(`QUEUED #${PR} head ${H1} position 1`)
    expect(enqueued(w)).toHaveLength(1)
    expect(enqueued(w)[0]).toMatchObject({ headOid: H1, pullRequestId: 'PR_kwDOtest' })
    expect(mergeCalls(w)).toHaveLength(0)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(holdReads(w)).toHaveLength(0)
    expect(w.mutations()).toHaveLength(0)
    expect(text).not.toContain('STALE')
    expect(text).not.toContain('hold:queued-behind')
    // main's tip is not compared with the checks': no base...tip compare and no job logs
    expect(w.calls.filter((a) => a.some((x) => /compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}$|actions\/jobs\/\d+\/logs$/.test(x)))).toHaveLength(0)
  })

  it('a behind-main run without --no-update still never updates the branch', async () => {
    const w = queueWorld()
    w.runs(H1, M1, 11)
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(enqueued(w)).toHaveLength(1)
    expect(w.called('update-branch')).toHaveLength(0)
  })

  it('reads the queue state once to pick the mode, before the checks are read', async () => {
    const w = queueWorld()
    w.runs(H1, M2, 11)
    await w.run(...PINNED)

    const firstQueueRead = w.calls.findIndex((a) => a[1] === 'graphql')
    const firstChecksRead = w.calls.findIndex((a) => a.some((x) => /check-runs\?/.test(x)))
    expect(firstQueueRead).toBeGreaterThan(-1)
    expect(firstQueueRead).toBeLessThan(firstChecksRead)
    // one read for the mode; the confirm after the enqueue is the only other one
    expect(w.queueReads).toBe(2)
  })

  it('a red check still blocks: nothing is enqueued', async () => {
    const w = queueWorld()
    w.runs(H1, M1, 11, 'fail')
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(text).toContain('MERGE BLOCKED')
    expect(enqueued(w)).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('a missing obligation still blocks (a guard that owed a verdict never reported)', async () => {
    const w = queueWorld()
    w.runs(H1, M1, 11)
    w.rollup = w.rollup.slice(1) // Static guards never ran
    const { code } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(enqueued(w)).toHaveLength(0)
  })

  it('a red pipeline status still blocks', async () => {
    const w = queueWorld()
    w.runs(H1, M1, 11)
    w.pipeline = 'failure'
    const { code } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(enqueued(w)).toHaveLength(0)
  })

  it('the wait for pending checks still runs BEFORE the enqueue', async () => {
    const w = queueWorld()
    w.runs(H1, M1, 11, 'pending')
    w.at(5 * 60_000, () => w.setBucket('pass'))
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(text).toContain('Waiting for 2 check(s) to finish')
    expect(enqueued(w)).toHaveLength(1)
    // at the moment of the enqueue every check had already finished green
    expect(enqueued(w)[0].rollup.every((c) => c.bucket === 'pass')).toBe(true)
    expect(w.t).toBeGreaterThanOrEqual(5 * 60_000)
  })

  it('checks that belong to another head still block (unbound is not a staleness)', async () => {
    const w = queueWorld()
    w.runs(H1, M2, 11)
    // the check-run record says it ran on H2 although it is listed under H1
    w.jobs.set(11, { head: H2, log: null })
    const { code } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(enqueued(w)).toHaveLength(0)
  })

  it('unreadable queue state ⇒ blocked (exit 1), never a direct merge, never an enqueue', async () => {
    for (const mode of ['unreadable', 'malformed'] as const) {
      const w = queueWorld()
      w.runs(H1, M2, 11)
      w.queueRead = mode
      const { code, text } = await w.run(...PINNED)

      expect(code, mode).toBe(1)
      expect(text, mode).toContain('could not read whether PR #1300')
      expect(mergeCalls(w), mode).toHaveLength(0)
      expect(enqueued(w), mode).toHaveLength(0)
    }
  })

  it('GitHub refusing the pin (head moved) ⇒ blocked, exit 1, nothing queued', async () => {
    const w = queueWorld()
    w.runs(H1, M1, 11)
    w.onEnqueue = () => err('GraphQL: Expected head oid does not match the current head oid. (enqueuePullRequest)')
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(text).toContain('MERGE BLOCKED')
    expect(text).toContain('no longer')
    expect(text).not.toContain('QUEUED #')
    expect(enqueued(w)).toHaveLength(1)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('already in the queue at the expected head ⇒ QUEUED (already), exit 0, no second enqueue and no checks judged', async () => {
    const w = queueWorld()
    w.runs(H1, M1, 11)
    w.queueEntry = { position: 3 }
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(text).toContain(`QUEUED (already)`)
    expect(text).toContain('position 3')
    expect(enqueued(w)).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(0)
    expect(w.calls.filter((a) => a.some((x) => /check-runs\?/.test(x)))).toHaveLength(0)
  })

  it('queued at a head other than the pinned one is not "already queued": blocked', async () => {
    const w = queueWorld()
    w.runs(H1, M1, 11)
    w.queueEntry = { position: 1 }
    w.queueEntryHead = H2
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(text).not.toContain('QUEUED (already)')
    expect(enqueued(w)).toHaveLength(0)
  })

  it('already merged ⇒ MERGED, exit 0, nothing enqueued or merged', async () => {
    const w = queueWorld()
    w.queuePrState = 'MERGED'
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(text).toContain('MERGED')
    expect(enqueued(w)).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('merged at another head than the pinned one is not reported as the approved merge', async () => {
    const w = queueWorld()
    w.queuePrState = 'MERGED'
    w.queueEntryHead = H2
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(text).not.toMatch(/^MERGED/m)
  })

  it('--dry-run prints QUEUE MODE: would enqueue <sha> and changes nothing', async () => {
    const w = queueWorld()
    w.runs(H1, M1, 11) // stale: still fine in queue mode
    const { code, text } = await w.run('--dry-run')

    expect(code).toBe(0)
    expect(text).toContain(`QUEUE MODE: would enqueue ${H1}`)
    expect(text).not.toContain('--dry-run: not merging.')
    expect(enqueued(w)).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(0)
    expect(w.mutations()).toHaveLength(0)
  })

  it('a head pushed after the verdict (--expect-head) is refused before anything is enqueued', async () => {
    const w = queueWorld()
    w.runs(H1, M2, 11)
    const { code } = await w.run('--no-update', '--expect-head', H2)

    expect(code).toBe(1)
    expect(enqueued(w)).toHaveLength(0)
  })

  it('an accepted enqueue the queue never shows ⇒ blocked (exit 1), not reported as queued', async () => {
    const w = queueWorld()
    w.runs(H1, M2, 11)
    w.onEnqueue = () => ok(JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQE_1', state: 'QUEUED', position: 1 } } } })) // but queueEntry stays null
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(text).toContain('does not show it')
    expect(text).not.toContain('QUEUED #')
  })

  it('the queue holding another commit than the judged head is not confirmed', async () => {
    const w = queueWorld()
    w.runs(H1, M2, 11)
    w.onEnqueue = (world) => {
      world.queueEntry = { position: 1 }
      world.queueEntryHead = H2
      return ok(JSON.stringify({ data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQE_1', state: 'QUEUED', position: 1 } } } }))
    }
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(text).not.toContain('QUEUED #')
  })

  it('a lost reply after GitHub accepted the enqueue: the queue is read back, the entry is found, no second enqueue', async () => {
    const w = queueWorld()
    w.runs(H1, M2, 11)
    w.onEnqueue = (world) => {
      world.queueEntry = { position: 2 }
      return err('Post "https://api.github.com/graphql": unexpected EOF')
    }
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(text).toContain(`QUEUED #${PR} head ${H1} position 2`)
    expect(enqueued(w)).toHaveLength(1)
  })

  it('a transient failure with the PR not queued is re-judged and retried once the backoff passes', async () => {
    const w = queueWorld()
    w.runs(H1, M2, 11)
    const accept = w.onEnqueue
    let calls = 0
    w.onEnqueue = (world) => (++calls === 1 ? err('HTTP 502: Bad Gateway') : accept(world))
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(enqueued(w)).toHaveLength(2)
    expect(text).toContain(`QUEUED #${PR} head ${H1}`)
  })

  it('a refusal that is not transient (e.g. required checks not met) ends exit 1 with GitHub\'s words', async () => {
    const w = queueWorld()
    w.runs(H1, M2, 11)
    w.onEnqueue = () => err('GraphQL: Pull request is not ready to be queued (enqueuePullRequest)')
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(text).toContain('not ready to be queued')
    expect(enqueued(w)).toHaveLength(1)
  })

  it('a failed enqueue whose queue read-back also fails ends exit 2 and says re-running is safe', async () => {
    const w = queueWorld()
    w.runs(H1, M2, 11)
    w.onEnqueue = (world) => {
      world.queueRead = 'unreadable'
      return err('Post "https://api.github.com/graphql": unexpected EOF')
    }
    const { code, text } = await w.run(...PINNED)

    expect(code).toBe(2)
    expect(text).toContain('never enqueued twice')
  })

  it('a draft that is behind main is readied but never updated', async () => {
    const w = queueWorld()
    w.isDraft = true
    w.mergeStateStatus = 'BEHIND'
    w.runs(H1, M1, 11, 'skipping')
    w.onReady = (world) => {
      world.at(40_000, () => world.runs(H1, M1, 21, 'pending'))
      world.at(6 * 60_000, () => world.setBucket('pass'))
    }
    const { code } = await w.run()

    expect(code).toBe(0)
    expect(w.called('ready')).toHaveLength(1)
    expect(w.called('update-branch')).toHaveLength(0)
    expect(enqueued(w)).toHaveLength(1)
  })

  it('--ignore-hold needs no hold to ignore: no comment is left, the enqueue goes ahead', async () => {
    const w = queueWorld()
    w.runs(H1, M2, 11)
    const { code } = await w.run(...PINNED, '--ignore-hold', '--reason', 'owner away')

    expect(code).toBe(0)
    expect(w.comments).toHaveLength(0)
    expect(enqueued(w)).toHaveLength(1)
  })

  it('a hold held by another PR does not stop an enqueue (holds are not read)', async () => {
    const w = queueWorld()
    w.runs(H1, M2, 11)
    w.addHold(1301, { minutesAgo: 5 })
    const { code } = await w.run(...PINNED)

    expect(code).toBe(0)
    expect(enqueued(w)).toHaveLength(1)
    expect(holdReads(w)).toHaveLength(0)
  })

  it('queue OFF: the same stale world is refused as before, with exactly one queue read and no enqueue', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M1, 11)
    const { code } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(w.queueReads).toBe(1)
    expect(enqueued(w)).toHaveLength(0)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('queue OFF and unreadable: refuses rather than merging directly', async () => {
    const w = new FakeGitHub()
    w.runs(H1, M2, 11)
    w.queueRead = 'unreadable'
    const { code } = await w.run(...PINNED)

    expect(code).toBe(1)
    expect(mergeCalls(w)).toHaveLength(0)
  })

  it('queue OFF: a merged PR is still "not OPEN", not a success', async () => {
    const w = new FakeGitHub()
    w.queuePrState = 'MERGED'
    w.runs(H1, M2, 11)
    // gh pr view reports OPEN in this fake; the queue read alone must not produce a MERGED success
    const { text } = await w.run(...PINNED)

    expect(text).not.toMatch(/^MERGED/m)
  })
})
