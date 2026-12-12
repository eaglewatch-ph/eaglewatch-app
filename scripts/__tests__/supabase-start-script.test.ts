// scripts/ci/supabase-start.sh: the CI wrapper around `supabase start` (continues #3056).
// Both cases run the REAL script against a fake `supabase` (and a no-op `sudo`) first on PATH, so
// nothing touches Docker or the machine's sysctl.

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve(__dirname, '../ci/supabase-start.sh')
const dirs: string[] = []

// startOutcomes: one entry per `supabase start` call, in order: null = succeeds, string = prints it and exits 1.
// linuxReserved: when set, the run pretends to be Linux whose `sysctl -n` reports that reserved-ports value;
// null = the `sysctl` read fails. The sudo fake records what it is asked to write to sudo.log.
function run(startOutcomes: (string | null)[], linuxReserved?: string | null) {
  const dir = mkdtempSync(join(tmpdir(), 'supabase-start-'))
  dirs.push(dir)
  const calls = join(dir, 'calls.log')
  const sudoLog = join(dir, 'sudo.log')
  writeFileSync(join(dir, 'sudo'), `#!/bin/sh\necho "$*" >> "${sudoLog}"\nexit 0\n`)
  if (linuxReserved !== undefined) {
    writeFileSync(join(dir, 'uname'), '#!/bin/sh\necho Linux\n')
    writeFileSync(
      join(dir, 'sysctl'),
      linuxReserved === null ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\necho "${linuxReserved}"\n`,
    )
    chmodSync(join(dir, 'uname'), 0o755)
    chmodSync(join(dir, 'sysctl'), 0o755)
  }
  const fake = [
    '#!/bin/sh',
    `echo "$*" >> "${calls}"`,
    'if [ "$1" = "start" ]; then',
    `  n=$(grep -c '^start' "${calls}")`,
    '  case "$n" in',
    ...startOutcomes.map((o, i) =>
      o === null ? `    ${i + 1}) exit 0 ;;` : `    ${i + 1}) echo "${o}"; exit 1 ;;`,
    ),
    '  esac',
    'fi',
    'exit 0',
    '',
  ].join('\n')
  writeFileSync(join(dir, 'supabase'), fake)
  chmodSync(join(dir, 'sudo'), 0o755)
  chmodSync(join(dir, 'supabase'), 0o755)
  const res = spawnSync('bash', [SCRIPT, '-x', 'studio'], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, SUPABASE_START_RETRY_DELAY: '0' },
    encoding: 'utf8',
  })
  let sudoCalls = ''
  try {
    sudoCalls = readFileSync(sudoLog, 'utf8').trim()
  } catch {
    // sudo was never called (not Linux)
  }
  return { res, calls: readFileSync(calls, 'utf8').trim().split('\n'), sudoCalls }
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('supabase-start.sh', () => {
  it('retries once after a host-port collision (a PR must not fail on a flaky bind)', () => {
    const { res, calls } = run([
      'failed to bind host port 0.0.0.0:55322/tcp: address already in use',
      null,
    ])
    expect(res.status).toBe(0)
    expect(calls).toEqual(['start -x studio', 'stop --no-backup', 'start -x studio'])
  })

  it('does not retry or mask any other failure', () => {
    const { res, calls } = run(['error: migration failed'])
    expect(res.status).not.toBe(0)
    expect(calls).toEqual(['start -x studio'])
  })

  it('keeps the runner\'s existing reserved ports when it adds the stack range', () => {
    // A bare overwrite would drop 8080 and 9000-9010 and let the kernel hand them to clients again.
    const { sudoCalls } = run([null], '8080,9000-9010')
    expect(sudoCalls).toBe('-n sysctl -w net.ipv4.ip_local_reserved_ports=8080,9000-9010,55320-55329')
  })

  it('skips the reservation when the current list cannot be read, and still starts', () => {
    // Treating a failed read as an empty list would overwrite every range the runner already reserves.
    const { res, calls, sudoCalls } = run([null], null)
    expect(sudoCalls).toBe('')
    expect(res.status).toBe(0)
    expect(calls).toEqual(['start -x studio'])
  })
})
