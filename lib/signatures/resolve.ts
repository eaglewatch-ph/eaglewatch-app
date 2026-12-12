import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  ImageTooLargeError,
  classifyDdoImageRef,
  fetchOwnStorageImage,
  flattenToJpegDataUrl,
} from '@/lib/ddo/pdf/images'
import type { DdoPageData } from '@/lib/ddo/types'
import { isOwnStorageUrl } from '@/lib/storage/own-storage-url'
import {
  SIGNATURE_BUCKET,
  ddoSignatoryEntries,
  isLegacyPublicSignaturePath,
  isSafeSignaturePath,
  isSignatureRef,
  isSignatureSlot,
  legacyObjectPath,
  signatureKey,
  signatureRefPath,
  type SignatureEntry,
  type SignatureImages,
  type SignatureSlot,
} from './slots'

// SERVER ONLY. The `signatures` bucket is private with no storage.objects policy, so
// the service role is the only reader; the browser never fetches a signature. Every
// reader (DDO PDF, DDO / AO HTML prints) goes through here and gets back a flattened
// JPEG data URL, or null.

/**
 * Largest signature image we will decode, whatever the ref kind (the bucket itself caps
 * uploads at 2 MB): a bucket object, an own-storage download, or a `data:` payload.
 */
const MAX_SIGNATURE_BYTES = 2 * 1024 * 1024
/**
 * The Settings page puts up to six signature data URLs in one payload, so an upload (up to
 * 2 MB) is shrunk to fit this box — never enlarged — when flattened.
 */
export const SIGNATURE_MAX_FIT = { width: 900, height: 450 } as const
/** Process-wide memo bound: a handful of slots, each used for months. */
const MAX_MEMO_ENTRIES = 64

/** The only `data:` refs we decode: the bucket's own allowed types, base64 only. */
const DATA_REF_RE = /^data:image\/(?:png|jpeg|webp);base64,/

type RefKind = 'sig' | 'legacy' | 'remote' | 'data' | 'other'
type Loaded = { url: string } | { code: string }

// Memoize SUCCESSES by object path (a `sig:` upload always gets a fresh key, so it never
// changes; a `legacy/<slot>.png` object is read at most once per process) or, for an
// own-storage http(s) ref, by `url:<ref>` — a bucket path has no ':' (see
// `isSafeSignaturePath`), so the two key spaces cannot collide. A failure is not
// remembered — the owner may upload the missing object a minute later. The promise is
// stored while in flight so concurrent callers share one download.
const memo = new Map<string, Promise<string | null>>()

function warn(slot: SignatureSlot, kind: RefKind, code: string): void {
  // Constant message; slot + ref KIND only, never the ref value (lint:log-args, scrub-log).
  console.warn('[signatures] could not resolve a signature image', { label: slot, kind, code })
}

/** Flatten + fit a signature image; an undecodable buffer is `decode-failed`. */
async function flattenSignature(buf: Buffer): Promise<Loaded> {
  try {
    return { url: await flattenToJpegDataUrl(buf, { fitWithin: SIGNATURE_MAX_FIT }) }
  } catch {
    return { code: 'decode-failed' }
  }
}

async function downloadAndFlatten(objectPath: string): Promise<Loaded> {
  let blob: Blob | null = null
  try {
    const { data, error } = await createAdminClient().storage.from(SIGNATURE_BUCKET).download(objectPath)
    if (error || !data) return { code: 'download-failed' }
    blob = data
  } catch {
    return { code: 'download-threw' }
  }
  if (blob.size > MAX_SIGNATURE_BYTES) return { code: 'too-large' }
  return flattenSignature(Buffer.from(await blob.arrayBuffer()))
}

/** Download an own-storage image under the signature cap (the shared fetch loop: no redirects, bounded time). */
async function fetchAndFlatten(url: string): Promise<Loaded> {
  let buf: Buffer
  try {
    buf = await fetchOwnStorageImage(url, MAX_SIGNATURE_BYTES)
  } catch (e) {
    return { code: e instanceof ImageTooLargeError ? 'too-large' : 'download-failed' }
  }
  return flattenSignature(buf)
}

/** Run `load` once per `key`: successes are memoized (bounded), failures warn and are forgotten. */
function memoized(key: string, slot: SignatureSlot, kind: RefKind, load: () => Promise<Loaded>): Promise<string | null> {
  const hit = memo.get(key)
  if (hit) return hit
  const pending = load().then((r) => {
    if ('url' in r) return r.url
    memo.delete(key)
    warn(slot, kind, r.code)
    return null
  })
  if (memo.size >= MAX_MEMO_ENTRIES) {
    const oldest = memo.keys().next().value
    if (oldest !== undefined) memo.delete(oldest)
  }
  memo.set(key, pending)
  return pending
}

function loadObject(objectPath: string, slot: SignatureSlot, kind: 'sig' | 'legacy'): Promise<string | null> {
  if (!isSafeSignaturePath(objectPath)) {
    warn(slot, kind, 'bad-path')
    return Promise.resolve(null)
  }
  return memoized(objectPath, slot, kind, () => downloadAndFlatten(objectPath))
}

/** An http(s) ref: own storage only (SSRF), fetched under the signature cap. */
function loadRemote(ref: string, slot: SignatureSlot): Promise<string | null> {
  if (!isOwnStorageUrl(ref)) {
    warn(slot, 'remote', 'remote-refused')
    return Promise.resolve(null)
  }
  return memoized(`url:${ref}`, slot, 'remote', () => fetchAndFlatten(ref))
}

/** A `data:` ref: an allowed image type, size read off the base64 length BEFORE anything is decoded. */
async function loadInline(ref: string, slot: SignatureSlot): Promise<string | null> {
  const prefix = DATA_REF_RE.exec(ref)?.[0]
  if (!prefix) {
    warn(slot, 'data', 'unsupported-ref')
    return null
  }
  const payload = ref.slice(prefix.length)
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  if (Math.floor((payload.length * 3) / 4) - padding > MAX_SIGNATURE_BYTES) {
    warn(slot, 'data', 'too-large')
    return null
  }
  const r = await flattenSignature(Buffer.from(payload, 'base64'))
  if ('url' in r) return r.url
  warn(slot, 'data', r.code)
  return null
}

/**
 * Resolve a stored signature ref to a data URL for `slot`, or `null` (never throws):
 *  - blank                      → null
 *  - `sig:<path>`               → that object in the private bucket
 *  - legacy `/ddo/…` `/signatures/…` image path (not the banner)
 *                               → the bucket object `legacy/<slot>.png`
 *  - `data:image/(png|jpeg|webp);base64,…`
 *                               → decoded in place (any other `data:` → null)
 *  - `http(s)://`               → fetched, own storage only (SSRF rule); anything else → null
 *  - anything else              → null
 * Whatever the kind, an image over 2 MB is refused (null + a warning, never decoded);
 * the rest are alpha-flattened onto white, shrunk to fit `SIGNATURE_MAX_FIT` and
 * re-encoded as JPEG (the same pipeline as the rest of the DDO images).
 */
export async function signatureDataUrl(ref: string, slot: SignatureSlot): Promise<string | null> {
  try {
    const r = (ref ?? '').trim()
    if (!r) return null
    if (!isSignatureSlot(slot)) {
      // Only a known slot may name a legacy object; never log the value.
      console.warn('[signatures] could not resolve a signature image', { label: 'unknown', kind: 'other', code: 'bad-slot' })
      return null
    }
    if (isSignatureRef(r)) return await loadObject(signatureRefPath(r), slot, 'sig')
    if (isLegacyPublicSignaturePath(r)) return await loadObject(legacyObjectPath(slot), slot, 'legacy')
    const kind = classifyDdoImageRef(r)
    if (kind === 'data') return await loadInline(r, slot)
    if (kind === 'remote') return await loadRemote(r, slot)
    warn(slot, 'other', 'unsupported-ref')
    return null
  } catch {
    warn(slot, 'other', 'resolve-threw')
    return null
  }
}

/**
 * Resolve many signatures at once for an HTML page: each UNIQUE `slot + ref` pair is
 * resolved once, keyed `${slot}|${ref}` (see `signatureKey`), unresolved pairs left
 * out. A bulk print of N documents therefore carries each image once, not N times.
 */
export async function resolveSignatureMap(entries: SignatureEntry[]): Promise<SignatureImages> {
  const unique = new Map<string, SignatureEntry>()
  for (const e of entries) {
    const ref = (e.ref ?? '').trim()
    if (!ref) continue
    const key = signatureKey(e.slot, ref)
    if (!unique.has(key)) unique.set(key, { ref, slot: e.slot })
  }
  const resolved = await Promise.all(
    [...unique.entries()].map(async ([key, e]) => [key, await signatureDataUrl(e.ref, e.slot)] as const),
  )
  const out: SignatureImages = {}
  for (const [key, url] of resolved) if (url) out[key] = url
  return out
}

/** The signature images a set of DDO pages prints (hidden additional signatories are
 *  skipped, per page). Server pages call this and hand the map to the client view. */
export function resolveDdoPageSignatures(pages: DdoPageData[]): Promise<SignatureImages> {
  return resolveSignatureMap(
    pages.flatMap((p) =>
      ddoSignatoryEntries(p.signatories, { showCustodian: p.showCustodian, showAdminOfficer: p.showAdminOfficer })),
  )
}

/** Test seam: forget every memoized object. */
export function clearSignatureMemo(): void {
  memo.clear()
}
