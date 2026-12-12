'use client'

import { useEffect } from 'react'
import {
  isChunkLoadError,
  shouldReloadForChunkError,
  readLastChunkReload,
  markChunkReload,
} from '@/lib/chunk-error'

// Global recovery for stale-deploy chunk-load failures (Sentry EWIAPP-C).
// Mounted once in the root layout. A lazy route chunk that 404s after a deploy
// surfaces either as a synchronous throw (window 'error') or as a rejected
// dynamic import() ('unhandledrejection') — we listen for both and trigger a
// single guarded reload. Reloading re-fetches the document (served fresh,
// NetworkOnly by the SW) with the current build manifest, so the stale chunk
// references resolve. The 30s sessionStorage guard prevents a reload loop when
// the asset is genuinely missing.
export default function ChunkErrorReloader() {
  useEffect(() => {
    function recover() {
      const now = Date.now()
      if (!shouldReloadForChunkError(readLastChunkReload(), now)) return
      markChunkReload(now)
      window.location.reload()
    }
    function onError(e: ErrorEvent) {
      if (isChunkLoadError({ name: e.error?.name, message: e.message || e.error?.message })) {
        recover()
      }
    }
    function onRejection(e: PromiseRejectionEvent) {
      const reason = e.reason as { name?: string; message?: string } | string | undefined
      const obj = typeof reason === 'string' ? { message: reason } : (reason ?? {})
      if (isChunkLoadError({ name: obj.name, message: obj.message })) {
        recover()
      }
    }
    window.addEventListener('error', onError)
    window.addEventListener('unhandledrejection', onRejection)
    return () => {
      window.removeEventListener('error', onError)
      window.removeEventListener('unhandledrejection', onRejection)
    }
  }, [])
  return null
}
