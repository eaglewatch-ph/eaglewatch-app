// lib/monitoring/hydration-redraw.ts
//
// Field evidence for WHERE a React #418 hydration mismatch happened. In
// production React's #418 message only says "HTML" or "text" (the diff is
// dev-only), and Next drops the component stack, so the hydration signal
// (./hydration-signal.ts) can count mismatches per route but not name the part
// of the page that broke. Local repro failed (0/45 loads, 2026-10-08), so the
// next real Android event has to carry the location.
//
// React recovers from a mismatch by throwing away the server-rendered DOM of
// the nearest Suspense boundary (or the root) and inserting a fresh client
// render. It does that in ONE synchronous run — commitRoot → mutation effects →
// layout effects → onRecoverableError → Next's reportError → our tap
// (react-dom-client.production.js flushSpawnedWork, React 19.1) — so when the
// tap fires, the swap's MutationRecords are still pending in the observer.
// take() collects them: the removed server nodes (detached, so frozen as they
// were) and a deep clone of the inserted client nodes (frozen now, before later
// effects change them). The comparison itself is lazy (./hydration-locate.ts)
// so this eager, every-page module stays tiny.
//
// The observer only lives through page load (instrumentation-client stops it
// 30 s after `load`) and buffers at most a few seconds of records.

export type RedrawGroup = {
  /** The (still attached) parent the server nodes were removed from. */
  parent: Node
  /** Server-rendered nodes React removed, in removal order. Detached. */
  removed: Node[]
  /** Client nodes React inserted: `live` for its place in the page, `frozen`
   *  a deep clone taken at take() time for the comparison. */
  added: Array<{ live: Node; frozen: Node }>
}

export type RedrawSnapshot = { groups: RedrawGroup[] }

type ObserverCtor = new (cb: (records: MutationRecord[]) => void) => Pick<
  MutationObserver,
  'observe' | 'disconnect' | 'takeRecords'
>

const KEEP_MS = 3000
const MAX_BUFFERED = 200

/** Comments, whitespace-only text and the like are not part of what React compares. */
function counts(n: Node): boolean {
  return n.nodeType === 1 || (n.nodeType === 3 && !!n.nodeValue?.trim())
}

/**
 * The redraws in a run of records, judged by each node's FIRST and LAST
 * operation in the run:
 * - server node = it existed before the run (first op a removal) and its last
 *   op took it out of the page — including streamed content $RC moved into
 *   place and the recovery then threw away;
 * - client node = born in the run (first op an insert) and still where it was
 *   last inserted. A pre-existing node that was re-inserted was MOVED (server
 *   content); a node born and removed in the run was never server content.
 * Groups are ordered by their latest record, so the last one is the newest.
 */
function redrawsIn(records: MutationRecord[]): RedrawSnapshot | null {
  type Op = { op: 'add' | 'remove'; target: Node; seq: number }
  const first = new Map<Node, Op>()
  const last = new Map<Node, Op>()
  const order: Array<{ node: Node; target: Node }> = []
  const note = (n: Node, op: Op['op'], target: Node) => {
    const o = { op, target, seq: order.length }
    if (!first.has(n)) first.set(n, o)
    last.set(n, o)
    order.push({ node: n, target })
  }
  records.forEach((r) => {
    r.removedNodes.forEach((n) => note(n, 'remove', r.target))
    r.addedNodes.forEach((n) => note(n, 'add', r.target))
  })

  const byParent = new Map<Node, { removed: Node[]; added: Node[]; seq: number }>()
  order.forEach(({ node, target }, seq) => {
    const fin = last.get(node)!
    // Each node counts once, at its final operation.
    if (fin.seq !== seq || !counts(node)) return
    const bornHere = first.get(node)!.op === 'add'
    const isRemoved = fin.op === 'remove' && !bornHere && !node.isConnected
    const isAdded = fin.op === 'add' && bornHere && node.parentNode === target
    if (!isRemoved && !isAdded) return
    let g = byParent.get(target)
    if (!g) byParent.set(target, (g = { removed: [], added: [], seq }))
    ;(isRemoved ? g.removed : g.added).push(node)
    g.seq = seq
  })

  const groups = [...byParent.entries()]
    .filter(([, g]) => g.removed.length && g.added.length)
    .sort((a, b) => a[1].seq - b[1].seq)
    .map(([parent, g]) => ({
      parent,
      removed: g.removed,
      added: g.added.map((n) => ({ live: n, frozen: n.cloneNode(true) })),
    }))
  return groups.length ? { groups } : null
}

export function installRedrawRecorder(opts: {
  root: Node
  MutationObserver: ObserverCtor
  now: () => number
}): { take(): RedrawSnapshot | null; stop(): void } {
  const { root, MutationObserver: MO, now } = opts
  let buffer: Array<{ t: number; r: MutationRecord }> = []
  let live = true

  const keep = (records: MutationRecord[]) => {
    const t = now()
    for (const r of records) {
      if (r.removedNodes.length || r.addedNodes.length) buffer.push({ t, r })
    }
    buffer = buffer.filter((b) => t - b.t <= KEEP_MS).slice(-MAX_BUFFERED)
  }
  const observer = new MO(keep)
  observer.observe(root, { childList: true, subtree: true })

  return {
    take() {
      if (!live) return null
      // React's recovery swap ran in THIS task (commit → onRecoverableError is
      // synchronous), so its records are the ones still pending. Everything in
      // the buffer came from earlier tasks — notably React's streaming $RC,
      // which moves a boundary's content into place and removes its fallback
      // just before that boundary hydrates. Judge the current task alone first;
      // fall back to the whole window only if it shows no redraw.
      const current = observer.takeRecords()
      const earlier = buffer.filter((b) => now() - b.t <= KEEP_MS).map((b) => b.r)
      buffer = []
      return redrawsIn(current) ?? redrawsIn([...earlier, ...current])
    },
    stop() {
      live = false
      buffer = []
      observer.disconnect()
    },
  }
}
