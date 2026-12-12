// Node module-resolution hook that teaches bare `node` the Next.js `@/*` path
// alias from tsconfig.json (`"@/*": ["./*"]`), so a plain .mjs script can
// import the app's own vetted TypeScript helpers (e.g. parseFullName) instead
// of carrying a stale hand-copied duplicate. Node >=22.6 strips the types
// itself; only the alias needs resolving. Extensionless alias imports are
// probed against .ts/.tsx/.js/.mjs and /index.* the way tsc resolves them.
//
// Only FILES count as a hit. `lib/employees/` (a directory) sits beside
// `lib/employees.ts`, so accepting any existing path returned the directory
// and `import('@/lib/employees')` died with EISDIR — tsc picks the file.
//
// Usage (from a script in scripts/):
//   import { register } from 'node:module'
//   register('./alias-hook.mjs', import.meta.url)
//   const { parseFullName } = await import('@/lib/employees')
// The import must be DYNAMIC and come after register(): static imports are
// resolved before any of the script's own code runs.
import { pathToFileURL } from 'node:url'
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const EXTS = ['', '.ts', '.tsx', '.mts', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js']

const isFile = (p) => statSync(p, { throwIfNoEntry: false })?.isFile() ?? false

export function resolveAlias(specifier, root = ROOT, fileExists = isFile) {
  const base = join(root, specifier.slice(2))
  for (const ext of EXTS) {
    if (fileExists(base + ext)) return base + ext
  }
  throw new Error(`alias-hook: cannot resolve "${specifier}" under ${root}`)
}

export function resolve(specifier, context, next) {
  if (specifier.startsWith('@/')) {
    return { url: pathToFileURL(resolveAlias(specifier)).href, shortCircuit: true, format: undefined }
  }
  return next(specifier, context)
}
