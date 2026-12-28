import 'server-only'
import { createHash } from 'node:crypto'

/** Names an account in a URL without its id: the first 16 hex characters of sha256(id). Used by the move to the
 *  new address (#397) to ask before continuing as someone else. It is a label, not a proof of identity. */
export function accountTag(accountId: string): string {
  return createHash('sha256').update(accountId).digest('hex').slice(0, 16)
}
