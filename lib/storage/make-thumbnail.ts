'use client'

// Browser half of photo thumbnails (PR #1533 part B): decode the photo the user just uploaded, draw it at ~320 px on a canvas, encode a
// small JPEG, and upload it as `<key>.thumb.jpg` next to the original (lib/storage/photo-thumb.ts has the naming and the rules).
//
// BEST EFFORT: a thumbnail is a speed-up, never a requirement. Every failure (an undecodable file, a canvas that will not encode, a
// storage refusal, a dropped connection) is swallowed and logged with constant text and an enum code only; it can never fail, delay
// or change the main upload that already succeeded. Callers fire it after the original is stored and do not await it for their result.
//
// The seams (decode + canvas) are injectable so a unit test needs no real image decoder.

import { createClient } from '@/lib/supabase/client'
import { THUMB_UPLOAD_TIMEOUT_MS, uploadWithToken } from '@/lib/storage/upload-with-token'
import {
  THUMB_FALLBACK_QUALITY, THUMB_MAX_DIM, THUMB_QUALITY, THUMB_TARGET_BYTES, thumbDims, thumbKeyFor,
} from '@/lib/storage/photo-thumb'

const DECODE_TIMEOUT_MS = 15000
const ENCODE_TIMEOUT_MS = 15000

export interface DecodedImage {
  width: number
  height: number
  source: unknown
  release?: () => void
}
export interface ThumbCanvas {
  getContext(kind: '2d'): { drawImage(source: never, x: number, y: number, w: number, h: number): void } | null
  toBlob(cb: (b: Blob | null) => void, type: string, quality?: number): void
}
export interface ThumbEnv {
  decode(file: Blob): Promise<DecodedImage>
  canvas(width: number, height: number): ThumbCanvas
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms)
    p.then((v) => { clearTimeout(timer); resolve(v) }, (e) => { clearTimeout(timer); reject(e) })
  })
}

const browserEnv: ThumbEnv = {
  async decode(file) {
    const url = URL.createObjectURL(file)
    try {
      const img = new Image()
      await withTimeout(new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error('decode'))
        img.src = url
      }), DECODE_TIMEOUT_MS)
      return { width: img.naturalWidth, height: img.naturalHeight, source: img }
    } finally {
      URL.revokeObjectURL(url)
    }
  },
  canvas(width, height) {
    const c = document.createElement('canvas')
    c.width = width
    c.height = height
    return c as unknown as ThumbCanvas
  },
}

function encode(canvas: ThumbCanvas, quality: number): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), ENCODE_TIMEOUT_MS)
    try {
      canvas.toBlob((b) => { clearTimeout(timer); resolve(b) }, 'image/jpeg', quality)
    } catch {
      clearTimeout(timer)
      resolve(null)
    }
  })
}

/** A ~320 px JPEG of `file`, or null when it cannot be made (not an image, undecodable, canvas refused). Never throws. */
export async function makeThumbnail(file: Blob, env: ThumbEnv = browserEnv): Promise<Blob | null> {
  try {
    if (!file || file.size === 0) return null
    const decoded = await env.decode(file)
    try {
      const { width, height } = thumbDims(decoded.width, decoded.height, THUMB_MAX_DIM)
      if (width === 0 || height === 0) return null
      const canvas = env.canvas(width, height)
      const ctx = canvas.getContext('2d')
      if (!ctx) return null
      ctx.drawImage(decoded.source as never, 0, 0, width, height)
      let blob = await encode(canvas, THUMB_QUALITY)
      if (blob && blob.size > THUMB_TARGET_BYTES) {
        const smaller = await encode(canvas, THUMB_FALLBACK_QUALITY)
        if (smaller && smaller.size < blob.size) blob = smaller
      }
      return blob && blob.size > 0 ? blob : null
    } finally {
      decoded.release?.()
    }
  } catch {
    return null
  }
}

export interface ThumbUploadDeps {
  env?: ThumbEnv
  /** Defaults to supabase-js storage upload with upsert:false (the browser has INSERT only, no UPDATE policy), or - when `token` is set - a
   *  time-limited fetch with that token (uploadWithToken). */
  upload?: (bucket: string, key: string, blob: Blob) => Promise<{ error: unknown | null }>
  /** The access token the ORIGINAL upload already resolved and checked (#1939). With it the thumbnail never goes through supabase-js, whose
   *  storage reads the session again un-time-boxed: on a stuck auth lock that wait never ends (no thumbnail, no log line), and it could pick
   *  up another account's session. Tokenless callers keep the supabase-js default. */
  token?: string
}

type ThumbFailure = 'decode' | 'upload'

function logFailure(kind: ThumbFailure): void {
  // Constant message + enum only (lint:log-args, PARAMETER_KEY_ALLOW_LIST: surface, kind). Never a key, URL, file name or error text.
  console.warn('[photo-thumb] thumbnail not stored', { surface: 'photo-thumb', kind })
}

async function uploadThumbWithToken(bucket: string, key: string, blob: Blob, token: string): Promise<{ error: unknown | null }> {
  // Rejects on a transport drop or the time limit: uploadThumbBestEffort's catch logs it once and resolves false.
  const failure = await uploadWithToken(bucket, key, blob, 'image/jpeg', token, { cacheControl: 'max-age=86400', timeoutMs: THUMB_UPLOAD_TIMEOUT_MS })
  return { error: failure }
}

async function defaultUpload(bucket: string, key: string, blob: Blob): Promise<{ error: unknown | null }> {
  const { error } = await createClient().storage.from(bucket).upload(key, blob, {
    contentType: 'image/jpeg', upsert: false, cacheControl: '86400',
  })
  return { error: error ?? null }
}

/**
 * Make and upload the thumbnail of the object just stored at `bucket`/`path`. Returns true when a thumbnail was stored. Resolves false
 * (never rejects) for: a bucket or key that gets no thumbnail (thumbKeyFor), a file that cannot be decoded, a storage refusal. A
 * non-image (a PDF in the photos bucket) is skipped silently: nothing to log, nothing to make.
 */
export async function uploadThumbBestEffort(file: Blob, bucket: string, path: string, deps: ThumbUploadDeps = {}): Promise<boolean> {
  try {
    const key = thumbKeyFor(bucket, path)
    if (key === null) return false
    if (typeof file.type === 'string' && file.type !== '' && !file.type.startsWith('image/')) return false
    const blob = await makeThumbnail(file, deps.env)
    if (!blob) { logFailure('decode'); return false }
    const token = deps.token
    const upload = deps.upload ?? (token ? (b: string, k: string, body: Blob) => uploadThumbWithToken(b, k, body, token) : defaultUpload)
    const { error } = await upload(bucket, key, blob)
    if (error) { logFailure('upload'); return false }
    return true
  } catch {
    logFailure('upload')
    return false
  }
}
