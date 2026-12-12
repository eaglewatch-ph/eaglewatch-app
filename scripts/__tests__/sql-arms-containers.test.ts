// On 2026-10-05 27 orphaned `sqlarms-*` containers were found on one Mac. The
// sweep that now clears them must never take a container someone is still
// using: a live run's, a `--keep` one being inspected with `docker exec`, an
// unlabelled one it cannot judge, or one from another host on a shared daemon.
import { describe, it, expect } from 'vitest'
import {
  PS_FORMAT,
  classifyContainers,
  ownerLabelArgs,
  parsePsLines,
  pidIsAlive,
} from '../lib/sql-arms-containers.mjs'

const HOST = 'mac-1'
const alive = new Set([111])
const isAlive = (pid: number) => alive.has(pid)
const row = (name: string, pid: string, host: string, keep: string) => ({ name, pid, host, keep })

describe('classifyContainers', () => {
  it('removes only a labelled, same-host, not-kept container whose owner is dead', () => {
    const c = classifyContainers([row('sqlarms-222', '222', HOST, '0')], { host: HOST, isAlive })
    expect(c.remove.map((r) => r.name)).toEqual(['sqlarms-222'])
  })

  it('never removes a live run’s container', () => {
    const c = classifyContainers([row('sqlarms-111', '111', HOST, '0')], { host: HOST, isAlive })
    expect(c.remove).toEqual([])
    expect(c.live.map((r) => r.name)).toEqual(['sqlarms-111'])
  })

  it('never removes a --keep container, even when its owner is dead', () => {
    const c = classifyContainers([row('sqlarms-333', '333', HOST, '1')], { host: HOST, isAlive })
    expect(c.remove).toEqual([])
    expect(c.kept.map((r) => r.name)).toEqual(['sqlarms-333'])
  })

  it('reports an unlabelled (pre-label) container instead of judging it by its name', () => {
    // The name still encodes a dead PID — that alone must not be enough.
    const c = classifyContainers([row('sqlarms-444', '', '', '')], { host: HOST, isAlive })
    expect(c.remove).toEqual([])
    expect(c.legacy.map((r) => r.name)).toEqual(['sqlarms-444'])
  })

  it('leaves another host’s container alone (its PIDs mean nothing here)', () => {
    const c = classifyContainers([row('sqlarms-555', '555', 'ci-runner', '0')], { host: HOST, isAlive })
    expect(c.remove).toEqual([])
    expect(c.otherHost.map((r) => r.name)).toEqual(['sqlarms-555'])
  })

  it('ignores containers that are not sqlarms ones', () => {
    const c = classifyContainers([row('supabase_db_e2e-ci', '1', HOST, '0')], { host: HOST, isAlive })
    expect(Object.values(c).flat()).toEqual([])
  })

  it('treats a non-numeric pid label as unjudgeable', () => {
    const c = classifyContainers([row('sqlarms-x', 'abc', HOST, '0')], { host: HOST, isAlive })
    expect(c.legacy.map((r) => r.name)).toEqual(['sqlarms-x'])
  })
})

describe('parsePsLines', () => {
  it('reads the PS_FORMAT columns, mapping a missing label to empty', () => {
    expect(PS_FORMAT.split('\t')).toHaveLength(4) // four tab-separated columns
    const text = `sqlarms-1\t1\tmac-1\t0\nsqlarms-2\t<no value>\t<no value>\t<no value>\n\n`
    expect(parsePsLines(text)).toEqual([
      row('sqlarms-1', '1', 'mac-1', '0'),
      row('sqlarms-2', '', '', ''),
    ])
  })
})

describe('ownerLabelArgs', () => {
  it('stamps pid, host and keep', () => {
    expect(ownerLabelArgs({ pid: 7, host: HOST, keep: true })).toEqual([
      '--label', 'sqlarms.pid=7',
      '--label', 'sqlarms.host=mac-1',
      '--label', 'sqlarms.keep=1',
    ])
  })

  it('round-trips through the classifier', () => {
    const args = ownerLabelArgs({ pid: 222, host: HOST, keep: false })
    const labels = Object.fromEntries(
      args.filter((_, i) => i % 2 === 1).map((kv) => kv.split('=') as [string, string]),
    )
    const r = row('sqlarms-222', labels['sqlarms.pid'], labels['sqlarms.host'], labels['sqlarms.keep'])
    expect(classifyContainers([r], { host: HOST, isAlive }).remove).toHaveLength(1)
  })
})

describe('pidIsAlive', () => {
  it('is true for this process and false for a PID that cannot exist', () => {
    expect(pidIsAlive(process.pid)).toBe(true)
    expect(pidIsAlive(2 ** 22 + 12345)).toBe(false)
  })
})
