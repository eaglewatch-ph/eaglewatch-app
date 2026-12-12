import { test, expect } from '../fixtures/test'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { activateSw, leaveErrorPage, startOfflineProxy, useGuard, type OfflineProxy } from './helpers'

// Self-test of the switchable reverse proxy in helpers.ts (plan Task 4; Task 18 builds every offline scenario on it).
// `context.setOffline` leaks for a service worker's own fetches (spike S2), so "offline" for any navigation test is this
// proxy refusing connections. Two layers: (1) against a stub upstream, no app and no service worker; (2) in front of the real
// production build with an active service worker, where the proxy must cut the SW's own fetches too.

test.describe('offline proxy against a stub upstream', () => {
  let stub: http.Server
  let stubUrl = ''
  let proxy: OfflineProxy

  test.beforeEach(async () => {
    stub = http.createServer((req, res) => {
      if (req.url?.startsWith('/redirect')) {
        res.writeHead(307, { location: `${stubUrl}/page` })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'probe=1; Path=/' })
      res.end(`<!doctype html><title>stub</title><p id="host">${req.headers.host}</p>`)
    })
    await new Promise<void>((resolve) => stub.listen(0, resolve))
    stubUrl = `http://localhost:${(stub.address() as AddressInfo).port}`
    proxy = await startOfflineProxy(stubUrl)
  })
  test.afterEach(async () => {
    await proxy.close()
    await new Promise<void>((resolve) => stub.close(() => resolve()))
  })

  test('a plain request fails while switched off and succeeds when switched on', async () => {
    expect((await fetch(proxy.url('/page'))).status).toBe(200)
    proxy.goOffline()
    await expect(fetch(proxy.url('/page'))).rejects.toThrow()
    proxy.goOnline()
    expect((await fetch(proxy.url('/page'))).status).toBe(200)
  })

  test('the browser reaches the app through the proxy origin, and a non-cached navigation fails offline', async ({ page }) => {
    await page.goto(proxy.url('/page'))
    // The app sees the PROXY as its host, so absolute URLs and redirects stay on the proxy origin.
    await expect(page.locator('#host')).toHaveText(new URL(proxy.origin).host)

    proxy.goOffline()
    const forwardedBefore = proxy.forwarded
    await expect(page.goto(proxy.url('/never-visited'))).rejects.toThrow(/net::ERR/)
    expect(proxy.forwarded).toBe(forwardedBefore)

    await leaveErrorPage(page) // before the network returns, or the error page's auto-reload races the next goto
    proxy.goOnline()
    await page.goto(proxy.url('/never-visited'))
    await expect(page.locator('#host')).toHaveText(new URL(proxy.origin).host)
  })

  test('hold at "request": the app has not seen the request until release; "response": the app answered, the browser waits', async () => {
    const seen: string[] = []
    stub.on('request', (req) => seen.push(req.url ?? ''))
    const atRequest = proxy.hold((r) => r.url.startsWith('/slow-request'), { at: 'request' })
    const first = fetch(proxy.url('/slow-request')).then((r) => r.status)
    await atRequest.captured
    expect(seen.filter((u) => u.startsWith('/slow-request'))).toEqual([]) // not forwarded yet
    atRequest.release()
    expect(await first).toBe(200)
    await atRequest.done
    expect(seen.filter((u) => u.startsWith('/slow-request'))).toHaveLength(1)

    const atResponse = proxy.hold((r) => r.url.startsWith('/slow-response'), { at: 'response' })
    let settled = false
    const second = fetch(proxy.url('/slow-response')).then((r) => {
      settled = true
      return r.status
    })
    await atResponse.captured
    await expect.poll(() => seen.filter((u) => u.startsWith('/slow-response')).length).toBe(1) // the app answered at once...
    expect(settled).toBe(false) // ...the browser has not got the answer
    atResponse.release()
    expect(await second).toBe(200)
    await atResponse.done
    // once: a later matching request passes straight through
    expect((await fetch(proxy.url('/slow-response'))).status).toBe(200)
  })

  test('a redirect Location naming the app origin is rewritten onto the proxy origin', async ({ page }) => {
    await page.goto(proxy.url('/redirect'))
    expect(new URL(page.url()).origin).toBe(proxy.origin)
  })

  test('switching off destroys a connection that is already open', async ({ page }) => {
    await page.goto(proxy.url('/page'))
    proxy.goOffline()
    // The page's keep-alive socket to the proxy is gone: an in-page fetch cannot reuse it.
    expect(await page.evaluate(() => fetch('/page?again').then(() => 'ok', () => 'failed'))).toBe('failed')
    proxy.goOnline()
    expect(await page.evaluate(() => fetch('/page?again').then((r) => r.status, () => 'failed'))).toBe(200)
  })
})

test.describe('offline proxy in front of the production build with an active service worker', () => {
  useGuard(test, 'a')

  test('the service worker activates on the proxy origin, and its own fetches are cut when switched off', async ({ page, baseURL }) => {
    const proxy = await startOfflineProxy(baseURL!)
    try {
      await page.goto(proxy.url('/dashboard'))
      await expect(page).not.toHaveURL(/\/login/)
      expect(new URL(page.url()).origin).toBe(proxy.origin) // redirects stayed on the proxy origin
      await activateSw(page)

      proxy.goOffline()
      const forwardedBefore = proxy.forwarded
      // Not cached: nothing has ever loaded this URL. A leaking (setOffline-style) offline would let the SW fetch it from the app.
      const probe = `/dashboard?s2-probe=${Date.now()}`
      await page.goto(proxy.url(probe)).catch(() => null) // the SW's /offline fallback answers, or the navigation errors: either is "no network"
      expect(proxy.forwarded).toBe(forwardedBefore)
      expect(await page.evaluate((u) => fetch(u).then(() => 'ok', () => 'failed'), `${proxy.origin}/login?s2-probe`)).toBe('failed')

      await leaveErrorPage(page)
      proxy.goOnline()
      const res = await page.goto(proxy.url(`${probe}-online`))
      expect(res?.ok()).toBe(true)
      expect(proxy.forwarded).toBeGreaterThan(forwardedBefore)
    } finally {
      await proxy.close()
    }
  })
})
