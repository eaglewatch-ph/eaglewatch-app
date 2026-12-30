// Source ratchet for the offline sign-out hygiene (spec A6, Fable F14).
//
// 1. Every place that USES `signOutAction` (a call, `action={signOutAction}`, a reference) must
//    contain the call `beforeSignOut(` textually BEFORE that use. Comments are stripped first
//    (a comment naming it proves nothing) and so are import statements (an import is not a use).
//    A new sign-out path therefore cannot skip the latch + clear + notice.
// 2. Every caller of `startImpersonation` / `stopImpersonation` is an explicit allowlist entry.
//    An impersonation start/stop swaps the account inside a still-mounted layout with no sign-out,
//    so each caller needs a reviewed reason; a new account-swap path fails here until reviewed.
// 3. The login page mounts `LoginOfflineHygiene`.

import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = process.cwd()
const SKIP_DIRS = new Set(['node_modules', '.next', '__tests__', '.git', '.worktrees', '.verify', '.review'])
const SIGN_OUT_ACTION_FILE = 'app/(auth)/signout-action.ts'
const IMPERSONATION_ACTIONS_FILE = 'app/dashboard/admin/settings/impersonation-actions.ts'

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) sourceFiles(join(dir, entry.name), out)
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) {
      out.push(relative(ROOT, join(dir, entry.name)))
    }
  }
  return out
}

/** Drop comments (keeping string/template literals intact) and import statements. */
function stripCommentsAndImports(src: string): string {
  const noComments = src.replace(
    /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_m, str) => (str ? str : ''),
  )
  return noComments.replace(/^\s*import\b[\s\S]*?\bfrom\s*(['"])[^'"\n]+\1\s*;?/gm, '')
}

const files = ['app', 'components', 'lib'].flatMap((d) => sourceFiles(join(ROOT, d)))

function usesOf(identifier: RegExp, skip: string[]): { file: string; code: string }[] {
  const found: { file: string; code: string }[] = []
  for (const file of files) {
    if (skip.includes(file)) continue
    const code = stripCommentsAndImports(readFileSync(join(ROOT, file), 'utf8'))
    if (identifier.test(code)) found.push({ file, code })
  }
  return found
}

describe('sign-out ratchet', () => {
  it('the scan sees the three known sign-out entry points (the ratchet is not vacuous)', () => {
    const entry = usesOf(/\bsignOutAction\b/, [SIGN_OUT_ACTION_FILE]).map((u) => u.file).sort()
    expect(entry).toEqual([
      'app/(auth)/pending/SignOutButton.tsx',
      'components/cmdk/useCommandActions.ts',
      'components/nav/SignOutMenuItem.tsx',
    ])
  })

  it('every use of signOutAction is preceded by a beforeSignOut( call (comments and imports stripped)', () => {
    const bad: string[] = []
    for (const { file, code } of usesOf(/\bsignOutAction\b/, [SIGN_OUT_ACTION_FILE])) {
      const use = code.search(/\bsignOutAction\b/)
      const before = code.search(/\bbeforeSignOut\s*\(/)
      if (before < 0 || before > use) bad.push(file)
    }
    expect(bad).toEqual([])
  })

  it('the stripper ignores a comment that names beforeSignOut and an import of signOutAction', () => {
    const src = `import { signOutAction } from '@/app/(auth)/signout-action'\n// beforeSignOut() later\n/* beforeSignOut( */\nsignOutAction()\n`
    const code = stripCommentsAndImports(src)
    expect(code.search(/\bbeforeSignOut\s*\(/)).toBe(-1)
    expect(code.search(/\bsignOutAction\b/)).toBeGreaterThanOrEqual(0)
  })

  // POST /auth/signout ends the session too (#716). A second client caller would skip beforeSignOut, so only the helper
  // that runs after a refused signOutAction (every use of which is checked above) may name it.
  it('only signOutIfGated calls /auth/signout from the client', () => {
    const route = /\/auth\/signout\b/
    expect(usesOf(route, []).map((u) => u.file)).toEqual(['lib/auth/already-signed-out.ts'])
  })

  // An impersonation start/stop changes the readable cookie's user with no sign-out and no reload.
  const REASON = 'account swap without reload; handled by the identity-keyed mounts (Task 12)'
  const IMPERSONATION_CALLERS: Record<string, string> = {
    'components/ImpersonationBanner.tsx': REASON,
    'components/nav/Sidebar.tsx': REASON,
    'app/dashboard/admin/settings/SuperAdminTab.tsx': REASON,
  }

  it('every caller of startImpersonation / stopImpersonation is on the reviewed allowlist', () => {
    const callers = usesOf(/\b(?:start|stop)Impersonation\b/, [IMPERSONATION_ACTIONS_FILE]).map((u) => u.file).sort()
    expect(callers).toEqual(Object.keys(IMPERSONATION_CALLERS).sort())
    for (const reason of Object.values(IMPERSONATION_CALLERS)) expect(reason.length).toBeGreaterThan(10)
  })

  it('the login page mounts LoginOfflineHygiene', () => {
    const page = stripCommentsAndImports(readFileSync(join(ROOT, 'app/(auth)/login/page.tsx'), 'utf8'))
    expect(page).toMatch(/<LoginOfflineHygiene\s*\/>/)
  })
})
