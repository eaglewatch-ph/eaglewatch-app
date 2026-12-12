import 'server-only'
import { randomBytes } from 'node:crypto'

/** 256-bit opaque, unguessable share token. Server-only (node:crypto) — kept
 *  out of `share-token.ts` so the client share dialog can import the TTL
 *  constants there without dragging node:crypto into the browser bundle. */
export function mintShareToken(): string {
  return randomBytes(32).toString('hex')
}
