// lib/dmc/signed-scan.ts
// Pure rules of the signed DMC copy (#2508): which files are accepted, how big, where they live in the bucket. No I/O (the upload and the
// database call are lib/dmc/signed-scan-attach.ts). Shared by the SA action, the admin action and the upload form.

export type SignedScanExt = 'pdf' | 'png' | 'jpg'

/** Decoded size cap. The base64 transport adds a third, and a server action body must stay under Vercel's 4.5 MB hard cap, so 3 MB. */
export const SIGNED_SCAN_MAX_BYTES = 3 * 1024 * 1024
export const SIGNED_SCAN_MAX_BASE64_CHARS = Math.ceil(SIGNED_SCAN_MAX_BYTES / 3) * 4

export const SIGNED_SCAN_CONTENT_TYPE: Record<SignedScanExt, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
}

/** What the bytes REALLY are, from the file signature (never from the name or the browser's type): PDF, PNG or JPEG, else null. */
export function sniffSignedScanType(bytes: Uint8Array): SignedScanExt | null {
  const at = (i: number) => bytes[i]
  if (bytes.length >= 5 && at(0) === 0x25 && at(1) === 0x50 && at(2) === 0x44 && at(3) === 0x46 && at(4) === 0x2d) return 'pdf'
  if (bytes.length >= 8 && at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47 && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a) return 'png'
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'jpg'
  return null
}

/** `<detachment>/<period_code>/<type>/signed-<ms>-<uuid>.<ext>`: the folder dmc_attach_signed_scan requires, with a name no two uploads share. */
export function signedScanPath(a: { detachmentId: string; periodCode: string; periodType: string; ext: SignedScanExt; nowMs: number; nonce: string }): string {
  return `${a.detachmentId}/${a.periodCode}/${a.periodType}/signed-${a.nowMs}-${a.nonce}.${a.ext}`
}

/** The signed date the SA picks (a plain PHT date) as the instant stored: noon PHT, so every viewer reads the same day. */
export function signedDateToIso(ymd: string): string {
  return `${ymd}T12:00:00+08:00`
}

/** Fixed texts of the signed-copy actions (a thrown or database message never reaches the screen). */
export const SIGNED_SCAN_MSG = {
  invalid: "Couldn't read this upload — reload the page and try again.",
  tooBig: 'This file is too large — the limit is 3 MB. Retake the photo or scan at a lower quality.',
  badType: 'Upload a PDF, JPG or PNG file.',
  needName: "Enter the name of the person who signed (up to 120 letters).",
  badDate: "Pick the date it was signed — not in the future and not before the period began.",
  noDoc: "There is no saved DMC to attach this to — print the final DMC first.",
  digital: 'The client already signed this DMC online — ask the payroll admin if it needs to change.',
  cantAttach: "You can't attach a signed copy to this DMC.",
  failed: "Couldn't attach the signed copy — try again.",
  superseded: 'A newer signed copy is already on file — reload to see it.',
  mismatch: "This upload doesn't match the earlier attempt — reload the page and try again.",
  upload: "Couldn't upload the file — try again.",
  view: "Couldn't open this signed copy — try again.",
} as const

export const SIGNED_SCAN_NAME_MAX = 120
