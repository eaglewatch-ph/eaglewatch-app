import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// The SW is bundled by esbuild into a classic worker and cannot be imported under vitest, so its
// load-bearing shapes are pinned on the SOURCE. Behaviour is proven by the real-browser e2e (CI).

const root = path.resolve(__dirname, '..', '..')
const sw = readFileSync(path.join(root, 'app/sw.ts'), 'utf8')
const handshakeSrc = readFileSync(path.join(root, 'lib/offline/sw-handshake.ts'), 'utf8')

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}
const code = stripComments(sw)

describe('app/sw.ts shell cache generation', () => {
  it('rule 7b opens the cache by SHELL_CACHE_NAME, imported from cold-open-forms', () => {
    expect(code).toMatch(/import\s*\{[^}]*\bSHELL_CACHE_NAME\b[^}]*\}\s*from\s*["']\.\.\/lib\/offline\/cold-open-forms["']/)
    expect(code).toMatch(/cacheName:\s*SHELL_CACHE_NAME/)
  })

  it('mentions the old cache name exactly once: the one-time cleanup delete', () => {
    const hits = code.match(/["'`]offline-form-shells["'`]/g) ?? []
    expect(hits).toHaveLength(1)
    expect(code).toMatch(/caches\.delete\(\s*["']offline-form-shells["']\s*\)/)
  })
})

describe('app/sw.ts activate handshake', () => {
  const activate = code.slice(code.indexOf('addEventListener("activate"'))

  it('has its own activate listener', () => {
    expect(code).toMatch(/addEventListener\(\s*["']activate["']/)
  })

  it('claims the clients BEFORE matchAll (navigate rejects for an unclaimed client)', () => {
    const claim = activate.indexOf('await self.clients.claim()')
    const matchAll = activate.indexOf('self.clients.matchAll')
    expect(claim).toBeGreaterThan(-1)
    expect(matchAll).toBeGreaterThan(-1)
    expect(claim).toBeLessThan(matchAll)
  })

  it('lists windows including uncontrolled ones', () => {
    expect(activate).toMatch(/matchAll\(\s*\{[^}]*type:\s*["']window["'][^}]*includeUncontrolled:\s*true/)
  })

  it('never awaits navigate (it settles only after activation ends: awaiting deadlocks)', () => {
    expect(stripComments(sw)).not.toMatch(/await\s+[\w.$]*navigate\s*\(/)
    expect(stripComments(handshakeSrc)).not.toMatch(/await\s+[\w.$]*navigate\s*\(/)
    expect(stripComments(handshakeSrc)).not.toMatch(/Promise\.(all|race|allSettled)\(\s*\[?[^)]*navigate\(/)
  })

  it('delegates to the pure handshake from lib/offline/sw-handshake', () => {
    expect(code).toMatch(/from\s*["']\.\.\/lib\/offline\/sw-handshake["']/)
    expect(activate).toMatch(/handshake\(/)
  })

  it('never lets a failure escape activate and never logs url/message', () => {
    expect(activate).toMatch(/catch/)
    expect(code).not.toMatch(/console\.\w+\([^)]*(\.url|\.message)/)
  })
})

describe('lib/offline/sw-handshake.ts', () => {
  it('imports nothing but ./protocol (it is bundled into the classic worker)', () => {
    const imports = [...handshakeSrc.matchAll(/^\s*import\s[^;]*?from\s*['"]([^'"]+)['"]/gm)].map((m) => m[1])
    expect(imports.every((i) => i === './protocol')).toBe(true)
  })
})
