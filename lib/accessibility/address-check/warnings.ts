// lib/accessibility/address-check/warnings.ts
//
// "Look closer" hints on an address a guard sent: the signs of a lazy or made-up entry. Pure. HR's panel shows them today and the supervisor page
// (PR 2) sorts "Check first" rows on them. A hint never confirms or refuses anything: it only tells the checker where to look.
import { classifyAddressFix } from '../address-fix'
import { cleanPart, type AddressLines, type DetachmentAddress } from './types'

export type AddressWarning = 'city_only' | 'no_street' | 'shared_street' | 'detachment_address' | 'unplaceable'

/** At least this many OTHER active guards on the same street, barangay and city reads as a shared or made-up address. */
export const SHARED_STREET_THRESHOLD = 5
/** A street shorter than this many non-space characters is "no street or house number". */
export const MIN_STREET_CHARS = 4

export const ADDRESS_WARNING_LABELS: Record<AddressWarning, string> = {
  city_only: 'Only a city was entered',
  no_street: 'No street or house number',
  shared_street: 'Several other guards have this same street',
  detachment_address: "Same as the detachment's own address",
  unplaceable: "The map can't place this address",
}

export type WarningContext = {
  /** Other ACTIVE employees with the same cleaned street, barangay and city (the database counts them). */
  sharedCount: number
  detachmentAddress: DetachmentAddress | null
  /** The city text is one the map cannot place (blank, or a province in the city field): an Address-fix category. */
  unplaceable: boolean
}

function nonSpaceLength(v: string | null | undefined): number {
  return (v ?? '').replace(/\s+/g, '').length
}

/** The hints for one address, in a stable order. Comparisons ignore case and repeated spaces. */
export function addressWarnings(a: AddressLines, ctx: WarningContext): AddressWarning[] {
  const out: AddressWarning[] = []
  const streetBlank = cleanPart(a.street) === ''
  const barangayBlank = cleanPart(a.barangay) === ''
  const cityOnly = streetBlank && barangayBlank && cleanPart(a.city) !== ''
  if (cityOnly) out.push('city_only')
  else if (nonSpaceLength(a.street) < MIN_STREET_CHARS) out.push('no_street')
  if (ctx.sharedCount >= SHARED_STREET_THRESHOLD) out.push('shared_street')
  const d = ctx.detachmentAddress
  if (d && cleanPart(d.line1) !== '' && cleanPart(a.street) === cleanPart(d.line1)
    && (cleanPart(d.line2) === '' || cleanPart(a.barangay) === cleanPart(d.line2))
    && (cleanPart(d.city) === '' || cleanPart(a.city) === cleanPart(d.city))) {
    out.push('detachment_address')
  }
  if (ctx.unplaceable) out.push('unplaceable')
  return out
}

/** The map cannot place a city that is blank or is really a province (the two Address-fix categories decided by the city text alone). */
export function isUnplaceableCity(city: string | null): boolean {
  const c = classifyAddressFix({ hasHomeCoords: false, homePrecision: 'failed', city, dismissedAt: null })
  return c === 'no_city' || c === 'province_as_city'
}
