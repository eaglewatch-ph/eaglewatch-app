// What App Settings accepts as a signature upload: the allowed image types, the size
// ceiling and a magic-byte sniffer. ISOMORPHIC (no server imports): the upload field
// uses the constants for its `accept` / early size check, the server action uses all of
// it and is the only place that is trusted — a browser-supplied MIME type is just a claim.
//
// The ceilings mirror the `signatures` bucket (migration 20261012233000: 2 MB, png / jpeg
// / webp), so the action refuses with a plain message before storage would.

export const SIGNATURE_UPLOAD_MAX_BYTES = 2 * 1024 * 1024

export const SIGNATURE_UPLOAD_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
export type SignatureUploadType = (typeof SIGNATURE_UPLOAD_TYPES)[number]

/** Object-key extension per accepted type. */
export const SIGNATURE_TYPE_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
} as const satisfies Record<SignatureUploadType, string>

/** Value for an `<input type="file" accept>`. */
export const SIGNATURE_UPLOAD_ACCEPT = SIGNATURE_UPLOAD_TYPES.join(',')

export function isSignatureUploadType(value: unknown): value is SignatureUploadType {
  return typeof value === 'string' && (SIGNATURE_UPLOAD_TYPES as readonly string[]).includes(value)
}

function startsWith(bytes: Uint8Array, offset: number, signature: readonly number[]): boolean {
  if (bytes.length < offset + signature.length) return false
  return signature.every((b, i) => bytes[offset + i] === b)
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const
const RIFF = [0x52, 0x49, 0x46, 0x46] as const // "RIFF"
const WEBP = [0x57, 0x45, 0x42, 0x50] as const // "WEBP" at offset 8

/**
 * The image type the leading bytes say a file is, or null when they match none of the
 * accepted types: PNG (8-byte signature), JPEG (FF D8 FF), WebP (RIFF....WEBP).
 */
export function sniffSignatureImageType(bytes: Uint8Array): SignatureUploadType | null {
  if (startsWith(bytes, 0, PNG_SIGNATURE)) return 'image/png'
  if (startsWith(bytes, 0, JPEG_SIGNATURE)) return 'image/jpeg'
  if (startsWith(bytes, 0, RIFF) && startsWith(bytes, 8, WEBP)) return 'image/webp'
  return null
}
