// lib/post-proposals/seed.ts — client-safe: seed a fresh proposal from an
// IDOF ledger, parse a pasted post table, and clone posts from one
// detachment's proposal/live table onto another.
import { authorizedGdsForDate } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { IdofEntry } from '@/types/master-lists'
import { sampleDateForDow } from './gate'
import { deactivatedCodeMessage } from './validate'
import { WEEKDAYS, type CommandRole, type LivePost, type PostType, type ProposalItem, type ShiftFilter, type Weekday } from './types'

// ---------------------------------------------------------------------
// seedFromIdof
// ---------------------------------------------------------------------

/**
 * Generate `create` items straight from the IDOF ledger, one item per
 * authorized permanent slot on each shift. For each shift we take the MAX
 * authorized permanent count across the 7 sample dates (the same
 * next-occurrence anchoring `evaluateGate` uses via `sampleDateForDow`), so
 * the generated table can cover every day the IDOF ever requires — a post
 * whose 1-based index exceeds a given weekday's authorized count simply
 * isn't marked active that day, rather than being omitted from the table.
 */
export function seedFromIdof(
  idofs: IdofEntry[],
  todayStr: string,
  opts: { codePrefix?: { DS: string; NS: string }; takenCodes?: string[] } = {},
): ProposalItem[] {
  const prefix = opts.codePrefix ?? { DS: 'DS', NS: 'NS' }
  const taken = new Set((opts.takenCodes ?? []).map(c => c.trim().toLowerCase()))
  const shifts: Array<{ code: ShiftFilter & ('DS' | 'NS'); key: 'day' | 'night'; prefix: string }> = [
    { code: 'DS', key: 'day', prefix: prefix.DS },
    { code: 'NS', key: 'night', prefix: prefix.NS },
  ]

  const items: ProposalItem[] = []
  let sortOrder = 0
  for (const s of shifts) {
    const perDow = new Map<Weekday, number>(
      WEEKDAYS.map(dow => [dow, authorizedGdsForDate(idofs, sampleDateForDow(todayStr, dow), s.key, 'permanent')]),
    )
    const max = Math.max(0, ...perDow.values())
    if (max === 0) continue
    const width = String(max).length
    let num = 0
    for (let n = 1; n <= max; n++) {
      // `n` is the slot (it decides the days); the code number also steps over codes already taken.
      let code: string
      do { code = `${s.prefix}-${String(++num).padStart(width, '0')}` } while (taken.has(code.toLowerCase()))
      const days_active = WEEKDAYS.filter(dow => (perDow.get(dow) ?? 0) >= n)
      items.push({
        clientKey: `seed:${code}`, op: 'create', post_id: null, expected_updated_at: null,
        sort_order: sortOrder++, post_code: code, post_name: code, shift_filter: s.code,
        command_role: null, days_active, post_type: 'permanent', area_id: null, area_name: null,
        ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null,
      })
    }
  }
  return items
}

// ---------------------------------------------------------------------
// parsePaste
// ---------------------------------------------------------------------

export type PasteRow = { line: number; item: ProposalItem | null; errors: string[] }

const DAY_ABBR: Record<string, Weekday> = {
  mon: 'monday', tue: 'tuesday', wed: 'wednesday', thu: 'thursday', fri: 'friday', sat: 'saturday', sun: 'sunday',
}

function parseDayToken(tok: string): Weekday | null {
  const t = tok.trim().toLowerCase()
  if ((WEEKDAYS as string[]).includes(t)) return t as Weekday
  return DAY_ABBR[t.slice(0, 3)] ?? null
}

/**
 * `Daily` / `Mon-Fri` (range, wraps — `Sat-Mon` is sat,sun,mon) /
 * `Mon,Wed,Fri` (explicit list). A field with BOTH a hyphen and a comma is
 * unsupported (ambiguous) and reported as an error rather than guessed at.
 */
function parseDaysField(raw: string): Weekday[] | { error: string } {
  const s = raw.trim()
  if (!s) return { error: 'Days is required.' }
  if (s.toLowerCase() === 'daily') return [...WEEKDAYS]
  const hasRange = s.includes('-')
  const hasList = s.includes(',')
  if (hasRange && hasList) return { error: `Unrecognized days "${s}" (mixing a range and a list is not supported).` }
  if (hasRange) {
    const [fromTok, toTok] = s.split('-').map(x => x.trim())
    const from = fromTok ? parseDayToken(fromTok) : null
    const to = toTok ? parseDayToken(toTok) : null
    if (!from || !to) return { error: `Unrecognized day range "${s}".` }
    const fromIdx = WEEKDAYS.indexOf(from)
    const toIdx = WEEKDAYS.indexOf(to)
    const days: Weekday[] = []
    let i = fromIdx
    for (let guard = 0; guard < 7; guard++) {
      days.push(WEEKDAYS[i])
      if (i === toIdx) break
      i = (i + 1) % 7
    }
    return days
  }
  const toks = s.split(',').map(x => x.trim()).filter(Boolean)
  const days: Weekday[] = []
  for (const tok of toks) {
    const d = parseDayToken(tok)
    if (!d) return { error: `Unrecognized day "${tok}".` }
    if (!days.includes(d)) days.push(d)
  }
  return days.length ? days : { error: `Unrecognized days "${s}".` }
}

function parseShift(raw: string): ShiftFilter | null {
  const s = raw.trim().toLowerCase()
  if (s === 'ds' || s === 'day') return 'DS'
  if (s === 'ns' || s === 'night') return 'NS'
  if (s === 'both') return 'BOTH'
  return null
}

/** "HH:MM" (24h) or "7:00 AM" / "7AM" (12h). Blank ⇒ null (no window). */
function parseTimeToken(raw: string): { value: string | null } | { error: string } {
  const s = raw.trim()
  if (!s) return { value: null }
  let m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(s)
  if (m) return { value: `${m[1].padStart(2, '0')}:${m[2]}:00` }
  m = /^(\d{1,2})(?::([0-5]\d))?\s*(AM|PM)$/i.exec(s)
  if (m) {
    let h = parseInt(m[1], 10)
    if (h < 1 || h > 12) return { error: `Unrecognized time "${raw}".` }
    const min = m[2] ?? '00'
    h = m[3].toUpperCase() === 'AM' ? (h === 12 ? 0 : h) : (h === 12 ? 12 : h + 12)
    return { value: `${String(h).padStart(2, '0')}:${min}:00` }
  }
  return { error: `Unrecognized time "${raw}".` }
}

/**
 * Split one paste line into exactly 8 fields
 * (code, name, shift, days, dsIn, dsOut, nsIn, nsOut). A pasted-from-a-sheet
 * row is tab-delimited, so a comma inside the days field ("Mon,Wed,Fri")
 * cannot collide with the column separator. A plain CSV row has no tabs, so
 * we split on commas and re-glue the middle back together: the first 3
 * fields (code/name/shift) and the last 4 (the time columns) are
 * positionally fixed, so any extra comma-split pieces in between must belong
 * to the days field. This is the one place a CSV days list ("Mon,Wed,Fri")
 * is ambiguous with the column separator, and this re-glue is how it's
 * resolved — a comma-separated days list in a comma-delimited paste is only
 * unambiguous because of this fixed-column-count assumption.
 */
function splitRow(line: string): string[] | null {
  if (line.includes('\t')) {
    const parts = line.split('\t').map(s => s.trim())
    return parts.length >= 8 ? parts.slice(0, 8) : null
  }
  const parts = line.split(',').map(s => s.trim())
  if (parts.length < 8) return null
  const head = parts.slice(0, 3)
  const tail = parts.slice(parts.length - 4)
  const days = parts.slice(3, parts.length - 4).join(',')
  return [...head, days, ...tail]
}

export function parsePaste(text: string, existingCodes: string[], deactivatedCodes: string[] = []): PasteRow[] {
  const seenCodes = new Set(existingCodes.map(c => c.trim().toLowerCase()))
  const retiredCodes = new Set(deactivatedCodes.map(c => c.trim().toLowerCase()))
  const rows: PasteRow[] = []

  text.split(/\r\n|\r|\n/).forEach((rawLine, idx) => {
    // Don't trim the whole line before splitting — trailing tabs are
    // meaningful (empty trailing NS columns), and String.trim() would eat
    // them and short the field count below 8.
    if (rawLine.trim() === '') return
    const lineNo = idx + 1

    const fields = splitRow(rawLine)
    if (!fields) {
      rows.push({ line: lineNo, item: null, errors: ['Expected 8 columns: code, name, shift, days, DS in, DS out, NS in, NS out.'] })
      return
    }
    const [codeRaw, nameRaw, shiftRaw, daysRaw, dsInRaw, dsOutRaw, nsInRaw, nsOutRaw] = fields
    if (codeRaw.toLowerCase() === 'code') return // header row — skipped, not an error

    const errors: string[] = []
    const code = codeRaw.trim()
    const name = nameRaw.trim()
    if (!code) errors.push('Code is required.')
    if (!name) errors.push('Name is required.')
    if (code && retiredCodes.has(code.toLowerCase())) errors.push(deactivatedCodeMessage(code))
    else if (code && seenCodes.has(code.toLowerCase())) errors.push(`Code "${code}" already exists.`)

    const shift = parseShift(shiftRaw)
    if (!shift) errors.push(`Unrecognized shift "${shiftRaw}" (expected DS/NS/BOTH/day/night/both).`)

    const daysResult = parseDaysField(daysRaw)
    const days: Weekday[] = Array.isArray(daysResult) ? daysResult : []
    if (!Array.isArray(daysResult)) errors.push(daysResult.error)

    const dsIn = parseTimeToken(dsInRaw), dsOut = parseTimeToken(dsOutRaw)
    const nsIn = parseTimeToken(nsInRaw), nsOut = parseTimeToken(nsOutRaw)
    for (const r of [dsIn, dsOut, nsIn, nsOut]) if ('error' in r) errors.push(r.error)
    if (!('error' in dsIn) && !('error' in dsOut) && !!dsIn.value !== !!dsOut.value) {
      errors.push('DS in/out must both be set or both left blank.')
    }
    if (!('error' in nsIn) && !('error' in nsOut) && !!nsIn.value !== !!nsOut.value) {
      errors.push('NS in/out must both be set or both left blank.')
    }

    if (errors.length) {
      rows.push({ line: lineNo, item: null, errors })
      return
    }

    if (code) seenCodes.add(code.toLowerCase()) // a later line in the same paste can't reuse this code either

    rows.push({
      line: lineNo, errors: [],
      item: {
        clientKey: `paste:${lineNo}:${code}`, op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
        post_code: code, post_name: name, shift_filter: shift as ShiftFilter, command_role: null,
        days_active: days, post_type: 'permanent', area_id: null, area_name: null,
        ds_start: 'value' in dsIn ? dsIn.value : null, ds_end: 'value' in dsOut ? dsOut.value : null,
        ns_start: 'value' in nsIn ? nsIn.value : null, ns_end: 'value' in nsOut ? nsOut.value : null,
        note: null,
      },
    })
  })

  return rows
}

// ---------------------------------------------------------------------
// cloneItems
// ---------------------------------------------------------------------

type CloneSource = {
  post_code: string; post_name: string; shift_filter: ShiftFilter; command_role: CommandRole
  days_active: Weekday[]; post_type: PostType; area_name: string | null
  ds_start: string | null; ds_end: string | null; ns_start: string | null; ns_end: string | null
}

function isProposalItem(x: ProposalItem | LivePost): x is ProposalItem {
  return 'op' in x
}

function toCloneSource(x: ProposalItem | LivePost): CloneSource {
  if (isProposalItem(x)) {
    return {
      post_code: x.post_code, post_name: x.post_name, shift_filter: x.shift_filter, command_role: x.command_role,
      days_active: x.days_active, post_type: x.post_type, area_name: x.area_name,
      ds_start: x.ds_start, ds_end: x.ds_end, ns_start: x.ns_start, ns_end: x.ns_end,
    }
  }
  return {
    post_code: x.post_code, post_name: x.post_name, shift_filter: x.shift_filter, command_role: x.command_role,
    days_active: x.days_active, post_type: x.post_type, area_name: x.area_name ?? null,
    ds_start: x.ds_start, ds_end: x.ds_end, ns_start: x.ns_start, ns_end: x.ns_end,
  }
}

/**
 * Clone posts from one detachment's proposal items or live table onto
 * another, as fresh `create` items. `source` is a union of two differently
 * shaped types (`ProposalItem[]` from an in-progress proposal, or
 * `LivePost[]` read straight off `detachment_posts`) — `toCloneSource`
 * discriminates each element on the `op` field (only `ProposalItem` has one)
 * and normalizes both shapes down to the fields a clone actually needs,
 * rather than casting through the difference.
 */
export function cloneItems(
  source: ProposalItem[] | LivePost[],
  target: { existingCodes: string[]; hasDc: boolean; hasAdc: boolean },
): ProposalItem[] {
  const usedCodes = new Set(target.existingCodes.map(c => c.trim().toLowerCase()))
  let hasDc = target.hasDc
  let hasAdc = target.hasAdc
  const out: ProposalItem[] = []
  let sortOrder = 0

  for (const raw of source) {
    const src = toCloneSource(raw)

    let code = src.post_code
    if (usedCodes.has(code.toLowerCase())) {
      let n = 2
      while (usedCodes.has(`${src.post_code}-${n}`.toLowerCase())) n++
      code = `${src.post_code}-${n}`
    }
    usedCodes.add(code.toLowerCase())

    let command_role = src.command_role
    if (command_role === 'dc') {
      if (hasDc) command_role = null
      else hasDc = true
    } else if (command_role === 'adc') {
      if (hasAdc) command_role = null
      else hasAdc = true
    }

    out.push({
      clientKey: `clone:${code}`, op: 'create', post_id: null, expected_updated_at: null,
      sort_order: sortOrder++, post_code: code, post_name: src.post_name, shift_filter: src.shift_filter,
      command_role, days_active: src.days_active, post_type: src.post_type,
      area_id: null, area_name: src.area_name,
      ds_start: src.ds_start, ds_end: src.ds_end, ns_start: src.ns_start, ns_end: src.ns_end,
      note: null,
    })
  }
  return out
}

/** The next free code after `code` for a duplicated post: "DS-6" → "DS-7", "Gate" → "Gate-2". `taken` holds every code
 *  the site's posts (deactivated ones too) and the draft use. A blank code stays blank. */
export function nextPostCode(code: string, taken: string[]): string {
  const base = code.trim()
  if (!base) return ''
  const used = new Set(taken.map(c => c.trim().toLowerCase()))
  const m = /^(.*?)(\d+)$/.exec(base)
  const stem = m ? m[1] : `${base}-`
  // BigInt: as a Number a long suffix is rounded, and from 2^53 "+ 1" stops moving, so the loop below would never end.
  let n = BigInt(m ? m[2] : 1)
  let next: string
  do { next = `${stem}${String(++n).padStart(m ? m[2].length : 0, '0')}` } while (used.has(next.toLowerCase()))
  return next
}

// ---------------------------------------------------------------------
// refreshReopenedItems
// ---------------------------------------------------------------------

/**
 * Re-aim a rejected proposal's items at the site's live posts as they are now,
 * for "start from the rejected proposal". The rejected items carry the stamps,
 * codes and command roles of the day they were filed; since then an admin edit
 * or a site merge may have changed the live posts, and copying verbatim would
 * fail at approval (EWT01 optimistic lock, or the one-DC/ADC-per-site rule).
 * Wording and rename/role rules match `cloneItems` / `prepareClone`.
 *
 * Items are walked in apply order (`apply_post_proposal` writes them by
 * sort_order) against a running state of every live post's code and command
 * role. Inactive posts keep their code in that state: the post_code unique
 * constraint covers them and a deactivate does not free it. A command role is
 * different: an inactive post holds none, and the approval frees every role the
 * request gives up before it writes any row (#635). So a create keeps its code / role only when it is free at the
 * moment it is written, however the proposal rearranged them before. A code
 * or role that a LATER kept update takes is reserved too, so the create never
 * ends up sharing it with that update.
 */
export function refreshReopenedItems(items: ProposalItem[], live: LivePost[]): { items: ProposalItem[]; changes: string[] } {
  const liveById = new Map(live.map(p => [p.id, p]))
  const changes: string[] = []

  // Running state, keyed by post id (a create gets a synthetic key).
  const givesUpRole = new Set(items.flatMap(i => (i.post_id && (i.op === 'deactivate' || (i.op === 'update' && i.command_role !== liveById.get(i.post_id)?.command_role)) ? [i.post_id] : [])))
  const state = new Map(live.map(p => [p.id, { code: p.post_code.trim().toLowerCase(), role: p.is_active && !givesUpRole.has(p.id) ? p.command_role : null }]))
  const usedCodes = () => new Set([...state.values()].map(p => p.code))
  const roleHeld = (role: 'dc' | 'adc') => [...state.values()].some(p => p.role === role)

  const out: ProposalItem[] = []
  for (const [idx, item] of items.entries()) {
    if (item.op !== 'create') {
      const post = item.post_id ? liveById.get(item.post_id) : undefined
      const back = item.op === 'reactivate'
      // An inactive post is hidden in the editor, so a change to it could be approved unseen. A reactivate is the opposite: it needs the post still inactive.
      if (!post || post.is_active === back) {
        changes.push(`${item.post_code || post?.post_code || 'A post'}: ${post && back ? 'post is already active' : 'post no longer at this site'} — change dropped`)
        continue
      }
      if (item.expected_updated_at !== post.updated_at) {
        changes.push(`${item.post_code || post.post_code}: post changed since the rejected proposal — check this change`)
      }
      if (item.op === 'update') {
        state.set(post.id, { code: (item.post_code ?? post.post_code).trim().toLowerCase(), role: item.command_role ?? null })
      }
      out.push({ ...item, expected_updated_at: post.updated_at, sort_order: out.length })
      continue
    }

    const later = items.slice(idx + 1).filter(i => {
      const p = i.op === 'update' && i.post_id ? liveById.get(i.post_id) : undefined
      return !!p && p.is_active
    })
    const used = usedCodes()
    for (const i of later) if (i.post_code) used.add(i.post_code.trim().toLowerCase())
    let code = item.post_code
    if (used.has(code.trim().toLowerCase())) {
      let n = 2
      while (used.has(`${item.post_code}-${n}`.toLowerCase())) n++
      code = `${item.post_code}-${n}`
      changes.push(`${item.post_code} → ${code} (code already in use)`)
    }

    let command_role = item.command_role
    if ((command_role === 'dc' || command_role === 'adc') && (roleHeld(command_role) || later.some(i => i.command_role === command_role))) command_role = null
    if (command_role !== item.command_role) changes.push(`${code}: duplicate command role removed`)

    state.set(`new:${item.clientKey}`, { code: code.trim().toLowerCase(), role: command_role })
    out.push({ ...item, post_code: code, command_role, sort_order: out.length })
  }
  return { items: out, changes }
}
