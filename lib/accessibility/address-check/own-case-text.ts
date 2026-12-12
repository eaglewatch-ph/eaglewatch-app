// The wording of the guard's address notice (design 6.8), by outcome. Pure, so the form (client) and the tests share it. The lead line (date and flagger)
// and the closing line are the same for every outcome; the middle line says what really happened to the address on file.
import { addressText, type AddressLines, type RestoreOutcome } from './types'

export const NOTICE_CLOSING = 'Please talk to your supervisor or HR.'

/** "Your address on file is back to: …" (restored) · "… was not changed: …" (it had changed since) · "… stays: …" (the same address as before: disputed). */
export function addressOnFileLine(outcome: RestoreOutcome, address: AddressLines): string {
  const lead = outcome === 'restored' ? 'Your address on file is back to' : outcome === 'changed_since' ? 'Your address on file was not changed' : 'Your address on file stays'
  return `${lead}: ${addressText(address)}`
}

/** What the guard reads when a post carries a changed address but HR has an open case on it (the form was rendered before the flag, or without the notice). */
export const CASE_OPEN_RELOAD = 'HR is reviewing your address, so it cannot be changed now. Reload the page to see why.'

/** What the guard reads when a post is refused because the case closed after the page rendered. */
export const CASE_CLOSED_RELOAD = 'HR has just finished reviewing your address. Reload the page to update it.'

/** After the report was filed: a case opened first, so the typed address was not saved. Says the report was sent, so the guard does not file it again. */
export const SENT_CASE_OPEN_RELOAD = 'Your report was sent, but HR is reviewing your address, so it was not changed. Reload the page to see why.'

/** After the report was filed: the case lookup failed, so what happened to the typed address is unknown. */
export const SENT_CHECK_RELOAD = 'Your report was sent. Reload the page to check your address.'
