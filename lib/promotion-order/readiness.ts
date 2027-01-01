// What is missing before an order is saved. Client-safe. BLOCKING_READINESS says which items refuse the save.
import { amountText } from './amount'
import type { FactSite, PrintedLine, ReadinessItem } from './types'

export interface ReadinessInput {
  /** The order's sites, in order. */
  sites: readonly FactSite[]
  printed: readonly PrintedLine[]
  signatories: readonly { roleLabel: string; name: string; title: string | null }[]
}

export function orderReadiness({ sites, printed, signatories }: ReadinessInput): ReadinessItem[] {
  const items: ReadinessItem[] = []
  /** Each person once, with the first site they are on. */
  const people = new Map<string, { name: string; detachmentId: string; isPlaceholder: boolean }>()
  for (const site of sites) {
    for (const line of site.lines) {
      if (!people.has(line.employeeId)) {
        people.set(line.employeeId, { name: line.name, detachmentId: site.id, isPlaceholder: line.isPlaceholder })
      }
    }
  }
  for (const [employeeId, p] of people) {
    if (p.isPlaceholder) items.push({ kind: 'placeholder', employeeId, name: p.name, detachmentId: p.detachmentId })
  }
  if (!signatories.some((s) => s.name.trim())) items.push({ kind: 'no-officer' })
  for (const site of sites) if (site.lines.length === 0) items.push({ kind: 'nobody', detachmentId: site.id })

  const missing = (date: (l: PrintedLine) => string | null) => {
    const out = new Map<string, { employeeId: string; name: string }>()
    for (const l of printed) if (l.employeeId && !date(l)) out.set(l.employeeId, { employeeId: l.employeeId, name: l.name })
    return [...out.values()]
  }
  const noSince = missing((l) => l.supervisorSince)
  if (noSince.length > 0) items.push({ kind: 'no-supervisor-since', people: noSince })
  const noPositionSince = missing((l) => l.positionSince)
  if (noPositionSince.length > 0) items.push({ kind: 'no-position-since', people: noPositionSince })

  // A person with no recorded amount on any line of this order; the standard sits on one of their lines.
  const recorded = new Set(printed.filter((l) => l.source === 'recorded').map((l) => l.employeeId))
  const unrecorded = new Map<string, Extract<ReadinessItem, { kind: 'amount-not-recorded' }>['people'][number]>()
  for (const l of printed) {
    const id = l.employeeId
    if (!id || recorded.has(id) || (unrecorded.get(id) && l.amount === null)) continue
    unrecorded.set(id, { employeeId: id, name: l.name, prints: l.amount, detachmentId: people.get(id)?.detachmentId ?? sites[0].id })
  }
  if (unrecorded.size > 0) items.push({ kind: 'amount-not-recorded', people: [...unrecorded.values()] })

  const covered = new Set(sites.filter((s) => s.commander.kind !== 'none').map((s) => s.id))
  for (const site of sites) {
    // A sub without its own commander is under its main's when the main is on the same order.
    if (site.commander.kind === 'none' && !(site.mainId && covered.has(site.mainId))) {
      items.push({ kind: 'no-commander', detachmentId: site.id, siteName: site.name })
    }
    if (site.commander.kind === 'several') {
      items.push({ kind: 'several-commanders', detachmentId: site.id, siteName: site.name, names: site.commander.all.map((c) => c.name) })
    }
    if (site.unknownPosition.length > 0) {
      items.push({ kind: 'unknown-position', detachmentId: site.id, siteName: site.name, names: site.unknownPosition.map((u) => u.name) })
    }
  }
  for (const s of signatories) {
    if (!s.name.trim()) items.push({ kind: 'officer-blank', roleLabel: s.roleLabel, title: s.title ?? '' })
  }
  return items
}

const named = (people: readonly { name: string }[]) =>
  people.length === 1 ? `${people[0].name} has` : `${people.length} people have`

export function readinessText(item: ReadinessItem): string {
  switch (item.kind) {
    case 'placeholder':
      return `${item.name} is a placeholder, not a real employee record. Put the real record on this detachment, then make the order.`
    case 'no-officer':
      return 'No officer is named to sign. Add the signatories, then make the order.'
    case 'nobody':
      return 'Nobody on this detachment goes on an order.'
    case 'no-supervisor-since':
      return `${named(item.people)} no "Supervisor since" date.`
    case 'no-position-since':
      return `${named(item.people)} no "In this position since" date.`
    case 'amount-not-recorded':
      return item.people.length === 1
        ? `${item.people[0].name}'s allowance is not recorded. The sheet will print ${item.people[0].prints === null ? 'a dash' : `the standard, ${amountText(item.people[0].prints)}`}.`
        : `${item.people.length} allowances are not recorded. The sheet will print the standard, or a dash where there is none.`
    case 'no-commander':
      return `${item.siteName} has no Detachment Commander.`
    case 'several-commanders':
      return `${item.siteName} has ${item.names.length} Detachment Commanders: ${item.names.join('; ')}.`
    case 'unknown-position':
      return `Not on the order, position not set or not known (${item.siteName}): ${item.names.join('; ')}.`
    case 'officer-blank':
      return `${item.roleLabel}${item.title ? ` (${item.title})` : ''} has no name. The line prints blank.`
  }
}

/** Where the item is put right, or null. */
export function readinessHref(item: ReadinessItem): string | null {
  switch (item.kind) {
    case 'placeholder':
    case 'nobody':
    case 'no-commander':
    case 'several-commanders':
    case 'unknown-position':
      return `/dashboard/admin/clients/detachments/${item.detachmentId}?tab=supervisors`
    case 'no-officer':
    case 'officer-blank':
      return '/dashboard/admin/settings/promotion-order'
    case 'amount-not-recorded':
      return `/dashboard/admin/clients/detachments/${item.people[0].detachmentId}?tab=supervisors`
    case 'no-supervisor-since':
    case 'no-position-since':
      return '/dashboard/admin/human-resources/supervisors?view=incomplete'
  }
}
