// Node module-resolution hook for scripts/race/soundoff-locked-loader-pin.mjs: the app's TypeScript is written for the bundler (the `@/*` alias AND
// extensionless relative imports such as './pht-datetime'), which scripts/alias-hook.mjs (the `@/*` alias only) cannot walk. This hook resolves both,
// for importers inside the repo only (never node_modules), probing .ts / .tsx / .js / .mjs and /index.* like tsc. Node strips the types itself.
import { pathToFileURL, fileURLToPath } from 'node:url'
import { statSync } from 'node:fs'
import { dirname, join, resolve as resolvePath } from 'node:path'

const ROOT = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))))
const EXTS = ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js']
const isFile = (p) => statSync(p, { throwIfNoEntry: false })?.isFile() ?? false
const probe = (base) => EXTS.map((e) => base + e).find(isFile)

export async function resolve(specifier, context, next) {
  const parent = context.parentURL?.startsWith('file:') ? fileURLToPath(context.parentURL) : null
  // 'server-only' throws outside Next's react-server condition; this script IS server code, so it is an empty module here
  if (specifier === 'server-only') return { url: 'data:text/javascript,export {}', shortCircuit: true }
  let base = null
  if (specifier.startsWith('@/')) base = join(ROOT, specifier.slice(2))
  else if (parent && parent.startsWith(ROOT) && !parent.includes('/node_modules/') && /^\.\.?\//.test(specifier)) base = resolvePath(dirname(parent), specifier)
  if (base) {
    const hit = probe(base)
    if (hit) return { url: pathToFileURL(hit).href, shortCircuit: true }
  }
  try {
    return await next(specifier, context)
  } catch (e) {
    // a package subpath the bundler resolves without an extension ('next/headers' -> next/headers.js)
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && /^[a-z@]/.test(specifier) && !specifier.endsWith('.js')) return await next(`${specifier}.js`, context)
    throw e
  }
}
