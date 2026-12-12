// The cooperative `merge-hold` label lock, shared by the merge gate (scripts/lib/merge-gate.mjs,
// `npm run merge`) and the non-merging CLI `npm run merge-hold` (scripts/merge-hold.mjs).
//
// WHY
//
// While a hard-stop PR waits for the owner's own `npm run merge`, other sessions merge into main;
// the gate then refuses the waiting PR as stale (correctly) and every update costs a ~25-min CI round.
// GitHub has no merge queue here (private repo, personal account), so a label is the only shared
// state both sides can see. The freshness rules are untouched; this only lets a PR that is about to
// be merged ask the others to pause.
//
// STRENGTH — COOPERATIVE, BEST EFFORT, NOT EXCLUSION
//
// It removes the common case (a session merging minutes or hours after a hold was placed). It cannot
// close the seconds between a merge's final hold read and its `gh pr merge`: GitHub offers no
// compare-and-swap on repo state. A hold placed after that last read does not stop that merge
// (pinned by a test). A worktree whose checkout predates this gate runs the old gate (no hold check)
// until it pulls main, and a merge process already running keeps the gate it imported.
//
// MODEL
//
//   label    `merge-hold`. Age = time of the PR's LATEST `labeled` merge-hold event (its OWN events, so
//            competition between PRs and per-PR renewal are separate questions).
//   active   PR open, label present, age < HOLD_TTL_MS. An unreadable / missing timestamp is ACTIVE with
//            an unknown age (fail safe) and sorts as the OLDEST hold; a future timestamp is age 0.
//   order    the oldest active hold wins; ties go to the lower PR number. A PR that itself holds an
//            active hold is blocked only by OLDER holds, so two holders never deadlock.
//   ignored  drafts and `pipeline-blocked` PRs never block (nobody is about to merge them).
//
// holdBlockers() is pure and kept apart from labelBlockers(): merge-audit replays only the safety verdict,
// and an `--ignore-hold` merge is not a bypass of it.
//
// MERGE QUEUE ON (GitHub's `isMergeQueueEnabled` for the PR's base): the queue serialises merges and tests each on
// its own commit, so this lock has nothing left to protect. The merge gate then reads no holds, and the
// `npm run merge-hold` CLI below says so (take: "merge queue on: holds are not used", status: no blockers) instead of
// labelling PRs. Releasing a stale label still works. Queue off = everything above, unchanged.

import { parseQueueState, queueStateArgs } from './merge-outcome.mjs'

export const HOLD_LABEL = 'merge-hold'
/** One CI round (~25 min) plus margin for the owner to act; renewal needs the old hold to have expired. */
export const HOLD_TTL_MS = 90 * 60_000
/** `gh pr list --limit`: a result of exactly this many may have been cut off, so it is refused. */
export const HOLD_LIST_LIMIT = 100
/** A label add shows up as an event moments later; one re-read after this wait before "NOT confirmed". */
export const HOLD_CONFIRM_WAIT_MS = 3_000
export const HOLD_LABEL_COLOR = 'fbca04'
export const HOLD_LABEL_DESCRIPTION = 'Cooperative merge lock: other sessions pause merging into main (expires after 90 min)'
/** Stable verdict string in a stale refusal that is queued behind an older hold (for `P merge` to honour). */
export const HOLD_QUEUED_BEHIND = 'hold:queued-behind'

const PIPELINE_BLOCKED = 'pipeline-blocked'

/** The jq filter of every `issues/N/events` read: the `labeled` events, one JSON object per line. */
export const LABEL_EVENTS_JQ =
  '.[] | select(.event == "labeled") | {id, created_at, label: .label.name, actor: .actor.login} | tojson'

/** HH:MM in Manila (the team's clock), from epoch ms. Time only — no date+time join. */
export function phtClockTime(ms) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Manila',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms))
}

/**
 * @typedef {object} Hold
 * @property {number} number
 * @property {string} title
 * @property {boolean} [isDraft]
 * @property {string[]} [labels]   label names, for the `pipeline-blocked` exemption
 * @property {number|null} since   epoch ms of the latest merge-hold `labeled` event; null = unknown
 */

/** `since`, never later than `now` (a future timestamp is age 0). null stays null. */
function effectiveSince(hold, now) {
  return typeof hold.since === 'number' && Number.isFinite(hold.since) ? Math.min(hold.since, now) : null
}

/** Active = unknown age, or younger than HOLD_TTL_MS. Expiry is exactly at the TTL. */
export function isHoldActive(hold, now) {
  const since = effectiveSince(hold, now)
  return since === null || now - since < HOLD_TTL_MS
}

/** Draft and `pipeline-blocked` holders are ignored: nobody is about to merge them. */
export function isHoldIgnored(hold) {
  return hold.isDraft === true || (hold.labels ?? []).some((l) => String(l).toLowerCase() === PIPELINE_BLOCKED)
}

/** Does hold `a` come before hold `b` in the queue? Unknown age = oldest; ties by lower PR number. */
function holdPrecedes(a, b, now) {
  const ka = effectiveSince(a, now) ?? -Infinity
  const kb = effectiveSince(b, now) ?? -Infinity
  return ka !== kb ? ka < kb : a.number < b.number
}

/**
 * The holds that stop `prNumber` from merging now, oldest first. Pure.
 * Every active hold on ANOTHER PR blocks, except that a PR which itself holds an active hold is blocked only
 * by OLDER active holds (ties: lower PR number) — so two holders cannot deadlock. Draft and
 * `pipeline-blocked` holders are ignored.
 * @param {{ prNumber: number|string, holds: Hold[], now: number }} p
 * @returns {Hold[]}
 */
export function holdBlockers({ prNumber, holds, now }) {
  const number = Number(prNumber)
  const others = holds.filter((h) => h.number !== number && !isHoldIgnored(h) && isHoldActive(h, now))
  const own = holds.find((h) => h.number === number)
  const ahead = own && isHoldActive(own, now) ? others.filter((h) => holdPrecedes(h, own, now)) : others
  return ahead.sort((a, b) => (holdPrecedes(a, b, now) ? -1 : 1))
}

/** A blocking hold as the machine-readable status lists it: held-since and expiry as ISO times, null when unreadable. */
export function holdJson(hold, now) {
  const since = effectiveSince(hold, now)
  return {
    number: hold.number,
    title: hold.title,
    since: since === null ? null : new Date(since).toISOString(),
    expires: since === null ? null : new Date(since + HOLD_TTL_MS).toISOString(),
  }
}

/** One line naming a hold: PR, title, held since and expiry (PHT). */
export function describeHold(hold, now) {
  const since = effectiveSince(hold, now)
  const head = `PR #${hold.number} "${hold.title}"`
  return since === null
    ? `${head} holds the merge queue — merge-hold with an unreadable held-since time (treated as active; it never expires on its own)`
    : `${head} holds the merge queue — merge-hold since ${phtClockTime(since)} PHT, expires ${phtClockTime(since + HOLD_TTL_MS)} PHT`
}

const OVERRIDE = '`--ignore-hold --reason "<why>"` (a deliberate override; the reason is posted on the PR)'

/** The refusal reasons for a non-empty `holdBlockers` result — one per holding PR. */
export function holdRefusals(blockers, now) {
  return blockers.map((h) => {
    const since = effectiveSince(h, now)
    const wait = since === null ? 'remove its label' : `wait until ${phtClockTime(since + HOLD_TTL_MS)} PHT for it to expire`
    return `${describeHold(h, now)}. Merge #${h.number} first, ${wait}, or re-run with ${OVERRIDE}.`
  })
}

/** The refusal when the hold list cannot be read: nothing merges on a guess. */
export function holdUnreadableReason(why) {
  return `could not read the merge-hold list (${why}) — nothing is merged on a guess. Retry in a minute, or re-run with ${OVERRIDE}.`
}

/** The "queued behind" lines of a stale refusal: this PR holds its own place; do NOT update the branch. */
export function queuedBehindReasons(blockers, now) {
  return blockers.map(
    (h) =>
      `${HOLD_QUEUED_BEHIND}  queued behind #${h.number} — do NOT update this branch until #${h.number} merges ` +
      `(${describeHold(h, now)}). This PR's own merge-hold keeps its place in the queue.`,
  )
}

/** Latest merge-hold `labeled` event's time from `readHoldEvents`; null when none has a usable timestamp. */
export function latestHoldSince(events) {
  let best = null
  for (const e of events) {
    if (e.ms === null) continue
    if (!best || e.ms > best.ms || (e.ms === best.ms && (e.id ?? 0) > (best.id ?? 0))) best = e
  }
  return best ? best.ms : null
}

/**
 * Everything the gate and the CLI do with holds, over an injected gh.
 *
 * @param {object} deps
 * @param {(args: string[]) => { ok: boolean, out?: string, err?: string, message?: string }} deps.gh
 *   Runs `gh <args>`; never throws, never aborts the caller.
 * @param {{ now: () => number, sleepSync: (ms: number) => void }} deps.clock
 */
export function makeHoldOps({ gh, clock }) {
  const failText = (res) => (res.err || res.message || '').trim() || 'gh failed'

  /** merge-hold `labeled` events of one PR, paginated like the approval read. */
  function readHoldEvents(prNumber) {
    const res = gh([
      'api',
      '--paginate',
      `repos/{owner}/{repo}/issues/${prNumber}/events?per_page=100`,
      '--jq',
      LABEL_EVENTS_JQ,
    ])
    if (!res.ok) return { ok: false, why: `could not read PR #${prNumber}'s label events (${failText(res)})` }
    const events = []
    for (const line of (res.out ?? '').split('\n')) {
      const text = line.trim()
      if (!text) continue
      let ev
      try {
        ev = JSON.parse(text)
      } catch {
        return { ok: false, why: `PR #${prNumber}'s label events could not be parsed` }
      }
      if (typeof ev?.label !== 'string' || ev.label.toLowerCase() !== HOLD_LABEL) continue
      const ms = typeof ev.created_at === 'string' ? Date.parse(ev.created_at) : NaN
      events.push({ id: typeof ev.id === 'number' ? ev.id : null, ms: Number.isNaN(ms) ? null : ms })
    }
    return { ok: true, events }
  }

  /**
   * Every open PR carrying the label, each with the time of its latest merge-hold event.
   * @returns {{ ok: true, holds: Hold[] } | { ok: false, why: string }}
   */
  function readHolds() {
    const res = gh([
      'pr', 'list', '--state', 'open', '--label', HOLD_LABEL,
      '--json', 'number,title,isDraft,labels', '--limit', String(HOLD_LIST_LIMIT),
    ])
    if (!res.ok) return { ok: false, why: `gh pr list failed: ${failText(res)}` }
    let list
    try {
      list = JSON.parse(res.out ?? '')
    } catch {
      return { ok: false, why: 'gh pr list returned something that is not JSON' }
    }
    if (!Array.isArray(list)) return { ok: false, why: 'gh pr list returned something that is not a list' }
    if (list.length >= HOLD_LIST_LIMIT) {
      return { ok: false, why: `GitHub listed ${list.length} merge-hold PRs, the most it returns at once, so the list may be cut off` }
    }
    const holds = []
    for (const p of list) {
      if (!Number.isInteger(p?.number)) return { ok: false, why: 'gh pr list returned an entry with no PR number' }
      const ev = readHoldEvents(p.number)
      if (!ev.ok) return { ok: false, why: ev.why }
      holds.push({
        number: p.number,
        title: typeof p.title === 'string' ? p.title : '',
        isDraft: p.isDraft === true,
        labels: Array.isArray(p.labels) ? p.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter((n) => typeof n === 'string') : [],
        since: latestHoldSince(ev.events),
      })
    }
    return { ok: true, holds }
  }

  /** Is there a merge-hold event on this PR that was not in `before`? (A new id, else a later time.) */
  function hasFreshEvent(events, before) {
    const ids = new Set(before.filter((e) => e.id !== null).map((e) => e.id))
    const maxMs = Math.max(-Infinity, ...before.filter((e) => e.ms !== null).map((e) => e.ms))
    return events.find((e) => (e.id !== null ? !ids.has(e.id) : e.ms !== null && e.ms > maxMs)) ?? null
  }

  /**
   * Take (or keep, or renew) the hold on `prNumber`. Never throws; the caller decides what a failure means.
   *
   *   absent            → label create (idempotent) → add → confirm
   *   present, ACTIVE   → nothing (keeps its priority; retries never extend a hold)
   *   present, EXPIRED  → remove, then add (renew; the gap is one API round trip) → confirm
   *
   * "Held" is reported only when a FRESH `labeled` event is seen (one re-read after HOLD_CONFIRM_WAIT_MS).
   * @returns {{ outcome: 'held'|'kept'|'unconfirmed'|'failed'|'refused', kind?: 'acquired'|'renewed', message: string }}
   */
  function acquire(prNumber) {
    const view = gh(['pr', 'view', String(prNumber), '--json', 'state,isDraft,labels'])
    let pr
    try {
      pr = view.ok ? JSON.parse(view.out ?? '') : null
    } catch {
      pr = null
    }
    if (!pr || typeof pr.state !== 'string' || !Array.isArray(pr.labels)) {
      return { outcome: 'failed', message: `merge-hold NOT taken on PR #${prNumber}: could not read the PR (${view.ok ? 'unreadable answer' : failText(view)}).` }
    }
    if (pr.state !== 'OPEN') {
      return { outcome: 'refused', message: `PR #${prNumber} is ${pr.state}, not OPEN — only open PRs hold the merge queue.` }
    }
    if (pr.isDraft === true) {
      return { outcome: 'refused', message: `PR #${prNumber} is a draft — drafts do not hold the merge queue. Mark it ready first.` }
    }
    const has = pr.labels.some((l) => String(typeof l === 'string' ? l : l?.name).toLowerCase() === HOLD_LABEL)
    const before = readHoldEvents(prNumber)
    if (!before.ok) return { outcome: 'failed', message: `merge-hold NOT taken on PR #${prNumber}: ${before.why}.` }

    let kind = 'acquired'
    if (has) {
      const since = latestHoldSince(before.events)
      if (isHoldActive({ number: prNumber, title: '', since }, clock.now())) {
        return {
          outcome: 'kept',
          message:
            since === null
              ? `merge-hold already on PR #${prNumber} (held-since time unreadable, treated as active) — kept, not extended.`
              : `merge-hold already held on PR #${prNumber} since ${phtClockTime(since)} PHT (expires ${phtClockTime(since + HOLD_TTL_MS)} PHT) — kept, not extended.`,
        }
      }
      const removed = gh(['pr', 'edit', String(prNumber), '--remove-label', HOLD_LABEL])
      if (!removed.ok) return { outcome: 'failed', message: `merge-hold NOT renewed on PR #${prNumber}: removing the expired label failed (${failText(removed)}).` }
      kind = 'renewed'
    } else {
      // Idempotent: "already exists" is success. Any other failure is left to the add below to report.
      gh(['label', 'create', HOLD_LABEL, '--color', HOLD_LABEL_COLOR, '--description', HOLD_LABEL_DESCRIPTION])
    }
    const added = gh(['pr', 'edit', String(prNumber), '--add-label', HOLD_LABEL])
    if (!added.ok) return { outcome: 'failed', message: `merge-hold NOT taken on PR #${prNumber}: adding the label failed (${failText(added)}).` }

    let fresh = null
    for (let attempt = 0; attempt < 2 && !fresh; attempt++) {
      if (attempt > 0) clock.sleepSync(HOLD_CONFIRM_WAIT_MS)
      const after = readHoldEvents(prNumber)
      if (after.ok) fresh = hasFreshEvent(after.events, before.events)
    }
    if (!fresh) {
      return {
        outcome: 'unconfirmed',
        message:
          `merge-hold NOT confirmed on PR #${prNumber}: the label was added but no fresh \`labeled\` event showed up ` +
          `after ${HOLD_CONFIRM_WAIT_MS / 1000} s. Treat this PR as NOT holding the queue; check it with ` +
          `\`npm run merge-hold -- --status\` and retry.`,
      }
    }
    const at = fresh.ms ?? clock.now()
    return {
      outcome: 'held',
      kind,
      message:
        `merge-hold ${kind} on PR #${prNumber} — confirmed. Other sessions' merges pause until ${phtClockTime(at + HOLD_TTL_MS)} PHT ` +
        `(${HOLD_TTL_MS / 60_000} min), or until this PR merges.`,
    }
  }

  /** Remove the label. @returns {{ ok: boolean, message: string }} */
  function release(prNumber) {
    const res = gh(['pr', 'edit', String(prNumber), '--remove-label', HOLD_LABEL])
    return res.ok
      ? { ok: true, message: `Released merge-hold on PR #${prNumber}.` }
      : { ok: false, message: `could not remove merge-hold from PR #${prNumber} (${failText(res)}) — remove it by hand: gh pr edit ${prNumber} --remove-label ${HOLD_LABEL}` }
  }

  /** One-line PR comment (the shared token hides who did it). @returns {{ ok: boolean, message: string }} */
  function comment(prNumber, body) {
    const res = gh(['pr', 'comment', String(prNumber), '--body', body.replace(/\s+/g, ' ').trim()])
    return res.ok ? { ok: true, message: '' } : { ok: false, message: `could not comment on PR #${prNumber} (${failText(res)})` }
  }

  return { readHolds, acquire, release, comment }
}

// ── `npm run merge-hold` — the non-merging entry point ─────────────────────────

const SHA40 = /^[0-9a-f]{40}$/

const HOLD_USAGE =
  'usage: npm run merge-hold -- [<pr>]              take (or keep) the merge-hold on a PR\n' +
  '       npm run merge-hold -- [<pr>] --release --reason "<why>"   remove it (only from the PR\'s own branch, or a detached checkout at its head)\n' +
  '       npm run merge-hold -- [<pr>] --status      list the holds (read only)\n' +
  '       npm run merge-hold -- --status <pr> --json   one JSON line {"pr":N,"blockedBy":[…]}, for tools\n' +
  '  <pr> defaults to the current branch\'s PR (not for --status).'

/**
 * `npm run merge-hold`: take / release / list the cooperative merge lock. Never merges, and is not the
 * owner-reserved merge command. Exit codes: 0 done · 1 refused (incl. a release from another branch or sha) or not confirmed · 2 usage/environment.
 *
 * @param {object} deps
 * @param {string[]} deps.argv
 * @param {(args: string[]) => { ok: boolean, out?: string, err?: string, message?: string }} deps.gh
 * @param {{ now: () => number, sleepSync: (ms: number) => void }} deps.clock
 * @param {{ log: Function, warn: Function, error: Function }} deps.io
 * @param {() => string|null} deps.currentBranch  the checked-out git branch (null when detached or unreadable)
 * @param {() => string|null} [deps.currentHead]  this checkout's HEAD commit sha (null when unreadable); only a detached checkout is judged by it
 * @returns {{ code: 0 | 1 | 2 }}
 */
export function runMergeHold({ argv, gh: rawGh, clock, io, currentBranch, currentHead = () => null }) {
  const gh = (args) => {
    const r = rawGh(args)
    return { ...r, out: r.out ?? '', err: r.err ?? '' }
  }
  const ops = makeHoldOps({ gh, clock })
  const usage = (message) => {
    io.error(`\nERROR  ${message}\n${HOLD_USAGE}\n`)
    return { code: 2 }
  }

  let release = false
  let status = false
  let json = false
  let reason = null
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--release') release = true
    else if (a === '--status') status = true
    else if (a === '--json') json = true
    else if (a === '--reason' || a.startsWith('--reason=')) {
      if (reason !== null) return usage('--reason given twice')
      reason = a === '--reason' ? argv[++i] : a.slice('--reason='.length)
      if (typeof reason !== 'string' || !reason.trim()) return usage('--reason needs the text to leave on the PR')
      reason = reason.trim()
    } else if (a.startsWith('--')) {
      return usage(`unknown option ${a}. Known: --release, --status, --json, --reason <text>.`)
    } else positional.push(a)
  }
  if (positional.length > 1) return usage('expected at most one PR number')
  if (json && (!status || !positional[0])) return usage('--json only goes with --status <pr> (e.g. `--status 123 --json`)')
  if (release && status) return usage('--release and --status cannot be combined')
  if (release && reason === null) return usage('--release needs --reason "<why>" (it is printed with the release: the shared token hides who released it)')
  if (reason !== null && !release) return usage('--reason only goes with --release')
  const selector = positional[0] ? [positional[0]] : []
  if (positional[0] && !/^\d+$/.test(positional[0])) return usage(`"${positional[0]}" is not a PR number`)

  /** Does GitHub require a merge queue on this PR's base? null = could not tell (then the hold keeps working as it always did). */
  const queueOn = (prNumber) => {
    const r = gh(queueStateArgs(prNumber))
    let parsed = null
    if (r.ok) {
      try {
        parsed = parseQueueState(JSON.parse(r.out))
      } catch {
        parsed = null
      }
    }
    if (parsed === null) {
      io.warn(`WARNING  could not read whether PR #${prNumber}'s base requires a merge queue — treating merge-holds as in use.`)
      return null
    }
    return parsed.enabled
  }

  if (status) {
    if (positional[0] && queueOn(positional[0]) === true) {
      // Holds are not used, so nothing can block this PR (and no hold list is read).
      if (json) io.log(JSON.stringify({ pr: Number(positional[0]), blockedBy: [] }))
      else io.log(`merge queue on: holds are not used. PR #${positional[0]} is not blocked by any hold.`)
      return { code: 0 }
    }
    const read = ops.readHolds()
    if (!read.ok) {
      io.error(`\nERROR  could not read the merge-hold list: ${read.why}\n`)
      return { code: 2 }
    }
    const now = clock.now()
    if (json) {
      const blockedBy = holdBlockers({ prNumber: Number(positional[0]), holds: read.holds, now }).map((h) => holdJson(h, now))
      io.log(JSON.stringify({ pr: Number(positional[0]), blockedBy }))
      return { code: 0 }
    }
    if (read.holds.length === 0) io.log('No PR carries merge-hold.')
    for (const h of read.holds) {
      const state = isHoldIgnored(h)
        ? `ignored (${h.isDraft ? 'draft' : PIPELINE_BLOCKED})`
        : isHoldActive(h, now)
          ? 'ACTIVE'
          : 'expired'
      io.log(`  ${describeHold(h, now).replace(' holds the merge queue — ', ' — ')} [${state}]`)
    }
    if (positional[0]) {
      const blockers = holdBlockers({ prNumber: Number(positional[0]), holds: read.holds, now })
      io.log(blockers.length ? `PR #${positional[0]} would be blocked by: ${blockers.map((h) => `#${h.number}`).join(', ')}` : `PR #${positional[0]} is not blocked by any hold.`)
    }
    return { code: 0 }
  }

  const view = gh(['pr', 'view', ...selector, '--json', 'number,title,state,isDraft,headRefName,headRefOid'])
  let pr = null
  try {
    pr = view.ok ? JSON.parse(view.out) : null
  } catch {
    pr = null
  }
  if (!pr || !Number.isInteger(pr.number)) {
    io.error(`\nERROR  ${positional[0] ? `no PR #${positional[0]} in this repo` : 'no PR found for the current branch — pass a PR number'}${view.ok ? '' : ` (${(view.err || view.message || '').trim()})`}.\n`)
    return { code: 2 }
  }

  if (release) {
    // Owner ruling: a session must not drop another session's place in the merge queue.
    const alternatives =
      `Let it expire (90 min after it was taken; \`npm run merge-hold -- --status\` shows the expiry), or the owner removes the label on GitHub ` +
      `or uses \`npm run merge -- ${pr.number} --ignore-hold --reason "<why>"\` (the owner's call).\n`
    const branch = currentBranch()
    if (branch === null) {
      // Detached (or unreadable): own only when HEAD is exactly the PR's current head commit. Fail closed on anything else.
      const head = currentHead()
      if (typeof head !== 'string' || !SHA40.test(head)) {
        io.error(
          `\nREFUSED  this checkout's branch and commit cannot be read, so it cannot be shown that PR #${pr.number} is this session's own. ` +
            `Run it from PR #${pr.number}'s own worktree.\n`,
        )
        return { code: 1 }
      }
      if (typeof pr.headRefOid !== 'string' || !SHA40.test(pr.headRefOid) || head !== pr.headRefOid) {
        io.error(
          `\nREFUSED  this checkout is detached at \`${head}\`, PR #${pr.number}'s head is \`${pr.headRefOid ?? 'unknown'}\`. A session releases only its own PR's hold. ` +
            alternatives,
        )
        return { code: 1 }
      }
    } else if (branch !== pr.headRefName) {
      io.error(
        `\nREFUSED  PR #${pr.number} is on branch \`${pr.headRefName}\`, this checkout is on \`${branch}\`. A session releases only its own PR's hold. ` + alternatives,
      )
      return { code: 1 }
    }
    const done = ops.release(pr.number)
    if (!done.ok) {
      io.error(`\nERROR  ${done.message}\n`)
      return { code: 2 }
    }
    io.log(`${done.message} Reason: ${reason}`)
    return { code: 0 }
  }

  if (queueOn(pr.number) === true) {
    io.log('merge queue on: holds are not used')
    return { code: 0 }
  }
  if (pr.state !== 'OPEN') {
    io.error(`\nREFUSED  PR #${pr.number} is ${pr.state}, not OPEN — only open PRs hold the merge queue.\n`)
    return { code: 1 }
  }
  if (pr.isDraft === true) {
    io.error(`\nREFUSED  PR #${pr.number} is a draft — drafts do not hold the merge queue. Mark it ready first.\n`)
    return { code: 1 }
  }
  const got = ops.acquire(pr.number)
  if (got.outcome === 'held' || got.outcome === 'kept') {
    io.log(got.message)
    const read = ops.readHolds()
    if (read.ok) {
      const ahead = holdBlockers({ prNumber: pr.number, holds: read.holds, now: clock.now() })
      for (const h of ahead) io.log(`NOTE  ${describeHold(h, clock.now())} — it is ahead of this PR in the queue.`)
    }
    return { code: 0 }
  }
  io.error(`\n${got.outcome === 'refused' ? 'REFUSED' : 'WARNING'}  ${got.message}\n`)
  return { code: 1 }
}
