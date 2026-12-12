/** McDo store number as a comparable string: digits only, leading zeros stripped ("00123" and 123 → "123"). */
export function normalizeStoreNumber(s: string | number): string {
  return String(s).replace(/\D+/g, '').replace(/^0+/, '')
}
