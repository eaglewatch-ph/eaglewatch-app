// Rejects with Error(message) if `p` has not settled within `ms`. The underlying promise is NOT cancelled
// (it may still settle later; the result is dropped). Shared by lib/compress-image.ts and the upload helpers.
export function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}
