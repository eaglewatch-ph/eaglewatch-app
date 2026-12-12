// The cooperative merge lock's shared logic (scripts/lib/merge-hold.mjs) and its non-merging CLI,
// `npm run merge-hold`. The merge gate's use of the lock is tested in merge-gate.test.ts.
import { describe, it, expect } from 'vitest'
import {
  HOLD_TTL_MS,
  holdBlockers,
  runMergeHold,
  type Hold,
} from '../lib/merge-hold.mjs'

const NOW = Date.parse('2026-11-04T06:00:00Z') // 14:00 PHT
const min = (m: number) => m * 60_000
const hold = (number: number, minutesAgo: number | null, extra: Partial<Hold> = {}): Hold => ({
  number,
  title: `PR ${number}`,
  isDraft: false,
  labels: ['merge-hold'],
  since: minutesAgo === null ? null : NOW - min(minutesAgo),
  ...extra,
})
const blockers = (prNumber: number, holds: Hold[], now = NOW) => holdBlockers({ prNumber, holds, now }).map((h) => h.number)

describe('holdBlockers (pure)', () => {
  it('has a 90-minute TTL', () => {
    expect(HOLD_TTL_MS).toBe(min(90))
  })

  it('no holds, or only this PR\'s own, block nothing', () => {
    expect(blockers(10, [])).toEqual([])
    expect(blockers(10, [hold(10, 5)])).toEqual([])
  })

  it('every active hold on another PR blocks a PR that holds nothing, oldest first', () => {
    expect(blockers(10, [hold(30, 5), hold(20, 40), hold(25, 20)])).toEqual([20, 25, 30])
  })

  it('expires exactly at the TTL', () => {
    expect(blockers(10, [hold(20, 89.9)])).toEqual([20])
    expect(blockers(10, [hold(20, 90)])).toEqual([])
    expect(blockers(10, [hold(20, 500)])).toEqual([])
  })

  it('a PR holding its own active hold is blocked only by OLDER holds (no deadlock)', () => {
    expect(blockers(10, [hold(10, 20), hold(20, 30)])).toEqual([20]) // 20 is older
    expect(blockers(20, [hold(10, 20), hold(20, 30)])).toEqual([]) // so 20 goes first
    expect(blockers(10, [hold(10, 20), hold(20, 5)])).toEqual([])
  })

  it('ties go to the lower PR number', () => {
    expect(blockers(20, [hold(10, 20), hold(20, 20)])).toEqual([10])
    expect(blockers(10, [hold(10, 20), hold(20, 20)])).toEqual([])
  })

  it('an EXPIRED own hold does not protect: every active hold blocks', () => {
    expect(blockers(10, [hold(10, 100), hold(20, 5)])).toEqual([20])
  })

  it('an unknown timestamp is active and the OLDEST; two unknowns tie by lower number', () => {
    expect(blockers(10, [hold(20, null)])).toEqual([20])
    expect(blockers(10, [hold(10, 80), hold(20, null)])).toEqual([20]) // blocks the oldest known
    expect(blockers(10, [hold(10, null), hold(20, 85)])).toEqual([]) // is never blocked by a known one
    expect(blockers(20, [hold(10, null), hold(20, null)])).toEqual([10])
    expect(blockers(10, [hold(10, null), hold(20, null)])).toEqual([])
  })

  it('a future timestamp is age 0: active, and as young as it gets', () => {
    const future: Hold = { ...hold(20, 0), since: NOW + min(120) }
    expect(blockers(10, [future])).toEqual([20])
    expect(blockers(10, [hold(10, 1), future])).toEqual([]) // our hold is older than "now"
  })

  it('ignores drafts and pipeline-blocked holders (case-insensitively)', () => {
    expect(blockers(10, [hold(20, 5, { isDraft: true })])).toEqual([])
    expect(blockers(10, [hold(20, 5, { labels: ['merge-hold', 'Pipeline-Blocked'] })])).toEqual([])
    expect(blockers(10, [hold(20, 5, { labels: ['merge-hold', 'needs-human'] })])).toEqual([20])
  })

  it('accepts the PR number as a string', () => {
    expect(holdBlockers({ prNumber: '10', holds: [hold(10, 5), hold(20, 30)], now: NOW }).map((h) => h.number)).toEqual([20])
  })
})

// ── the CLI ──────────────────────────────────────────────────────────────────────────────────────────
type Res = { ok: boolean; code: number; out: string; err?: string }
const ok = (out = ''): Res => ({ ok: true, code: 0, out })
const bad = (err: string): Res => ({ ok: false, code: 1, out: '', err })
const isoAt = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z')

/** A tiny GitHub for one PR (#77, branch `feat/x`) plus other holders; asserts every argv it serves. */
const PR_HEAD = '6f2f77bfc0123456789abcdef0123456789abcde'
const OTHER_HEAD = '0123456789abcdef0123456789abcdef01234567'

class World {
  t = NOW
  state = 'OPEN'
  isDraft = false
  labels: string[] = []
  headRefName = 'feat/x'
  headRefOid: string | undefined = PR_HEAD
  head: string | null = PR_HEAD // sha of this checkout's HEAD (what currentHead() reads)
  events: { id: number; created_at: string }[] = []
  others: Record<number, { title: string; isDraft: boolean; minutesAgo: number | null }> = {} // null = no merge-hold event on record
  nextId = 1
  addWritesNoEvent = false
  addFails = false
  listFails = false
  calls: string[][] = []
  sleeps: number[] = []
  branch: string | null = 'feat/x'
  // What GitHub says about the PR's base (`isMergeQueueEnabled`); off = the cooperative lock works as it always did.
  queueEnabled = false
  queueRead: 'ok' | 'unreadable' = 'ok'

  clock = { now: () => this.t, sleepSync: (ms: number) => { this.sleeps.push(ms); this.t += ms } }

  gh = (args: string[]): Res => {
    this.calls.push(args)
    const [a, b] = args
    if (a === 'pr' && b === 'view') {
      expect(args.slice(0, 2)).toEqual(['pr', 'view'])
      expect(['77', '--json']).toContain(args[2]) // no number = the current branch's PR (#77 here)
      const fields = args[args.indexOf('--json') + 1]
      if (fields === 'state,isDraft,labels') {
        return ok(JSON.stringify({ state: this.state, isDraft: this.isDraft, labels: this.labels.map((name) => ({ name })) }))
      }
      expect(fields).toBe('number,title,state,isDraft,headRefName,headRefOid')
      return ok(JSON.stringify({ number: 77, title: 'Seventy-seven', state: this.state, isDraft: this.isDraft, headRefName: this.headRefName, headRefOid: this.headRefOid }))
    }
    if (a === 'pr' && b === 'list') {
      expect(args).toEqual(['pr', 'list', '--state', 'open', '--label', 'merge-hold', '--json', 'number,title,isDraft,labels', '--limit', '100'])
      if (this.listFails) return bad('HTTP 502')
      const own = this.labels.includes('merge-hold') && this.state === 'OPEN' ? [{ number: 77, title: 'Seventy-seven', isDraft: this.isDraft, labels: [{ name: 'merge-hold' }] }] : []
      const others = Object.entries(this.others).map(([n, o]) => ({ number: Number(n), title: o.title, isDraft: o.isDraft, labels: [{ name: 'merge-hold' }] }))
      return ok(JSON.stringify([...own, ...others]))
    }
    if (a === 'api' && b === 'graphql') {
      expect(args.find((x) => x.startsWith('query='))).toContain('isMergeQueueEnabled')
      expect(args).toContain('number=77')
      if (this.queueRead === 'unreadable') return bad('HTTP 502: Bad Gateway')
      return ok(
        JSON.stringify({
          data: { repository: { pullRequest: { id: 'PR_1', state: this.state, headRefOid: 'a'.repeat(40), isMergeQueueEnabled: this.queueEnabled, isInMergeQueue: false, mergeQueueEntry: null } } },
        }),
      )
    }
    if (a === 'api') {
      const m = /issues\/(\d+)\/events\?per_page=100$/.exec(args[2])
      expect(args.slice(0, 2)).toEqual(['api', '--paginate'])
      expect(m).not.toBeNull()
      const n = Number(m![1])
      const other = this.others[n]
      const evs = n === 77 ? this.events : other && other.minutesAgo !== null ? [{ id: 900 + n, created_at: isoAt(this.t - other.minutesAgo * 60_000) }] : []
      return ok(evs.map((e) => JSON.stringify({ ...e, label: 'merge-hold', actor: 'ianjamila' })).join('\n'))
    }
    if (a === 'label' && b === 'create') return ok()
    if (a === 'pr' && b === 'edit') {
      expect(args.slice(0, 3)).toEqual(['pr', 'edit', '77'])
      expect(args[4]).toBe('merge-hold')
      if (args[3] === '--add-label') {
        if (this.addFails) return bad('HTTP 403')
        if (!this.labels.includes('merge-hold')) this.labels.push('merge-hold')
        if (!this.addWritesNoEvent) this.events.push({ id: 100 + this.nextId++, created_at: isoAt(this.t) })
        return ok()
      }
      expect(args[3]).toBe('--remove-label')
      this.labels = this.labels.filter((l) => l !== 'merge-hold')
      return ok()
    }
    if (a === 'pr' && b === 'comment') {
      expect(args.slice(0, 3)).toEqual(['pr', 'comment', '77'])
      expect(args[3]).toBe('--body')
      return ok()
    }
    throw new Error(`fake gh: unscripted call: gh ${args.join(' ')}`)
  }

  run(...argv: string[]) {
    const out = { log: [] as string[], warn: [] as string[], error: [] as string[] }
    const sink = (k: keyof typeof out) => (...a: unknown[]) => void out[k].push(a.join(' '))
    const { code } = runMergeHold({ argv, gh: this.gh, clock: this.clock, io: { log: sink('log'), warn: sink('warn'), error: sink('error') }, currentBranch: () => this.branch, currentHead: () => this.head })
    return { code, stdout: out.log.join('\n'), warned: out.warn.join('\n'), stderr: out.error.join('\n') }
  }

  mutations() {
    return this.calls.filter((a) => (a[0] === 'pr' && (a[1] === 'edit' || a[1] === 'comment')) || a[0] === 'label')
  }
}

describe('npm run merge-hold (non-merging CLI)', () => {
  it('absent -> acquired and confirmed (label created, added, a fresh event seen)', () => {
    const w = new World()
    const r = w.run('77')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('merge-hold acquired on PR #77 — confirmed. Other sessions\' merges pause until 15:30 PHT (90 min), or until this PR merges.')
    expect(w.labels).toEqual(['merge-hold'])
    expect(w.calls.filter((a) => a[0] === 'label')).toHaveLength(1)
  })

  it('active -> a no-op that keeps its priority (nothing extended)', () => {
    const w = new World()
    w.labels = ['merge-hold']
    w.events = [{ id: 1, created_at: isoAt(NOW - min(20)) }]
    const r = w.run('77')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('already held on PR #77 since 13:40 PHT (expires 15:10 PHT) — kept, not extended.')
    expect(w.mutations()).toHaveLength(0)
  })

  it('expired -> renewed (remove, add) and confirmed', () => {
    const w = new World()
    w.labels = ['merge-hold']
    w.events = [{ id: 1, created_at: isoAt(NOW - min(120)) }]
    const r = w.run('77')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('merge-hold renewed on PR #77 — confirmed')
    expect(w.mutations().map((a) => a[3])).toEqual(['--remove-label', '--add-label'])
  })

  it('the label is added but no fresh event shows -> "NOT confirmed", exit 1 (after one ~3 s re-read)', () => {
    const w = new World()
    w.addWritesNoEvent = true
    const r = w.run('77')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('merge-hold NOT confirmed on PR #77')
    expect(w.sleeps).toEqual([3_000])
  })

  it('a failing add is not held either: exit 1', () => {
    const w = new World()
    w.addFails = true
    const r = w.run('77')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('merge-hold NOT taken on PR #77')
  })

  it('refuses a closed, merged or draft PR without touching anything', () => {
    for (const state of ['CLOSED', 'MERGED']) {
      const w = new World()
      w.state = state
      const r = w.run('77')
      expect(r.code).toBe(1)
      expect(r.stderr).toContain(`PR #77 is ${state}, not OPEN`)
      expect(w.mutations()).toHaveLength(0)
    }
    const draft = new World()
    draft.isDraft = true
    const r = draft.run('77')
    expect(r.code).toBe(1)
    expect(r.stderr).toContain('is a draft')
    expect(draft.mutations()).toHaveLength(0)
  })

  it('tells you who is ahead in the queue', () => {
    const w = new World()
    w.others[50] = { title: 'Older holder', isDraft: false, minutesAgo: 30 }
    const r = w.run('77')
    expect(r.code).toBe(0)
    expect(r.stdout).toContain('NOTE  PR #50 "Older holder" holds the merge queue')
    expect(r.stdout).toContain('it is ahead of this PR in the queue')
  })

  describe('--release', () => {
    it('needs --reason', () => {
      const w = new World()
      w.labels = ['merge-hold']
      const r = w.run('77', '--release')
      expect(r.code).toBe(2)
      expect(r.stderr).toContain('--release needs --reason')
      expect(w.calls).toHaveLength(0)
    })

    it('from the PR\'s own branch removes the label, leaves no comment, and prints the reason', () => {
      const w = new World()
      w.labels = ['merge-hold']
      const r = w.run('77', '--release', '--reason', 'done')
      expect(r.code).toBe(0)
      expect(w.labels).toEqual([])
      expect(r.stdout).toContain('Released merge-hold on PR #77. Reason: done')
      expect(w.calls.filter((a) => a[1] === 'comment')).toHaveLength(0)
    })

    it('with no PR number, from the current branch\'s own PR, releases', () => {
      const w = new World()
      w.labels = ['merge-hold']
      const r = w.run('--release', '--reason', 'done')
      expect(r.code).toBe(0)
      expect(w.labels).toEqual([])
      expect(r.stdout).toContain('Released merge-hold on PR #77')
    })

    it('from another branch is REFUSED: label kept, no edit and no comment', () => {
      const w = new World()
      w.labels = ['merge-hold']
      w.branch = 'agent/other-session'
      const r = w.run('77', '--release', '--reason=owner away, hold abandoned')
      expect(r.code).toBe(1)
      expect(w.labels).toEqual(['merge-hold'])
      expect(w.mutations()).toHaveLength(0)
      expect(r.stderr).toContain('REFUSED')
      expect(r.stderr).toContain('feat/x')
      expect(r.stderr).toContain('agent/other-session')
      expect(r.stderr).toContain('--status')
      expect(r.stderr).toContain('--ignore-hold')
      expect(r.stdout).toBe('')
    })

    it('branch names are compared exactly (a prefix or case variant is another branch)', () => {
      for (const branch of ['feat/x-2', 'feat', 'Feat/X']) {
        const w = new World()
        w.labels = ['merge-hold']
        w.branch = branch
        const r = w.run('77', '--release', '--reason', 'x')
        expect(r.code, branch).toBe(1)
        expect(w.labels, branch).toEqual(['merge-hold'])
        expect(w.mutations(), branch).toHaveLength(0)
      }
    })

    it('an unreadable branch and unreadable sha is REFUSED: label kept, no edit', () => {
      const w = new World()
      w.labels = ['merge-hold']
      w.branch = null
      w.head = null
      const r = w.run('77', '--release', '--reason', 'x')
      expect(r.code).toBe(1)
      expect(w.labels).toEqual(['merge-hold'])
      expect(w.mutations()).toHaveLength(0)
      expect(r.stderr).toContain('REFUSED')
      expect(r.stderr).toContain('cannot be read')
      expect(r.stderr).toContain('PR #77\'s own worktree')
    })

    describe('a detached checkout', () => {
      const detached = (head: string | null, ...oid: [string | undefined] | []) => {
        const w = new World()
        w.labels = ['merge-hold']
        w.branch = null
        w.head = head
        if (oid.length) w.headRefOid = oid[0] // an explicit undefined means the PR view carries no headRefOid
        return w
      }

      it('at exactly the PR\'s head sha releases', () => {
        const w = detached(PR_HEAD)
        const r = w.run('77', '--release', '--reason', 'done')
        expect(r.code).toBe(0)
        expect(w.labels).toEqual([])
        expect(w.calls.filter((a) => a[1] === 'edit' && a[3] === '--remove-label')).toHaveLength(1)
        expect(r.stdout).toContain('Released merge-hold on PR #77. Reason: done')
      })

      it('at another sha is REFUSED, naming both shas and the alternatives', () => {
        const w = detached(OTHER_HEAD)
        const r = w.run('77', '--release', '--reason', 'x')
        expect(r.code).toBe(1)
        expect(w.labels).toEqual(['merge-hold'])
        expect(w.mutations()).toHaveLength(0)
        expect(r.stderr).toContain('REFUSED')
        expect(r.stderr).toContain(OTHER_HEAD)
        expect(r.stderr).toContain(PR_HEAD)
        expect(r.stderr).toContain('--status')
        expect(r.stderr).toContain('--ignore-hold')
        expect(r.stdout).toBe('')
      })

      it('sha comparison is exact: an uppercase or abbreviated sha is another sha', () => {
        for (const head of [PR_HEAD.toUpperCase(), PR_HEAD.slice(0, 12), PR_HEAD + '0']) {
          const w = detached(head)
          const r = w.run('77', '--release', '--reason', 'x')
          expect(r.code, head).toBe(1)
          expect(w.mutations(), head).toHaveLength(0)
        }
      })

      it('is REFUSED when the PR head sha is missing or not a 40-hex sha (fail closed)', () => {
        for (const oid of [undefined, '', 'nonsense', PR_HEAD.slice(0, 12), PR_HEAD.toUpperCase()]) {
          const w = detached(PR_HEAD, oid)
          const r = w.run('77', '--release', '--reason', 'x')
          expect(r.code, String(oid)).toBe(1)
          expect(w.labels, String(oid)).toEqual(['merge-hold'])
          expect(w.mutations(), String(oid)).toHaveLength(0)
          expect(r.stderr, String(oid)).toContain('REFUSED')
        }
      })

      it('is REFUSED when this checkout\'s sha cannot be read', () => {
        const w = detached(null)
        const r = w.run('77', '--release', '--reason', 'x')
        expect(r.code).toBe(1)
        expect(w.mutations()).toHaveLength(0)
        expect(r.stderr).toContain('cannot be read')
        expect(r.stderr).toContain('PR #77\'s own worktree')
      })
    })

    it('a different named branch is REFUSED even when its sha equals the PR head', () => {
      const w = new World()
      w.labels = ['merge-hold']
      w.branch = 'agent/other-session'
      w.head = PR_HEAD
      const r = w.run('77', '--release', '--reason', 'x')
      expect(r.code).toBe(1)
      expect(w.labels).toEqual(['merge-hold'])
      expect(w.mutations()).toHaveLength(0)
      expect(r.stderr).toContain('agent/other-session')
    })

    it('the PR\'s own named branch still releases whatever sha it is at', () => {
      const w = new World()
      w.labels = ['merge-hold']
      w.head = OTHER_HEAD
      w.headRefOid = undefined
      const r = w.run('77', '--release', '--reason', 'done')
      expect(r.code).toBe(0)
      expect(w.labels).toEqual([])
    })
  })

  describe('--status', () => {
    it('lists every hold read-only: active, expired, ignored', () => {
      const w = new World()
      w.others[10] = { title: 'Fresh', isDraft: false, minutesAgo: 10 }
      w.others[11] = { title: 'Stale', isDraft: false, minutesAgo: 200 }
      w.others[12] = { title: 'Draft', isDraft: true, minutesAgo: 5 }
      const r = w.run('--status')
      expect(r.code).toBe(0)
      expect(r.stdout).toContain('PR #10 "Fresh" — merge-hold since 13:50 PHT, expires 15:20 PHT [ACTIVE]')
      expect(r.stdout).toContain('PR #11 "Stale"')
      expect(r.stdout).toContain('[expired]')
      expect(r.stdout).toContain('[ignored (draft)]')
      expect(w.mutations()).toHaveLength(0)
    })

    it('with a PR number says whether the holds block it', () => {
      const w = new World()
      w.others[10] = { title: 'Fresh', isDraft: false, minutesAgo: 10 }
      expect(w.run('77', '--status').stdout).toContain('PR #77 would be blocked by: #10')
      const clear = new World()
      expect(clear.run('77', '--status').stdout).toContain('No PR carries merge-hold.')
    })

    it('an unreadable list is an environment error (2), still read-only', () => {
      const w = new World()
      w.listFails = true
      const r = w.run('--status')
      expect(r.code).toBe(2)
      expect(w.mutations()).toHaveLength(0)
    })
  })

  describe('--status <pr> --json (machine-readable)', () => {
    it('prints exactly one compact JSON line: the holds that block the PR, oldest first', () => {
      const w = new World()
      w.others[10] = { title: 'Older "quoted" hold', isDraft: false, minutesAgo: 30 }
      w.others[11] = { title: 'Newer', isDraft: false, minutesAgo: 10 }
      w.others[12] = { title: 'Expired', isDraft: false, minutesAgo: 200 }
      w.others[13] = { title: 'Draft', isDraft: true, minutesAgo: 5 }
      const r = w.run('--status', '77', '--json')
      expect(r.code).toBe(0)
      expect(r.stderr).toBe('')
      expect(r.stdout.includes('\n')).toBe(false)
      expect(r.stdout).toBe(JSON.stringify({
        pr: 77,
        blockedBy: [
          { number: 10, title: 'Older "quoted" hold', since: new Date(NOW - min(30)).toISOString(), expires: new Date(NOW - min(30) + min(90)).toISOString() },
          { number: 11, title: 'Newer', since: new Date(NOW - min(10)).toISOString(), expires: new Date(NOW - min(10) + min(90)).toISOString() },
        ],
      }))
      expect(w.mutations()).toHaveLength(0)
    })

    it('accepts the flags in either order, and the PR before --status', () => {
      const w = new World()
      w.others[10] = { title: 'Older', isDraft: false, minutesAgo: 30 }
      const a = w.run('--json', '--status', '77').stdout
      expect(JSON.parse(a).blockedBy.map((h: { number: number }) => h.number)).toEqual([10])
      expect(new World().run('77', '--status', '--json').stdout).toBe('{"pr":77,"blockedBy":[]}')
    })

    it('no blockers -> an empty list', () => {
      const r = new World().run('--status', '77', '--json')
      expect(r.code).toBe(0)
      expect(r.stdout).toBe('{"pr":77,"blockedBy":[]}')
    })

    it('the PR\'s own hold is never listed, and only older holds block a PR that holds its own', () => {
      const w = new World()
      w.labels = ['merge-hold']
      w.events = [{ id: 1, created_at: isoAt(NOW - min(20)) }]
      w.others[10] = { title: 'Older', isDraft: false, minutesAgo: 40 }
      w.others[11] = { title: 'Younger', isDraft: false, minutesAgo: 5 }
      const r = w.run('--status', '77', '--json')
      expect(r.code).toBe(0)
      expect(JSON.parse(r.stdout).blockedBy.map((h: { number: number }) => h.number)).toEqual([10])
      const alone = new World()
      alone.labels = ['merge-hold']
      alone.events = [{ id: 1, created_at: isoAt(NOW - min(20)) }]
      expect(alone.run('--status', '77', '--json').stdout).toBe('{"pr":77,"blockedBy":[]}')
    })

    it('a hold with no readable time gives null since/expires', () => {
      const w = new World()
      w.others[10] = { title: 'No time', isDraft: false, minutesAgo: null }
      const r = w.run('--status', '77', '--json')
      expect(r.code).toBe(0)
      expect(JSON.parse(r.stdout).blockedBy).toEqual([{ number: 10, title: 'No time', since: null, expires: null }])
    })

    it('--json without --status, or without a PR number, is a usage error (2) with nothing on stdout', () => {
      for (const argv of [['77', '--json'], ['--json'], ['--status', '--json'], ['77', '--release', '--reason', 'x', '--json']]) {
        const w = new World()
        const r = w.run(...argv)
        expect(r.code, argv.join(' ')).toBe(2)
        expect(r.stdout, argv.join(' ')).toBe('')
        expect(r.stderr, argv.join(' ')).toContain('usage: npm run merge-hold')
        expect(w.calls, argv.join(' ')).toHaveLength(0)
      }
    })

    it('an unreadable list is exit 2, message on stderr, nothing on stdout', () => {
      const w = new World()
      w.listFails = true
      const r = w.run('--status', '77', '--json')
      expect(r.code).toBe(2)
      expect(r.stdout).toBe('')
      expect(r.stderr).toContain('could not read the merge-hold list')
      expect(w.mutations()).toHaveLength(0)
    })

    it('a list that may be cut off (100 holds) is exit 2 with nothing on stdout', () => {
      const w = new World()
      for (let n = 1; n <= 100; n++) w.others[n] = { title: `H${n}`, isDraft: false, minutesAgo: 5 }
      const r = w.run('--status', '77', '--json')
      expect(r.code).toBe(2)
      expect(r.stdout).toBe('')
      expect(r.stderr).toContain('may be cut off')
    })

    it('plain --status <pr> output is unchanged by the new mode', () => {
      const w = new World()
      w.others[10] = { title: 'Fresh', isDraft: false, minutesAgo: 10 }
      const r = w.run('--status', '77')
      expect(r.stdout).toContain('PR #77 would be blocked by: #10')
      expect(r.stdout).not.toContain('"blockedBy"')
    })
  })

  describe('merge queue on (holds are not used)', () => {
    const queueWorld = () => {
      const w = new World()
      w.queueEnabled = true
      return w
    }

    it('take prints "merge queue on: holds are not used", exits 0 and changes nothing', () => {
      const w = queueWorld()
      const r = w.run('77')
      expect(r.code).toBe(0)
      expect(r.stdout).toBe('merge queue on: holds are not used')
      expect(w.mutations()).toHaveLength(0)
      expect(w.calls.filter((a) => a[1] === 'list')).toHaveLength(0)
    })

    it('take with another PR holding the lock is the same: no hold taken, no "ahead of this PR" note', () => {
      const w = queueWorld()
      w.others[50] = { title: 'Older holder', isDraft: false, minutesAgo: 30 }
      const r = w.run('77')
      expect(r.code).toBe(0)
      expect(r.stdout).not.toContain('ahead of this PR')
      expect(w.mutations()).toHaveLength(0)
    })

    it('--status <pr> reports no blockers even with active holds on other PRs, and reads no hold list', () => {
      const w = queueWorld()
      w.others[10] = { title: 'Fresh', isDraft: false, minutesAgo: 10 }
      const r = w.run('77', '--status')
      expect(r.code).toBe(0)
      expect(r.stdout).toContain('merge queue on: holds are not used')
      expect(r.stdout).toContain('PR #77 is not blocked by any hold.')
      expect(w.calls.filter((a) => a[1] === 'list')).toHaveLength(0)
    })

    it('--status <pr> --json is exactly {"pr":77,"blockedBy":[]} on one line', () => {
      const w = queueWorld()
      w.others[10] = { title: 'Fresh', isDraft: false, minutesAgo: 10 }
      const r = w.run('--status', '77', '--json')
      expect(r.code).toBe(0)
      expect(r.stdout).toBe('{"pr":77,"blockedBy":[]}')
      expect(r.stderr).toBe('')
    })

    it('--status with no PR lists the labels as before (it names no PR, so no queue question)', () => {
      const w = queueWorld()
      w.others[10] = { title: 'Fresh', isDraft: false, minutesAgo: 10 }
      const r = w.run('--status')
      expect(r.code).toBe(0)
      expect(r.stdout).toContain('PR #10 "Fresh"')
      expect(w.calls.filter((a) => a[1] === 'graphql')).toHaveLength(0)
    })

    it('--release still removes a stale label', () => {
      const w = queueWorld()
      w.labels = ['merge-hold']
      const r = w.run('77', '--release', '--reason', 'done')
      expect(r.code).toBe(0)
      expect(w.labels).toEqual([])
    })

    it('queue off: take and --status behave as before (one queue read, then the lock)', () => {
      const w = new World()
      expect(w.run('77').stdout).toContain('merge-hold acquired on PR #77')
      expect(w.calls.filter((a) => a[1] === 'graphql')).toHaveLength(1)
    })

    it('an unreadable queue answer keeps the lock working and says so (never silently "queue on")', () => {
      const w = queueWorld()
      w.queueRead = 'unreadable'
      w.others[10] = { title: 'Fresh', isDraft: false, minutesAgo: 10 }
      const status = w.run('--status', '77', '--json')
      expect(JSON.parse(status.stdout).blockedBy.map((h: { number: number }) => h.number)).toEqual([10])
      expect(status.warned).toContain("could not read whether PR #77's base requires a merge queue")
      const take = queueWorld()
      take.queueRead = 'unreadable'
      const r = take.run('77')
      expect(r.stdout).toContain('merge-hold acquired on PR #77')
      expect(take.labels).toEqual(['merge-hold'])
    })
  })

  it('usage errors exit 2 and call nothing', () => {
    for (const argv of [['77', '--nope'], ['77', '88'], ['abc'], ['77', '--reason', 'x'], ['77', '--release', '--status']]) {
      const w = new World()
      const r = w.run(...argv)
      expect(r.code, argv.join(' ')).toBe(2)
      expect(w.calls, argv.join(' ')).toHaveLength(0)
    }
  })
})
