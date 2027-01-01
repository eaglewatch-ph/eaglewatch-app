// What a signed copy may be and where its upload goes, for the browser helper and the server alike. Pure.
import { sniffSignedScanType } from '@/lib/dmc/signed-scan'

export const SCAN_BUCKET = 'promotion-orders'
/** The bucket's own ceiling. */
export const SCAN_MAX_BYTES = 10 * 1024 * 1024
/** The browser shrinks a picture to fit this before it is sent. */
export const SCAN_PICTURE_MAX_BYTES = 3 * 1024 * 1024

const SCAN_EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' } as const
export type ScanMime = keyof typeof SCAN_EXT

export function isScanMime(value: unknown): value is ScanMime {
  return typeof value === 'string' && Object.hasOwn(SCAN_EXT, value)
}

/** What the bytes really are, from the file signature (never from the name or the browser's type). The first 12 bytes are enough. */
export function sniffScanMime(bytes: Uint8Array): ScanMime | null {
  const ext = sniffSignedScanType(bytes)
  if (ext) return ext === 'pdf' ? 'application/pdf' : ext === 'png' ? 'image/png' : 'image/jpeg'
  const text = (from: number) => String.fromCharCode(...bytes.subarray(from, from + 4))
  return bytes.length >= 12 && text(0) === 'RIFF' && text(8) === 'WEBP' ? 'image/webp' : null
}

/** One object per submission id: a retry lands on the same one. */
export function scanPath(submissionId: string, mime: ScanMime): string {
  return `${submissionId.toLowerCase()}.${SCAN_EXT[mime]}`
}

/** Storage's answer when the object of an upload is already there. */
export function isAlreadyThere(error: unknown): boolean {
  const e = error as { statusCode?: unknown; message?: unknown } | null
  return String(e?.statusCode) === '409' || /already exists/i.test(String(e?.message))
}
