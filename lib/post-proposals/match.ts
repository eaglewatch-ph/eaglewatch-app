// lib/post-proposals/match.ts — client-safe. draftToMatchIdof (spec §5.3):
// a deterministic, locally economical proposal that makes every permanent
// shift×weekday cell equal the IDOF. Three phases:
//   1. whole-post operations chosen globally (move, extend BOTH, shrink BOTH,
//      extend single-shift) — each strictly reduces Σ|delta|, so it terminates;
//   2. exact residual fill per weekday (always solvable integer arithmetic);
//   3. serialise each post's final weekday mask into ≤1 update + fragment creates.
// Candidate order everywhere: display_order DESC, then id ASC.
import type { IdofEntry } from '@/types/master-lists'
import { permanentAuthorisation, type ByShiftDow, type Shift } from './compare'
import { liveFieldSnapshot } from './fields'
import { WEEKDAYS, type LivePost, type ProposalItem, type ShiftFilter, type Weekday } from './types'

export type MatchDraft = { items: ProposalItem[]; summary: string[] }

type Cell = ShiftFilter | null
type Mask = Record<Weekday, Cell>
type Work = { post: LivePost; mask: Mask; original: Mask; command: boolean; paused: boolean; touched: boolean }

const NOTE = 'Auto-drafted to match the IDOF'
const other = (s: Shift): Shift => (s === 'DS' ? 'NS' : 'DS')
const covers = (c: Cell, s: Shift) => c === 'BOTH' || c === s

function maskOf(p: LivePost): Mask {
  const m = Object.fromEntries(WEEKDAYS.map(w => [w, null])) as Mask
  for (const w of p.days_active ?? []) m[w] = p.shift_filter
  return m
}
const daysOf = (m: Mask, v?: Cell) => WEEKDAYS.filter(w => (v === undefined ? m[w] !== null : m[w] === v))
const sameMask = (a: Mask, b: Mask) => WEEKDAYS.every(w => a[w] === b[w])
function byOrder(a: Work, b: Work): number {
  return b.post.display_order - a.post.display_order || (a.post.id < b.post.id ? -1 : a.post.id > b.post.id ? 1 : 0)
}
/** The single shift a post's current mask uses, or null if empty/mixed/BOTH. */
function singleShift(m: Mask): Shift | null {
  const vals = new Set(WEEKDAYS.map(w => m[w]).filter(Boolean))
  if (vals.size !== 1) return null
  const v = [...vals][0]
  return v === 'DS' || v === 'NS' ? v : null
}

function deltas(work: Work[], auth: ByShiftDow): ByShiftDow {
  const d = { DS: {}, NS: {} } as ByShiftDow
  for (const s of ['DS', 'NS'] as const) for (const w of WEEKDAYS) {
    let n = 0
    for (const x of work) if (covers(x.mask[w], s)) n++
    d[s][w] = auth[s][w] - n     // > 0 deficit, < 0 surplus
  }
  return d
}

// ── Phase 1 ─────────────────────────────────────────────────────────────
function phase1(work: Work[], auth: ByShiftDow): string[] {
  const log: string[] = []
  const eligible = work.filter(x => !x.paused)
  for (;;) {
    const d = deltas(work, auth)
    // 1. Move: whole single-shift post, every day surplus on its shift and deficit on the other.
    const moves = eligible
      .filter(x => !x.command)
      .map(x => ({ x, s: singleShift(x.mask) }))
      .filter((c): c is { x: Work; s: Shift } => c.s !== null)
      .filter(({ x, s }) => daysOf(x.mask).every(w => d[s][w] < 0 && d[other(s)][w] > 0))
      .sort((a, b) => daysOf(b.x.mask).length - daysOf(a.x.mask).length || byOrder(a.x, b.x))
    if (moves.length) {
      const { x, s } = moves[0]
      for (const w of daysOf(x.mask)) x.mask[w] = other(s)
      x.touched = true; log.push(`move:${x.post.id}`); continue
    }
    // 2. Extend BOTH: non-command BOTH-shaped post gains every day where both shifts are short.
    const extB = eligible.filter(x => !x.command && x.post.shift_filter === 'BOTH').sort(byOrder)
      .map(x => ({ x, days: WEEKDAYS.filter(w => x.mask[w] === null && d.DS[w] > 0 && d.NS[w] > 0) }))
      .find(c => c.days.length)
    if (extB) { for (const w of extB.days) extB.x.mask[w] = 'BOTH'; extB.x.touched = true; continue }
    // 3. Shrink BOTH: a BOTH day where both shifts are over → drop it.
    const shrink = eligible.slice().sort(byOrder)
      .map(x => ({ x, days: WEEKDAYS.filter(w => x.mask[w] === 'BOTH' && d.DS[w] < 0 && d.NS[w] < 0) }))
      .find(c => c.days.length)
    if (shrink) { for (const w of shrink.days) shrink.x.mask[w] = null; shrink.x.touched = true; continue }
    // 4. Extend single-shift: a non-command single-shift post gains every day its shift is short.
    // Outcome-redundant: phase 2's fill prefers the same post for the same days, so removing
    // this rule leaves every draft unchanged. Kept so phase 1 mirrors spec §5.3's named rules.
    const extS = eligible.filter(x => !x.command)
      .map(x => ({ x, s: singleShift(x.mask) }))
      .filter((c): c is { x: Work; s: Shift } => c.s !== null)
      .sort((a, b) => Number(b.x.touched) - Number(a.x.touched) || byOrder(a.x, b.x))
      .map(c => ({ ...c, days: WEEKDAYS.filter(w => c.x.mask[w] === null && d[c.s][w] > 0) }))
      .find(c => c.days.length)
    if (extS) { for (const w of extS.days) extS.x.mask[w] = extS.s; extS.x.touched = true; continue }
    return log
  }
}

// ── Phase 2 ─────────────────────────────────────────────────────────────
/** Returns new-capacity needs per shift per weekday. */
function phase2(work: Work[], auth: ByShiftDow): ByShiftDow {
  const need = { DS: {}, NS: {} } as ByShiftDow
  const active = work.filter(x => !x.paused)
  for (const w of WEEKDAYS) {
    const A = auth.DS[w], N = auth.NS[w]
    const kDS = active.filter(x => x.command && x.mask[w] === 'DS').length
    const kNS = active.filter(x => x.command && x.mask[w] === 'NS').length
    const both = active.filter(x => x.mask[w] === 'BOTH').sort(byOrder)
    const cT = Math.max(0, Math.min(both.length, A - kDS, N - kNS))
    // Surplus BOTH posts on w leave BOTH: become the shift that still needs coverage, else ∅.
    for (const x of both.slice(0, both.length - cT)) {
      const dsNeed = A - cT - active.filter(y => y.mask[w] === 'DS').length
      const nsNeed = N - cT - active.filter(y => y.mask[w] === 'NS').length
      x.mask[w] = dsNeed > 0 && dsNeed >= nsNeed ? 'DS' : nsNeed > 0 ? 'NS' : null
      x.touched = true
    }
    for (const s of ['DS', 'NS'] as const) {
      const target = (s === 'DS' ? A : N) - cT
      const on = active.filter(x => x.mask[w] === s)
      if (on.length > target) {
        // Remove: non-command first, command last; highest display_order first within a tier.
        const order = on.slice().sort((a, b) => Number(a.command) - Number(b.command) || byOrder(a, b))
        for (const x of order.slice(0, on.length - target)) { x.mask[w] = null; x.touched = true }
      } else if (on.length < target) {
        let short = target - on.length
        // Donors: posts of this shift not on w — non-command first (touched first), command posts
        // only as a last resort. A post emptied earlier in this pass keeps its original shift.
        const shiftOf = (x: Work): Shift | null =>
          singleShift(x.mask) ?? (daysOf(x.mask).length === 0 && x.post.shift_filter !== 'BOTH' ? x.post.shift_filter : null)
        const donors = active
          .filter(x => x.mask[w] === null && shiftOf(x) === s)
          .sort((a, b) => Number(a.command) - Number(b.command) || Number(b.touched) - Number(a.touched) || byOrder(a, b))
        for (const x of donors) { if (!short) break; x.mask[w] = s; x.touched = true; short-- }
        need[s][w] = short
      }
      need[s][w] ??= 0
    }
  }
  return need
}

// ── Phase 3 ─────────────────────────────────────────────────────────────
// Reservation + collision checks are case-insensitive (validate.ts's
// duplicate check normalises to `trim().toLowerCase()` — a live "ds-01" and a
// generated "DS-01" are the SAME code to it, so codeFactory must never hand
// one back). The emitted code itself always uses the canonical UPPERCASE
// prefix, regardless of the case of the existing codes it matched against.
function codeFactory(allPosts: LivePost[]) {
  const reserved = new Set(allPosts.map(p => p.post_code.trim().toLowerCase()))
  return (prefix: string): string => {
    const P = prefix.toUpperCase()
    const re = new RegExp(`^${P}-(\\d+)$`, 'i')
    let max = 0, width = 2
    for (const c of reserved) {
      const m = c.match(re)
      if (m) { max = Math.max(max, Number(m[1])); width = Math.max(width, m[1].length) }
    }
    let n = max + 1, code = `${P}-${String(n).padStart(width, '0')}`
    while (reserved.has(code.toLowerCase())) { n++; code = `${P}-${String(n).padStart(width, '0')}` }
    reserved.add(code.toLowerCase())
    return code
  }
}
/** "<old code> - rest" → "<new code> - rest"; any other name is kept. */
function recodeName(name: string, oldCode: string, newCode: string): string {
  return name.startsWith(`${oldCode} - `) ? `${newCode}${name.slice(oldCode.length)}` : name
}
const CODE_SHIFT = /^(DS|NS)-\d+$/

function phase3(work: Work[], need: ByShiftDow, allPosts: LivePost[]): MatchDraft {
  const items: ProposalItem[] = []
  const summary: string[] = []
  const nextCode = codeFactory(allPosts)
  let createSeq = 0
  const createKey = () => `match:new:${++createSeq}`

  for (const x of work.slice().sort(byOrder)) {
    if (sameMask(x.mask, x.original)) continue
    const p = x.post
    const groups: [ShiftFilter, Weekday[]][] = (['BOTH', 'DS', 'NS'] as const)
      .map(v => [v, daysOf(x.mask, v)] as [ShiftFilter, Weekday[]]).filter(([, d]) => d.length)
    if (!groups.length) {
      if (daysOf(x.original).length) {
        items.push({ clientKey: p.id, op: 'deactivate', post_id: p.id, expected_updated_at: p.updated_at,
          sort_order: p.display_order, ...liveFieldSnapshot(p), note: NOTE })
        summary.push(`Deactivate ${p.post_code}`)
      }
      continue
    }
    const keep = groups.find(([v]) => v === p.shift_filter)
      ?? groups.slice().sort((a, b) => b[1].length - a[1].length || ['BOTH', 'DS', 'NS'].indexOf(a[0]) - ['BOTH', 'DS', 'NS'].indexOf(b[0]))[0]
    const [keepShift, keepDays] = keep
    let code = p.post_code, name = p.post_name
    if (keepShift !== p.shift_filter && keepShift !== 'BOTH' && CODE_SHIFT.test(p.post_code)) {
      code = nextCode(keepShift); name = recodeName(p.post_name, p.post_code, code)
    }
    items.push({ clientKey: p.id, op: 'update', post_id: p.id, expected_updated_at: p.updated_at,
      sort_order: p.display_order, ...liveFieldSnapshot(p), post_code: code, post_name: name,
      shift_filter: keepShift, days_active: keepDays, note: NOTE })
    summary.push(keepShift !== p.shift_filter ? `Move ${p.post_code} → ${code}` : `Change days of ${p.post_code}`)
    for (const [v, days] of groups) {
      if (v === keepShift) continue
      const fCode = nextCode(v === 'BOTH' ? (CODE_SHIFT.test(p.post_code) ? p.post_code.slice(0, 2) : 'P') : v)
      items.push({ clientKey: createKey(), op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
        post_code: fCode, post_name: recodeName(p.post_name, p.post_code, fCode), shift_filter: v,
        command_role: null, days_active: days, post_type: 'permanent', area_id: p.area_id, area_name: p.area_name ?? null,
        ds_start: v !== 'NS' ? p.ds_start : null, ds_end: v !== 'NS' ? p.ds_end : null,
        ns_start: v !== 'DS' ? p.ns_start : null, ns_end: v !== 'DS' ? p.ns_end : null, note: NOTE })
      summary.push(`Split ${p.post_code}: new ${fCode} (${v})`)
    }
  }
  // New capacity: one post per stacked slot, days = every weekday still short.
  for (const s of ['DS', 'NS'] as const) {
    for (;;) {
      const days = WEEKDAYS.filter(w => need[s][w] > 0)
      if (!days.length) break
      for (const w of days) need[s][w]--
      const code = nextCode(s)
      items.push({ clientKey: createKey(), op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
        post_code: code, post_name: code, shift_filter: s, command_role: null, days_active: days,
        post_type: 'permanent', area_id: null, area_name: null,
        ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: NOTE })
      summary.push(`New ${code} (${s})`)
    }
  }
  return { items, summary }
}

export function draftToMatchIdof(allPosts: LivePost[], idofs: IdofEntry[], anchor: string): MatchDraft {
  const auth = permanentAuthorisation(idofs, anchor)
  const work: Work[] = allPosts
    .filter(p => p.is_active && p.post_type === 'permanent')
    .map(p => ({ post: p, mask: maskOf(p), original: maskOf(p), command: p.command_role !== null,
      paused: (p.days_active ?? []).length === 0, touched: false }))
  phase1(work, auth)
  const need = phase2(work, auth)
  return phase3(work, need, allPosts)
}
