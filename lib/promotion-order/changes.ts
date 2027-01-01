// What differs between a saved order and today's people (server: the fingerprint uses node's hash).
import { createHash } from 'node:crypto'
import { employeeStatusText } from '@/lib/employees'
import { supervisorChangeEvents, type ExitSnapshotRow } from '@/lib/employees/supervisor-changes'
import type { PositionHistoryRow } from '@/lib/employees/supervisor-periods'
import { formatShortDatePHT, phtDateOf } from '@/lib/datetime/pht'
import { isOrderPosition } from './eligibility'
import { getPromotionOrderPosition } from './format-pure'
import type { OrderChange, OrderLine, OrderNote, OrderSite } from './types'

export { changeText } from './change-text'

export interface SiteComparison {
  detachmentId: string
  /** These change the status. */
  changes: OrderChange[]
  /** Shown only. */
  notes: OrderNote[]
}

export interface CompareOptions {
  /** A paper order: people and positions only. */
  peopleOnly?: boolean
  removalReason?: (employeeId: string, detachmentId: string) => string | null
}

const personKey = (l: OrderLine) => l.employeeId ?? `name:${l.name}`

/** Rows by site, then by person. Two saved sites that are one detachment now (a merge) count as one set. */
function byDetachment(sites: readonly OrderSite[]): Map<string, Map<string, OrderLine[]>> {
  const out = new Map<string, Map<string, OrderLine[]>>()
  for (const site of sites) {
    if (!site.detachmentId) continue
    let people = out.get(site.detachmentId)
    if (!people) out.set(site.detachmentId, (people = new Map()))
    for (const line of site.lines) {
      const rows = people.get(personKey(line))
      if (rows) rows.push(line)
      else people.set(personKey(line), [line])
    }
  }
  return out
}

const samePosition = (saved: OrderLine, now: OrderLine) => saved.position === null || saved.position === now.position

function counted(saved: OrderLine, now: OrderLine, peopleOnly: boolean): boolean {
  if (!samePosition(saved, now)) return false
  return peopleOnly || (saved.shift === now.shift && saved.label === now.label && saved.amount === now.amount)
}

function personChanges(saved: OrderLine, now: OrderLine, peopleOnly: boolean): OrderChange[] {
  const who = { employeeId: now.employeeId, name: now.name }
  const changes: OrderChange[] = []
  const moved = !samePosition(saved, now)
  if (moved) changes.push({ kind: 'position', ...who, from: saved.position, to: now.position, since: now.positionSince })
  if (peopleOnly) return changes
  if (saved.shift !== now.shift) changes.push({ kind: 'shift', ...who, from: saved.shift, to: now.shift, since: now.positionSince })
  // A wording that only follows the position is said by the position change.
  const follows = moved && saved.label === getPromotionOrderPosition(saved.position) && now.label === getPromotionOrderPosition(now.position)
  if (saved.label !== now.label && !follows) changes.push({ kind: 'label', ...who, from: saved.label, to: now.label, since: now.positionSince })
  if (saved.amount !== now.amount) changes.push({ kind: 'amount', ...who, from: saved.amount, to: now.amount })
  return changes
}

function personNotes(saved: OrderLine, now: OrderLine): OrderNote[] {
  const who = { employeeId: now.employeeId, name: now.name }
  const notes: OrderNote[] = []
  if (saved.name !== now.name) notes.push({ kind: 'name', ...who, from: saved.name, to: now.name })
  if (saved.supervisorSince !== now.supervisorSince) {
    notes.push({ kind: 'supervisorSince', ...who, from: saved.supervisorSince, to: now.supervisorSince })
  }
  if (saved.positionSince !== now.positionSince) notes.push({ kind: 'positionSince', ...who, from: saved.positionSince, to: now.positionSince })
  return notes
}

/**
 * `saved`: every site of one saved order. `today`: the rows buildOrderLines gives for those of its sites that are still
 * active, in the order's own site order. A saved site with no counterpart in `today` is not compared.
 */
export function compareOrder(saved: readonly OrderSite[], today: readonly OrderSite[], options: CompareOptions = {}): SiteComparison[] {
  const peopleOnly = options.peopleOnly ?? false
  const before = byDetachment(saved)
  const now = byDetachment(today)
  return [...before].flatMap(([detachmentId, savedPeople]): SiteComparison[] => {
    const todayPeople = now.get(detachmentId)
    if (!todayPeople) return []
    const changes: OrderChange[] = []
    const notes: OrderNote[] = []
    for (const [key, [line]] of todayPeople) {
      const rows = savedPeople.get(key)
      if (!rows) {
        changes.push({
          kind: 'added', employeeId: line.employeeId, name: line.name, label: line.label ?? '', since: line.positionSince,
          position: line.position, shift: line.shift, amount: line.amount,
        })
        continue
      }
      const match = rows.find((r) => counted(r, line, peopleOnly))
      if (!match) changes.push(...personChanges(rows[0], line, peopleOnly))
      if (!peopleOnly) notes.push(...personNotes(match ?? rows[0], line))
    }
    for (const [key, [line]] of savedPeople) {
      if (todayPeople.has(key)) continue
      changes.push({
        kind: 'removed', employeeId: line.employeeId, name: line.name, label: line.label,
        reason: line.employeeId ? options.removalReason?.(line.employeeId, detachmentId) ?? null : null,
      })
    }
    return [{ detachmentId, changes, notes }]
  })
}

/** What of a change counts: who, and what the order would print. Never a name spelling (but for a row without an employee
 *  record), a date or a removal reason. */
function countedForm(c: OrderChange): string {
  const who = c.employeeId ?? `name:${c.name}`
  switch (c.kind) {
    case 'added': return JSON.stringify([c.kind, who, c.position ?? null, c.shift ?? null, c.label, c.amount ?? null])
    case 'removed': return JSON.stringify([c.kind, who])
    default: return JSON.stringify([c.kind, who, c.from, c.to])
  }
}

export function differenceFingerprint(changes: readonly OrderChange[]): string {
  return createHash('sha256').update(JSON.stringify(changes.map(countedForm).sort())).digest('hex')
}

const dated = (words: string, date: string) => `${words} ${formatShortDatePHT(date)}`
/** "Resigned" → "resigned"; "AWOL ..." stays. */
const lowered = (text: string) => (/^[A-Z]{2}/.test(text) ? text : text.charAt(0).toLowerCase() + text.slice(1))

export interface RemovalRecords {
  periods: readonly PositionHistoryRow[]
  exits: readonly ExitSnapshotRow[]
}

/** Why a person on the order of `since` (the day it was made) is no longer on this site's list, from what is recorded; null
 *  when nothing says. Read as the list of promotions and changes reads the same rows. */
export function removalReason(input: { employeeId: string; detachmentId: string; since: string }, records: RemovalRecords): string | null {
  const { employeeId, detachmentId, since } = input
  const periods = records.periods.filter((p) => p.employee_id === employeeId)
  const exits = records.exits.filter((x) => x.employee_id === employeeId)
  // Newest first.
  const event = supervisorChangeEvents({ periods, classifications: [], exits }).find((e) => e.date >= since && (
    e.kind === 'moved' ? e.fromDetachmentId === detachmentId
      : e.detachmentId === detachmentId && (e.kind === 'removed' || (e.kind === 'position' && !isOrderPosition(e.toPosition)))
  ))
  if (event?.kind === 'moved') return dated('moved to another detachment', event.date)
  if (event?.kind === 'position') return dated(`now ${event.toPosition}`, event.date)
  if (event?.reason) return dated(event.reason, event.date)
  if (event?.cause) return dated(lowered(event.cause), event.date)
  // Left without a period ending (the assignment is still there): the exit record says it.
  const exit = exits
    .filter((x) => x.detachment_id === detachmentId && phtDateOf(x.exited_at) >= since)
    .sort((a, b) => b.exited_at.localeCompare(a.exited_at))[0]
  return exit ? dated(lowered(employeeStatusText(exit.exit_status)), phtDateOf(exit.exited_at)) : null
}
