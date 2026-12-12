// sha256 hex of the EXACT text (spec §7.4 — no trimming, no NFC), byte-equal
// to Postgres `encode(sha256(convert_to(t, 'UTF8')), 'hex')`.
import 'server-only'
import { createHash } from 'node:crypto'

export function textHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
