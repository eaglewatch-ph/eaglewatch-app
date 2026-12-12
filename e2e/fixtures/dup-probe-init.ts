// The in-page half of the dup-window probe, as plain strings for `context.addInitScript` (e2e/fixtures/test.ts).
// No Playwright import on purpose: scripts/__tests__/e2e-dup-init-script.test.ts builds both variants and runs them in
// node:vm, because a syntax or ASI slip here never throws in Node — it lands as a page-error in every browser document
// (run 44022891103: INIT's closing `})()` followed by CTX_PROBE's opening `(` called INIT's result).

// Runs in every document of an instrumented context, from before the first script.
export const INIT = `(() => {
  const log = (kind, data) => console.warn('[dup-probe] ' + kind + ' ' + JSON.stringify(data))
  const seen = new Map()
  const dupSeen = new Set()
  const scan = () => {
    const now = performance.now()
    for (const el of document.querySelectorAll('div[hidden][id^="S:"]')) {
      // The flake itself: an id inside a parked streamed segment that ALSO exists
      // outside it, i.e. the boundary was client-rendered before the reveal ran.
      for (const n of el.querySelectorAll('[id]')) {
        if (!n.id || /^(S|B|P):/.test(n.id)) continue
        const all = document.querySelectorAll('[id="' + CSS.escape(n.id) + '"]')
        const outside = Array.from(all).some(o => !el.contains(o))
        const key = location.pathname + '#' + n.id
        if (outside && !dupSeen.has(key)) {
          dupSeen.add(key)
          // rb / rt: the streaming runtime's queue and timer, as the stuck-segment event logs them. docMs: whether the
          // dup came before or after the document finished (navigation timing, ms since navigation start).
          const nav = performance.getEntriesByType('navigation')[0]
          log('dup-window', {
            seg: el.id, id: n.id, atMs: Math.round(now), url: location.pathname,
            rb: (window.$RB || []).length, rt: window.$RT,
            docMs: nav ? { responseEnd: Math.round(nav.responseEnd), domContentLoadedEventEnd: Math.round(nav.domContentLoadedEventEnd) } : null,
          })
        }
      }
      if (!seen.has(el)) seen.set(el, now)
      const age = now - seen.get(el)
      // window.__rvHold > 0: a spec is deliberately holding the reveal back (e2e/streaming-reveal.spec.ts), so a long park is
      // expected there and is not a stuck segment. A segment still parked once the hold ends is reported as usual.
      if (age > 1500 && !el.__reported && !window.__rvHold) {
        el.__reported = true
        const ids = Array.from(el.querySelectorAll('[id]')).slice(0, 8).map(n => n.id)
        log('stuck-segment', { id: el.id, ageMs: Math.round(age), ids, rb: (window.$RB || []).length, rt: window.$RT, url: location.pathname })
      }
    }
  }
  setInterval(scan, 50)
  window.addEventListener('error', e => log('window-error', { msg: String(e.message), src: e.filename, line: e.lineno, col: e.colno, url: location.pathname }))
})()`

// E2E_CTX_PROBE=1 only (#1452): names what client-renders a boundary that is still parked. React's production bundle
// calls window.__REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot after every commit when the hook's inject() succeeded
// (react-dom-client.production.js, the "injectedHook" block), so a stub hook is enough to see each commit's fiber tree.
// While at least one div[hidden][id^="S:"] exists, each commit's tree is walked (subtrees React bailed out of are
// skipped: child === alternate.child) and these report-only records are logged through the dup-probe channel:
//   ctx-change         a ContextProvider (fiber tag 10) whose value !== its alternate's value: ctx (id per context,
//                      order of first sight), name (displayName, else "Context"), owner (nearest named component
//                      up the return chain) + chain (up to 5 named ancestors), path (fiber .index of every ancestor
//                      from the root: a position that survives minification), provDepth (providers above it),
//                      valueDesc (keys / typeof), changed (keys whose value changed identity), router (the value
//                      looks like one of Next's app-router contexts)
//   boundary-reveal    a Suspense/Activity boundary that was dehydrated in the alternate and is not now. marker is the
//                      server comment's data: "$?" / "$~" = the server copy was still parked, so React client-rendered
//                      the boundary (the dup); "$" = an ordinary hydration after the reveal. rerendered lists the
//                      nearest ancestors whose props or state changed in this commit (the update that reached it).
//   history / rsc-fetch  history.pushState/replaceState calls and RSC fetches (router actions, refresh, prefetch)
//                      made while a segment was parked.
// Every record carries t (performance.now()) and pending (parked segments). Capped at 400 records a document.
// window.__commitsWhileParked counts the commits that landed while a segment was parked: the proof that an update really
// overlapped a parked boundary (e2e/streaming-reveal.spec.ts holds the reveal until it is above zero).
// window.__firstParkedCommitAt is performance.now() at the first of those commits (the spec holds the reveal until a
// while after it, so later provider updates still land in the window); window.__commitsTotal counts every commit, parked
// or not, so a failure can tell "never hydrated" from "hydrated before the segment parked".
export const CTX_PROBE = `(() => {
  const log = (kind, data) => console.warn('[dup-probe] ' + kind + ' ' + JSON.stringify(data))
  const pendingCount = () => document.querySelectorAll('div[hidden][id^="S:"]').length
  let budget = 400
  const emit = (kind, data) => {
    if (budget <= 0) return
    budget--
    data.t = Math.round(performance.now())
    log(kind, data)
    if (budget === 0) log('ctx-probe-capped', { t: data.t })
  }
  const ctxIds = new WeakMap()
  let nextCtx = 0
  const fnName = (f) => (typeof f === 'function' ? f.displayName || f.name || '' : '')
  const nameOf = (fiber) => {
    const ty = fiber.type
    if (fiber.tag === 0 || fiber.tag === 1) return fnName(ty)
    if (fiber.tag === 11) return (ty && (ty.displayName || fnName(ty.render))) || ''
    if (fiber.tag === 14 || fiber.tag === 15) return (ty && (ty.displayName || fnName(ty.type || ty))) || ''
    return ''
  }
  const chainOf = (fiber, max) => {
    const out = []
    for (let f = fiber.return; f && out.length < max; f = f.return) {
      const n = nameOf(f)
      if (n) out.push(n)
    }
    return out
  }
  const pathOf = (fiber) => {
    const out = []
    let provDepth = 0
    for (let f = fiber.return; f; f = f.return) {
      out.push(f.index)
      if (f.tag === 10) provDepth++
    }
    return { path: out.reverse().join('.'), provDepth }
  }
  const isObj = (v) => v !== null && typeof v === 'object'
  const describe = (v) => {
    if (v === null) return 'null'
    if (Array.isArray(v)) return 'array[' + v.length + ']'
    if (isObj(v)) return 'obj{' + Object.keys(v).slice(0, 14).join(',') + '}'
    if (typeof v === 'string') return 'string:' + v.slice(0, 40)
    if (typeof v === 'number' || typeof v === 'boolean') return typeof v + ':' + v
    return typeof v
  }
  const ROUTER_KEYS = ['tree', 'changeByServerResponse', 'focusAndScrollRef', 'parentTree', 'parentCacheNode', 'parentSegmentPath', 'childNodes', 'url']
  const changedKeys = (a, b) => {
    if (!isObj(a) || !isObj(b)) return null
    const keys = Array.from(new Set(Object.keys(a).concat(Object.keys(b))))
    return keys.filter((k) => a[k] !== b[k]).slice(0, 10)
  }
  const dehydratedOf = (fiber) => {
    const st = fiber.memoizedState
    return st && st.dehydrated ? st.dehydrated : null
  }
  const rerenderedAncestors = (fiber) => {
    const out = []
    for (let f = fiber.return; f && out.length < 3; f = f.return) {
      const n = nameOf(f)
      if (!n || !f.alternate) continue
      const props = f.memoizedProps !== f.alternate.memoizedProps
      const state = f.memoizedState !== f.alternate.memoizedState
      if (props || state) out.push({ name: n, props, state })
    }
    return out
  }
  const visit = (fiber, pending) => {
    const stack = [fiber]
    let guard = 0
    while (stack.length && guard++ < 400000) {
      const f = stack.pop()
      const alt = f.alternate
      if (f.tag === 10 && alt && f.memoizedProps && alt.memoizedProps && f.memoizedProps.value !== alt.memoizedProps.value) {
        const ty = f.type || {}
        const ctx = ty._context || ty
        if (!ctxIds.has(ctx)) ctxIds.set(ctx, nextCtx++)
        const next = f.memoizedProps.value
        const prev = alt.memoizedProps.value
        const where = pathOf(f)
        const keys = isObj(next) ? Object.keys(next) : []
        emit('ctx-change', {
          ctx: ctxIds.get(ctx), name: ty.displayName || ctx.displayName || 'Context',
          owner: chainOf(f, 1)[0] || null, chain: chainOf(f, 5),
          path: where.path, provDepth: where.provDepth,
          valueDesc: describe(next), changed: changedKeys(prev, next),
          router: ROUTER_KEYS.some((k) => keys.includes(k)), pending, url: location.pathname,
        })
      }
      if ((f.tag === 13 || f.tag === 31) && alt) {
        const was = dehydratedOf(alt)
        if (was && !dehydratedOf(f)) {
          const where = pathOf(f)
          emit('boundary-reveal', {
            tag: f.tag === 13 ? 'Suspense' : 'Activity', marker: typeof was.data === 'string' ? was.data : null,
            owner: chainOf(f, 1)[0] || null, chain: chainOf(f, 5), rerendered: rerenderedAncestors(f),
            path: where.path, pending, url: location.pathname,
          })
        }
      }
      // A bailed-out subtree keeps current's child list: nothing under it changed in this commit.
      if (f.child && !(alt && f.child === alt.child)) {
        for (let c = f.child; c; c = c.sibling) stack.push(c)
      }
    }
  }
  const renderers = new Map()
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers,
    inject(r) { renderers.set(1, r); return 1 },
    checkDCE() {},
    onCommitFiberRoot(id, root) {
      try {
        window.__commitsTotal = (window.__commitsTotal || 0) + 1
        const pending = pendingCount()
        if (pending > 0) {
          window.__commitsWhileParked = (window.__commitsWhileParked || 0) + 1
          if (window.__firstParkedCommitAt === undefined) window.__firstParkedCommitAt = performance.now()
          visit(root.current, pending)
        }
      } catch (e) {
        emit('ctx-probe-error', { msg: String(e && e.message).slice(0, 200) })
      }
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
    onScheduleFiberRoot() {},
    setStrictMode() {},
  }
  for (const m of ['pushState', 'replaceState']) {
    const orig = history[m]
    history[m] = function () {
      const pending = pendingCount()
      if (pending > 0) emit('history', { method: m, to: String(arguments[2]).slice(0, 120), pending, url: location.pathname })
      return orig.apply(this, arguments)
    }
  }
  const origFetch = window.fetch
  window.fetch = function (input, init) {
    try {
      const pending = pendingCount()
      const url = typeof input === 'string' ? input : input && input.url
      const hdr = (init && init.headers) || (input && input.headers)
      const isRsc = /[?&]_rsc=/.test(String(url)) || (hdr && (typeof hdr.get === 'function' ? hdr.get('RSC') : hdr.RSC || hdr.rsc))
      if (pending > 0 && isRsc) emit('rsc-fetch', { to: String(url).split('?')[0].slice(0, 120), pending, url: location.pathname })
    } catch (e) {}
    return origFetch.apply(this, arguments)
  }
})()`

/**
 * The init script for one context. Statements are joined with an explicit `;`: each part is an IIFE, and an IIFE that
 * starts with `(` straight after another one's `)` is parsed as a CALL of the previous result.
 */
export const buildInitScript = (ctxProbe: boolean): string => (ctxProbe ? [INIT, CTX_PROBE].join(';\n') : INIT)
