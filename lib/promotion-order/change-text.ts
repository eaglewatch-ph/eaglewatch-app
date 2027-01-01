// One change of an order in words. Client-safe (changes.ts, which compares orders, is server-side).
import { formatShortDatePHT } from '@/lib/datetime/pht'
import { amountText } from './amount'
import type { ListedChange } from './types'

const day = (date: string) => formatShortDatePHT(date, { year: true })

export function changeText(change: ListedChange): string {
  switch (change.kind) {
    case 'notCompared':
      return `${change.name}: not compared, the people on its last order are not listed`
    case 'added':
      return `${change.name} added as ${change.label}${change.since ? `, from ${day(change.since)}` : ''}`
    case 'removed':
      return `${change.name}${change.label ? ` (was ${change.label})` : ''} removed${change.reason ? `: ${change.reason}` : ''}`
    case 'position':
      return `${change.name}: ${change.from ?? 'none'} → ${change.to ?? 'none'}${change.since ? `, from ${day(change.since)}` : ''}`
    case 'shift':
      return `${change.name}: shift ${change.from ?? 'none'} → ${change.to ?? 'none'}`
    case 'label':
      return `${change.name}: on the order ${change.from ?? 'none'} → ${change.to ?? 'none'}`
    case 'amount':
      return `${change.name}: allowance ${amountText(change.from)} → ${amountText(change.to)}`
  }
}
