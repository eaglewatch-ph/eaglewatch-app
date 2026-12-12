// The same POST supabase-js storage makes (raw body, x-upsert:false, content-type), sent with a token the caller already resolved and
// checked. supabase-js storage reads the session again, un-time-boxed, so on a phone with a stuck auth lock it never settles (and it could
// send another account's token after a sign-in in between). Shared by the NO_SESSION fallback original (upload-photo.ts) and the
// thumbnail upload (make-thumbnail.ts); upload-photo-xhr.ts is the XHR twin for originals with progress. No imports: safe anywhere.

/** A StorageApiError-shaped failure, so classifyStorageError / storageRejectionMessage treat it exactly like the supabase-js path. */
export type TokenUploadFailure = { message: string; status?: number; statusCode?: string }

export interface TokenUploadOpts {
  /** Value of the cache-control header. Default 'max-age=3600' (originals); thumbnails send 'max-age=86400'. */
  cacheControl?: string
  /** Give up after this long (the request is aborted AND the promise rejects, even if the transport ignores the abort). Omitted = no limit. */
  timeoutMs?: number
}

/** Thumbnails are ~40 KB and best effort: a few seconds is plenty, and a stuck request must not keep the encoded blob alive. */
export const THUMB_UPLOAD_TIMEOUT_MS = 20_000

/**
 * POST `body` to `<bucket>/<path>` with `token`. Resolves to null on success, else the failure. A transport drop rejects (the caller's catch
 * turns it into the friendly message); so does a timeout (`Error('timeout')`).
 */
export async function uploadWithToken(
  bucket: string, path: string, body: Blob, contentType: string, token: string, opts: TokenUploadOpts = {},
): Promise<TokenUploadFailure | null> {
  const endpoint = `${process.env.NEXT_PUBLIC_SUPABASE_URL!}/storage/v1/object/${bucket}/${path.split('/').map(encodeURIComponent).join('/')}`
  const controller = opts.timeoutMs === undefined ? undefined : new AbortController()
  const send = async (): Promise<TokenUploadFailure | null> => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
        'x-upsert': 'false',
        'cache-control': opts.cacheControl ?? 'max-age=3600',
        'content-type': contentType,
      },
      body,
      signal: controller?.signal,
    })
    if (res.ok) return null
    let json: { message?: unknown; statusCode?: unknown } = {}
    try { json = (await res.json()) ?? {} } catch { /* not JSON (a proxy page): status only */ }
    return {
      message: typeof json.message === 'string' && json.message ? json.message : `Upload failed (${res.status}). Check your connection and try again.`,
      status: res.status,
      statusCode: json.statusCode === undefined ? undefined : String(json.statusCode),
    }
  }
  if (!controller) return send()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')) }, opts.timeoutMs)
  })
  try {
    return await Promise.race([send(), timedOut])
  } finally {
    clearTimeout(timer)
  }
}
