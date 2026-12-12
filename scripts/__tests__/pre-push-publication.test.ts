// The tracked .githooks/pre-push hands a push to the public app repository (eaglewatch-ph/eaglewatch-app*, and its rehearsal /
// canary repos) to a publication hook that lives in that clone's git common dir, and FAILS CLOSED when it is missing.
//
// WHY: the public repo must only ever receive the reviewed export commit. If the tracked hook let a push through when the
// publication hook was not installed (a fresh clone, a new worktree, a deleted file), an ordinary `git push` could publish
// private history, and nothing on the server would stop it. The hook is run directly (it is a plain script), in a throwaway
// repo, so nothing touches a network.
import { describe, it, expect } from 'vitest'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const HOOK = join(process.cwd(), '.githooks', 'pre-push')
const APP_URL = 'https://github.com/eaglewatch-ph/eaglewatch-app.git'
const PRIVATE_URL = 'https://github.com/eaglewatch-ph/eaglewatch.git'
const SHA = 'a'.repeat(40)
const ZERO = '0'.repeat(40)

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  expect(r.status, `git ${args.join(' ')}: ${r.stderr}`).toBe(0)
  return r.stdout.trim()
}

/** A throwaway repo with the real hook copied in and `origin` pointing at `originUrl`. */
function makeRepo(originUrl: string) {
  const dir = mkdtempSync(join(tmpdir(), 'pre-push-'))
  git(dir, 'init', '-q', '-b', 'work')
  git(dir, 'config', 'user.email', 'test@example.invalid')
  git(dir, 'config', 'user.name', 'test')
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init')
  git(dir, 'remote', 'add', 'origin', originUrl)
  mkdirSync(join(dir, '.githooks'))
  copyFileSync(HOOK, join(dir, '.githooks', 'pre-push'))
  return dir
}

/** An executable stand-in for the publication hook: records its arguments and stdin, then exits with `exitCode`. */
function installPublicationHook(dir: string, exitCode = 0) {
  const hooks = join(dir, '.git', 'hooks')
  mkdirSync(hooks, { recursive: true })
  const file = join(hooks, 'pre-push-publication')
  writeFileSync(file, `#!/bin/sh\necho "$@" > '${dir}/pub.args'\ncat > '${dir}/pub.stdin'\nexit ${exitCode}\n`)
  chmodSync(file, 0o755)
  return file
}

const runHook = (cwd: string, url: string, stdin: string) =>
  spawnSync('sh', [join(cwd, '.githooks', 'pre-push'), 'origin', url], { cwd, input: stdin, encoding: 'utf8' })

describe('.githooks/pre-push publication guard', () => {
  it('pre-push fails closed in an eaglewatch-app clone when the publication hook is missing', () => {
    // https and ssh forms, the rehearsal and canary names, and a match through origin's URL when $2 is something else
    for (const url of [APP_URL, 'git@github.com:eaglewatch-ph/eaglewatch-app.git', 'https://github.com/eaglewatch-ph/eaglewatch-app-rehearsal', 'https://github.com/eaglewatch-ph/fork-canary.git', 'https://github.com/EagleWatch-PH/EagleWatch-App.git']) {
      const dir = makeRepo(url)
      const r = runHook(dir, url, `refs/heads/work ${SHA} refs/heads/work ${ZERO}\n`)
      expect(r.status, url).toBe(1)
      expect(r.stdout, url).toContain('plan Task 4 (publication hook)')
      // it stopped there: none of the later checks ran
      expect(r.stdout, url).not.toContain('running static guards')
    }
    const viaOrigin = makeRepo(APP_URL)
    const r = runHook(viaOrigin, '/some/local/path', `refs/heads/work ${SHA} refs/heads/work ${ZERO}\n`)
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('plan Task 4 (publication hook)')
    // a hook that exists but is not executable is the same as missing
    const notExec = makeRepo(APP_URL)
    mkdirSync(join(notExec, '.git', 'hooks'), { recursive: true })
    writeFileSync(join(notExec, '.git', 'hooks', 'pre-push-publication'), '#!/bin/sh\nexit 0\n')
    expect(runHook(notExec, APP_URL, '').status).toBe(1)
  })

  it('pre-push runs the publication hook with the ref lines on stdin', () => {
    const dir = makeRepo(APP_URL)
    installPublicationHook(dir)
    const lines = `refs/heads/main ${SHA} refs/heads/main ${ZERO}\nrefs/tags/v1 ${SHA} refs/tags/v1 ${ZERO}\n`
    const r = runHook(dir, APP_URL, lines)
    expect(r.status).toBe(0)
    expect(readFileSync(join(dir, 'pub.args'), 'utf8').trim()).toBe(`origin ${APP_URL}`) // the same arguments git gave the hook
    expect(readFileSync(join(dir, 'pub.stdin'), 'utf8')).toBe(lines) // stdin untouched: nothing was read before the handover
    // its verdict is the push's verdict
    const refusing = makeRepo(APP_URL)
    installPublicationHook(refusing, 7)
    expect(runHook(refusing, APP_URL, lines).status).toBe(7)
  })

  it('pre-push finds the publication hook from a linked worktree (the git common dir, not the worktree)', () => {
    const main = makeRepo(APP_URL)
    installPublicationHook(main)
    git(main, 'add', '.githooks/pre-push')
    git(main, 'commit', '-q', '-m', 'hook')
    const wt = join(main, '..', `${main.split('/').pop()}-wt`)
    git(main, 'worktree', 'add', '-q', '-b', 'other', wt)
    const lines = `refs/heads/other ${SHA} refs/heads/other ${ZERO}\n`
    const r = runHook(wt, APP_URL, lines)
    expect(r.status).toBe(0)
    expect(readFileSync(join(main, 'pub.stdin'), 'utf8')).toBe(lines)
  })

  it('pre-push to the private repo is unchanged', () => {
    // The publication hook, even when installed, is never involved for the private repo or any other remote...
    const dir = makeRepo(PRIVATE_URL)
    installPublicationHook(dir)
    // ...and the existing rule still holds: a push of code to main is refused with the old message.
    writeFileSync(join(dir, 'app.ts'), 'export {}\n')
    git(dir, 'add', 'app.ts')
    git(dir, 'commit', '-q', '-m', 'code')
    const head = git(dir, 'rev-parse', 'HEAD')
    const base = git(dir, 'rev-parse', 'HEAD~1')
    const r = runHook(dir, PRIVATE_URL, `refs/heads/main ${head} refs/heads/main ${base}\n`)
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('refusing to push straight to main')
    expect(existsSync(join(dir, 'pub.args'))).toBe(false)
    // lookalikes are not the public repo: the private repo's own name, a prefix-sharing owner, a different host path
    for (const url of ['git@github.com:eaglewatch-ph/eaglewatch.git', 'https://github.com/other-eaglewatch-ph/eaglewatch-app.git', 'https://example.invalid/eaglewatch-ph/eaglewatch-app.git.evil']) {
      const other = makeRepo(url)
      installPublicationHook(other)
      const rr = runHook(other, url, `refs/heads/main ${head} refs/heads/main ${base}\n`)
      expect(existsSync(join(other, 'pub.args')), url).toBe(false)
      expect(rr.stdout, url).not.toContain('plan Task 4')
    }
  })
})
