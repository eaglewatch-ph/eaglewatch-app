// lib/ui/serial-save.ts
//
// One ordered write queue: at most one request in flight. An ordinary save
// coalesces with the LAST queued op when that op is also ordinary (the newest
// snapshot wins and every caller of the merged op gets its result). A barrier
// (Reset) is never coalesced or replaced, so "save A in flight → Reset → save B"
// reaches the server as A, NULL, B — never A, B. Used by NavGroupMemory and
// FavouritesProvider, whose writes are whole-list snapshots.

export interface SerialSaver<T, R> {
  save(payload: T): Promise<R>
  barrier(payload: T): Promise<R>
  busy(): boolean
}

type Waiter<R> = { resolve: (r: R) => void; reject: (e: unknown) => void }
type Op<T, R> = { payload: T; barrier: boolean; waiters: Waiter<R>[] }

export function createSerialSaver<T, R>(send: (payload: T) => Promise<R>): SerialSaver<T, R> {
  const queue: Op<T, R>[] = []
  let running = false

  async function pump() {
    if (running) return
    running = true
    while (queue.length > 0) {
      const op = queue.shift()!
      try {
        const r = await send(op.payload)
        for (const w of op.waiters) w.resolve(r)
      } catch (e) {
        for (const w of op.waiters) w.reject(e)
      }
    }
    running = false
  }

  function enqueue(payload: T, barrier: boolean): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      const last = queue[queue.length - 1]
      if (!barrier && last && !last.barrier) {
        last.payload = payload
        last.waiters.push({ resolve, reject })
      } else {
        queue.push({ payload, barrier, waiters: [{ resolve, reject }] })
      }
      void pump()
    })
  }

  return {
    save: (p) => enqueue(p, false),
    barrier: (p) => enqueue(p, true),
    busy: () => running || queue.length > 0,
  }
}
