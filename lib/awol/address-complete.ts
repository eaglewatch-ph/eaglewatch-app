// lib/awol/address-complete.ts  (#7 inline address review)
export type AwolAddress = {
  address_street: string | null
  address_barangay: string | null
  address_city: string | null
  address_postal_code: string | null
}
const FIELDS: (keyof AwolAddress)[] = ['address_street', 'address_barangay', 'address_city', 'address_postal_code']
const blank = (v: string | null) => !v || v.trim() === ''

export function addressCompleteness(e: AwolAddress): { mailable: boolean; missing: (keyof AwolAddress)[] } {
  const missing = FIELDS.filter(f => blank(e[f]))
  // Mailable if at minimum street + city are present.
  const mailable = !blank(e.address_street) && !blank(e.address_city)
  return { mailable, missing }
}

export type AddressTier = 'complete' | 'partial' | 'blank'

/** 3-tier classification (PR3 partial-address policy): complete = mailable
 *  (street+city), blank = all four fields empty, partial = in between. */
export function addressTier(e: AwolAddress): AddressTier {
  const { mailable, missing } = addressCompleteness(e)
  if (mailable) return 'complete'
  return missing.length === FIELDS.length ? 'blank' : 'partial'
}

/** Full mailing-address string from the four employees address columns.
 *  Single source for letter generation and the print-pack manifest. */
export function buildAddress(e: AwolAddress): string {
  return [e.address_street, e.address_barangay, e.address_city, e.address_postal_code]
    .filter(Boolean).join(', ')
}
